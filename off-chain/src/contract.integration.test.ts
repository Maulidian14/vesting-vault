import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, resolvePaymentKeyHash, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  getBundledValidators,
  vestingScript,
  hasBundledBlueprint,
  requiredRemainder,
  vestingScriptAddress,
  VestingContract,
  type VestingDatum,
} from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: a full lock → partial claim → cancel
// round-trip against a real local devnet (Yaci DevKit). It is gated so it runs
// ONLY when a devnet is available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) — a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Vesting round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

/**
 * The devnet's current chain time in POSIX ms, derived the same way
 * `resolveNetwork` derives the slot clock: genesis slot length + latest
 * block's slot/time.
 */
async function chainNowMs(provider: YaciProvider): Promise<number> {
  let slotLengthMs = 1000;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0)
      slotLengthMs = Number(genesis.slot_length) * 1000;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive chain time");
  }
  const systemStart = time * 1000 - slot * slotLengthMs;
  return systemStart + slot * slotLengthMs;
}

/** A fresh throwaway wallet funded from the devnet faucet. */
async function fundedWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  // Fund from the faucet: a small UTxO usable as collateral + a large one to
  // spend. NOTE: Yaci's topup amount is in ADA, not lovelace. Wait until both
  // UTxOs are indexed before building a transaction.
  await provider.addressTopup(address, "10"); // 10 ADA (collateral)
  await provider.addressTopup(address, "10000"); // 10,000 ADA (funds)
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return { wallet, address, words };
}

(canRun ? describe : describe.skip)("Vesting round-trip on a Yaci devnet", () => {
  it("locks, partially claims, then cancels a vesting schedule", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const scriptAddress = vestingScriptAddress(
      vestingScript(getBundledValidators().vesting),
      0,
    );

    const locker = await fundedWallet(provider);
    const beneficiary = await fundedWallet(provider);
    const lockerKeyHash = resolvePaymentKeyHash(locker.address);
    const beneficiaryKeyHash = resolvePaymentKeyHash(beneficiary.address);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: locker.words,
      },
      provider,
    );
    const lockerContract = new VestingContract({
      provider,
      network,
      wallet: locker.wallet,
    });
    const beneficiaryContract = new VestingContract({
      provider,
      network,
      wallet: beneficiary.wallet,
    });

    // --- Lock 60 ADA: vests over [now-60s, now+60s], recoverable after now+600s.
    const now = await chainNowMs(provider);
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: beneficiaryKeyHash },
      locker: { kind: "key", hash: lockerKeyHash },
      vesting: [{ policyId: "", assetName: "", total: 60_000_000n }],
      startTime: now - 60_000,
      endTime: now + 60_000,
      recoveryTime: now + 600_000,
    };
    const lock = await lockerContract.lock(datum);
    await lock.sign();
    await lock.submit();
    await confirmed(provider, lock.txHash);

    const locked = await lockerContract.getVestingUtxo(lock.txHash);
    expect(locked, "the lock tx should produce a vesting UTxO").toBeDefined();

    // --- Partial claim (beneficiary): vested so far, remainder stays locked.
    const claimFrom = await chainNowMs(provider);
    const claim = await beneficiaryContract.claim(locked!, datum, claimFrom);
    await claim.sign();
    await claim.submit();
    await confirmed(provider, claim.txHash);

    const continuation = await beneficiaryContract.getVestingDatum(claim.txHash);
    expect(
      continuation,
      "the claim tx should leave a continuing vesting UTxO",
    ).toBeDefined();
    expect(continuation!.datum).toEqual(datum);
    const expectedRemainder = requiredRemainder(datum, claimFrom);
    const continuationAda = continuation!.utxo.output.amount.find(
      (a) => a.unit === "lovelace",
    );
    expect(
      BigInt(continuationAda?.quantity ?? "0"),
      "continuation must hold the required remainder",
    ).toBeGreaterThanOrEqual(expectedRemainder[0]!.total);

    // --- Short lock, then cancel after recoveryTime (locker recovers all).
    const now2 = await chainNowMs(provider);
    const shortDatum: VestingDatum = {
      beneficiary: { kind: "key", hash: beneficiaryKeyHash },
      locker: { kind: "key", hash: lockerKeyHash },
      vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
      startTime: now2 - 5_000,
      endTime: now2 + 5_000,
      recoveryTime: now2 + 12_000,
    };
    const lock2 = await lockerContract.lock(shortDatum);
    await lock2.sign();
    await lock2.submit();
    await confirmed(provider, lock2.txHash);
    const locked2 = await lockerContract.getVestingUtxo(lock2.txHash);
    expect(locked2, "the second lock tx should produce a vesting UTxO").toBeDefined();

    await poll(
      () => chainNowMs(provider),
      (t) => t > shortDatum.recoveryTime + 2_000,
      90,
      1000,
    );
    const cancelFrom = await chainNowMs(provider);
    const cancel = await lockerContract.cancel(locked2!, shortDatum, cancelFrom);
    await cancel.sign();
    await cancel.submit();
    await confirmed(provider, cancel.txHash);
    expect(cancel.txHash).toMatch(/^[0-9a-f]{64}$/);

    const cancelOutputs = await provider.fetchUTxOs(cancel.txHash);
    expect(
      cancelOutputs.some((u) => u.output.address === scriptAddress),
      "cancel must leave no UTxO at the script address",
    ).toBe(false);
  }, 180_000);
});
