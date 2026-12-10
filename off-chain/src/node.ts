import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  customNetwork,
  KoiosProvider,
  MeshWallet,
  NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { VestingContract } from "./contract.js";

// Node-only helpers: reading configuration from the environment and wiring up a
// provider + wallet. Importing this in a browser bundle would pull in `node:fs`
// (via dotenv); frontends import the package root ("." → ./contract), which
// already carries the bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

/** Koios Preprod public endpoint — no registration, no API key. */
const KOIOS_PREPROD_URL_DEFAULT = "https://preprod.koios.rest/api/v1";

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam — this code never names the tool that wrote it:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • INDEXER_URL absent → Koios Preprod, the public provider (no key). The
//     endpoint comes from KOIOS_PREPROD_URL in ../.env, defaulting to the
//     public URL above when blank.
//
// Blockfrost/Demeter are NOT used: Blockfrost is in maintenance and closing
// gradually; Demeter Flexible is only a recorded backup, never a provider.
export type ChainProvider = KoiosProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "koios"; url: string };

export type VestingEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: VestingEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection details,
 * and the gitignored `.env.local` for secrets) without overriding anything
 * already set in `process.env`.
 *
 * Connecting to a local devnet (INDEXER_URL set): requires MNEMONIC.
 * Connecting to Koios Preprod (INDEXER_URL absent): requires MNEMONIC only;
 * KOIOS_PREPROD_URL is optional (defaults to the public endpoint).
 * CARDANO_NETWORK is optional (preview | preprod | mainnet; default preview).
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL) wins over Koios.
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else {
    const koiosUrl =
      (process.env.KOIOS_PREPROD_URL ?? "").trim() || KOIOS_PREPROD_URL_DEFAULT;
    provider = { kind: "koios", url: koiosUrl };
  }

  // A signing wallet is needed in both modes.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/**
 * Chain time in POSIX ms, from the provider's tip block. The VM wall clock
 * can run a few seconds ahead of the chain tip; a transaction whose
 * `invalidBefore` slot is still in the future is refused with
 * OutsideValidityIntervalUTxO. Using the tip block's time guarantees the
 * validity lower bound is at or behind the current slot. Falls back to the
 * wall clock minus 2 minutes when the tip cannot be read.
 */
export async function getChainNowMs(
  provider: ChainProvider,
): Promise<number> {
  try {
    const tip = await provider.get("tip");
    const blockTime = Array.isArray(tip) ? Number(tip[0]?.block_time) : NaN;
    if (Number.isFinite(blockTime) && blockTime > 0) return blockTime * 1000;
  } catch {
    // fall through to the wall-clock fallback
  }
  return Date.now() - 120_000;
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    // Two-arg form wires up the faucet/topup admin API when available.
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  // Koios public tier (no token): a *.koios.rest URL is converted to Mesh's
  // network-name form (e.g. https://preprod.koios.rest/api/v1 -> "preprod").
  // Mesh's URL form ALWAYS sets `Authorization: Bearer ${token}` — with no
  // token arg that becomes `Bearer undefined`, which Koios rejects with 403
  // "Unauthorized Auth Token". The network-name form only sets the header
  // when a token string is actually given, so the keyless request carries no
  // Authorization header at all (verified live 10 Des 2026: tip + protocol
  // params OK). Non-koios.rest URLs keep the URL form.
  // NOTE: the single-arg call type-checks via the `baseUrl: string` overload;
  // at runtime Mesh treats any non-http string as a network name.
  const koiosMatch = config.url.match(
    /^https:\/\/([a-z0-9-]+)\.koios\.rest\/api\/v1\/?$/i,
  );
  if (koiosMatch) return new KoiosProvider(koiosMatch[1]);
  return new KoiosProvider(config.url);
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: VestingEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Wire up a provider (Yaci devnet or Koios Preprod, per the environment), a
 * mnemonic-backed MeshWallet, and a VestingContract. The contract uses the
 * blueprint bundled at build time. The wallet is initialized and ready to use.
 * Backend convenience; a frontend passes its CIP-30 wallet API and constructs
 * VestingContract directly.
 */
export async function createVestingContractFromEnv(options: {
  env: VestingEnv;
}): Promise<{
  contract: VestingContract;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env } = options;
  // The wallet and the contract share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and each transaction's submit() clears that cache, so the next
  // build sees the UTxOs the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();

  const contract = new VestingContract({
    provider,
    network: await resolveNetwork(env, provider),
    wallet,
  });

  return { contract, wallet, provider };
}
/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on Koios (use a pre-funded wallet
 * there). Requires YACI_ADMIN_URL to have been published to ../.env by the
 * devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
