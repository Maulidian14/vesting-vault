import { stringToHex } from "@meshsdk/core";

import {
  getBundledValidators,
  hasBundledBlueprint,
  sortVestingBundle,
  type VestedAsset,
  type VestingDatum,
} from "./contract.js";
import {
  createVestingContractFromEnv,
  getChainNowMs,
  loadEnv,
  topupOnDevnet,
} from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the `lock` / `claim` /
// `cancel` commands. It submits real transactions when the blueprint is
// bundled and the required environment variables are present, and degrades to
// guidance otherwise. The blueprint is bundled from ../blueprint/plutus.json
// before this runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                                        # status
//   npx tsx src/cli.ts lock <beneficiaryKeyHash> <lockerKeyHash> \
//       <startMs> <endMs> <recoveryMs> <lovelace> [policyId:assetName:qty ...]
//   npx tsx src/cli.ts claim <lockTxHash> [validFromMs]
//   npx tsx src/cli.ts cancel <lockTxHash> [validFromMs]
//
// Times are POSIX milliseconds. Asset names are plain text (converted to hex);
// the bundle is sorted into the validator's order automatically. The wallet
// from MNEMONIC pays and signs: it must be the locker for `lock`/`cancel`
// and the beneficiary for `claim` (key credentials).

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const { vesting } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  linear_vesting (spend): ${vesting.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log(`  network: ${env.env.network}`);
    console.log(
      env.env.provider.kind === "yaci"
        ? `  provider: Yaci devnet (${env.env.provider.url})`
        : `  provider: Koios Preprod (${env.env.provider.url})`,
    );
    console.log("Run a transaction:");
    console.log(
      "  npx tsx src/cli.ts lock <beneficiaryKeyHash> <lockerKeyHash> <startMs> <endMs> <recoveryMs> <lovelace> [policyId:assetName:qty ...]",
    );
    console.log("  npx tsx src/cli.ts claim <lockTxHash> [validFromMs]");
    console.log("  npx tsx src/cli.ts cancel <lockTxHash> [validFromMs]");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

function parseAsset(spec: string): VestedAsset {
  const parts = spec.split(":");
  if (parts.length !== 3) {
    throw new Error(
      `Invalid asset "${spec}": expected policyId:assetName:qty ` +
        "(assetName as plain text, e.g. 3333…:TOKEN:5)",
    );
  }
  const [policyId, assetName, qty] = parts as [string, string, string];
  if (!/^[0-9a-fA-F]{56}$/.test(policyId!)) {
    throw new Error(`Invalid asset "${spec}": policyId must be 56 hex chars`);
  }
  if (!/^\d+$/.test(qty!)) {
    throw new Error(`Invalid asset "${spec}": qty must be a non-negative integer`);
  }
  return {
    policyId: policyId!.toLowerCase(),
    assetName: stringToHex(assetName!),
    total: BigInt(qty!),
  };
}

function parseKeyHash(value: string, role: string): string {
  if (!/^[0-9a-fA-F]{56}$/.test(value)) {
    throw new Error(`${role} key hash must be 56 hex chars, got "${value}"`);
  }
  return value.toLowerCase();
}

async function lock(args: string[]): Promise<void> {
  if (args.length < 6) {
    throw new Error(
      "usage: lock <beneficiaryKeyHash> <lockerKeyHash> <startMs> <endMs> <recoveryMs> <lovelace> [policyId:assetName:qty ...]",
    );
  }
  const [beneficiaryHash, lockerHash, startMs, endMs, recoveryMs, lovelace] =
    args as [string, string, string, string, string, string];
  for (const [name, value] of [
    ["startMs", startMs],
    ["endMs", endMs],
    ["recoveryMs", recoveryMs],
    ["lovelace", lovelace],
  ] as const) {
    if (!/^\d+$/.test(value!)) {
      throw new Error(`${name} must be a non-negative integer, got "${value}"`);
    }
  }

  const vesting = sortVestingBundle([
    { policyId: "", assetName: "", total: BigInt(lovelace!) },
    ...args.slice(6).map(parseAsset),
  ]);
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: parseKeyHash(beneficiaryHash!, "beneficiary") },
    locker: { kind: "key", hash: parseKeyHash(lockerHash!, "locker") },
    vesting,
    startTime: Number(startMs!),
    endTime: Number(endMs!),
    recoveryTime: Number(recoveryMs!),
  };

  const env = requireEnv();
  const { contract, wallet, provider } = await createVestingContractFromEnv({ env });

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Koios.
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const built = await contract.lock(datum);
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;

  console.log("Vesting locked.");
  console.log(`  tx: ${txHash}`);
  console.log(`  script: ${contract.getScriptAddress()}`);
  console.log(`  schedule: ${datum.startTime} → ${datum.endTime}, recovery after ${datum.recoveryTime}`);
  console.log("Once it is confirmed on chain, claim or cancel it with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
  console.log(`  npx tsx src/cli.ts cancel ${txHash}`);
}

async function claimOrCancel(
  action: "claim" | "cancel",
  lockTxHash: string,
  validFromMs: string | undefined,
): Promise<void> {
  const env = requireEnv();
  const { contract, provider } = await createVestingContractFromEnv({ env });

  const found = await contract.getVestingDatum(lockTxHash);
  if (found === undefined) {
    throw new Error(
      `No vesting UTxO (output at the script address with an inline datum) found in tx ${lockTxHash}.`,
    );
  }
  const { utxo, datum } = found;
  // Default validFrom is CHAIN time (tip block), not the wall clock: the VM
  // clock can run seconds ahead of the chain tip, and a transaction whose
  // invalidBefore slot is still in the future is refused with
  // OutsideValidityIntervalUTxO. An explicit validFromMs is used as-is.
  const validFrom =
    validFromMs === undefined
      ? await getChainNowMs(provider)
      : Number(validFromMs);
  if (!Number.isSafeInteger(validFrom) || validFrom < 0) {
    throw new Error(`validFromMs must be a non-negative integer, got "${validFromMs}"`);
  }

  const built =
    action === "claim"
      ? await contract.claim(utxo, datum, validFrom)
      : await contract.cancel(utxo, datum, validFrom);
  await built.sign();
  await built.submit();
  const { txHash } = built;

  console.log(
    action === "claim"
      ? `Claimed the vested portion (valid from ${validFrom}).`
      : `Cancelled; the remainder is recovered (valid from ${validFrom}).`,
  );
  console.log(`  tx: ${txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "lock":
      await lock(args);
      break;
    case "claim":
      if (args.length < 1) {
        throw new Error("usage: claim <lockTxHash> [validFromMs]");
      }
      await claimOrCancel("claim", args[0]!, args[1]);
      break;
    case "cancel":
      if (args.length < 1) {
        throw new Error("usage: cancel <lockTxHash> [validFromMs]");
      }
      await claimOrCancel("cancel", args[0]!, args[1]);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | lock | claim | cancel`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
