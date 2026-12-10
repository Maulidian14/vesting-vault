// Browser-safe helpers for the frontend. The chain is read through Koios
// Preprod (no key) and transactions are signed by the user's own CIP-30
// wallet. The off-chain library (vesting-vault-off-chain) carries the
// bundled blueprint, so the script address and datum shapes always match
// the deployed validator. No mnemonic ever lives here.
import {
  deserializeDatum,
  KoiosProvider,
  type BrowserWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  getBundledValidators,
  vestedQuantity,
  vestingDatumFromData,
  vestingScript,
  vestingScriptAddress,
  VestingContract,
  type VestingDatum,
} from "vesting-vault-off-chain";

export const NETWORK = "preprod" as const;

/** Koios Preprod via Mesh's network-name form (no Authorization header). */
export function getKoiosProvider(): KoiosProvider {
  return new KoiosProvider("preprod");
}

/**
 * Chain time in POSIX ms, from the tip block. Same reason as the off-chain
 * `getChainNowMs`: the wall clock can run ahead of the chain tip, and a
 * transaction whose `invalidBefore` slot is still in the future is refused
 * with OutsideValidityIntervalUTxO. Falls back to the wall clock minus
 * 2 minutes when the tip cannot be read.
 */
export async function getChainNowMs(
  provider: KoiosProvider,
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

/** Bech32 address of the vesting script on preprod (network id 0). */
export function getScriptAddress(): string {
  const { vesting } = getBundledValidators();
  return vestingScriptAddress(vestingScript(vesting), 0);
}

export function makeContract(
  provider: KoiosProvider,
  wallet: BrowserWallet,
): VestingContract {
  return new VestingContract({ provider, network: NETWORK, wallet });
}

export type ScheduleStatus =
  | "locked"
  | "vesting"
  | "vested"
  | "recoverable";

export type Schedule = {
  txHash: string;
  outputIndex: number;
  utxo: UTxO;
  datum: VestingDatum;
  /** Total ADA locked in this schedule. */
  adaTotal: number;
  /** ADA vested at `nowMs`. */
  adaVested: number;
  status: ScheduleStatus;
};

function adaOf(datum: VestingDatum): bigint {
  const ada = datum.vesting.find(
    (a) => a.policyId === "" && a.assetName === "",
  );
  return ada ? ada.total : 0n;
}

export function scheduleStatus(
  datum: VestingDatum,
  nowMs: number,
): ScheduleStatus {
  if (nowMs > datum.recoveryTime) return "recoverable";
  if (nowMs >= datum.endTime) return "vested";
  if (nowMs > datum.startTime) return "vesting";
  return "locked";
}

/** Every vesting UTxO currently sitting at the script address. */
export async function fetchSchedules(
  provider: KoiosProvider,
  nowMs: number,
): Promise<Schedule[]> {
  const scriptAddress = getScriptAddress();
  const utxos = await provider.fetchAddressUTxOs(scriptAddress);
  const out: Schedule[] = [];
  for (const utxo of utxos) {
    if (utxo.output.plutusData === undefined) continue;
    let datum: VestingDatum;
    try {
      datum = vestingDatumFromData(
        deserializeDatum(utxo.output.plutusData),
      );
    } catch {
      continue; // not a vesting datum — ignore
    }
    const total = adaOf(datum);
    out.push({
      txHash: utxo.input.txHash,
      outputIndex: utxo.input.outputIndex,
      utxo,
      datum,
      adaTotal: Number(total) / 1_000_000,
      adaVested:
        Number(vestedQuantity(total, datum.startTime, datum.endTime, nowMs)) /
        1_000_000,
      status: scheduleStatus(datum, nowMs),
    });
  }
  out.sort((a, b) => b.datum.startTime - a.datum.startTime);
  return out;
}

export function formatAda(value: number): string {
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;
}

export function formatTime(ms: number): string {
  return new Date(ms).toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function shortHash(hash: string, n = 8): string {
  return `${hash.slice(0, n)}…${hash.slice(-n)}`;
}

export function koiosTxUrl(txHash: string): string {
  return `https://preprod.koios.rest/api/v1/tx_info?_tx_hashes=${txHash}`;
}

export function cardanoscanTxUrl(txHash: string): string {
  return `https://preprod.cardanoscan.io/transaction/${txHash}`;
}
