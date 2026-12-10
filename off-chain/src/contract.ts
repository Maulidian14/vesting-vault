import {
  applyCborEncoding,
  type Asset,
  BuiltTx,
  type BuiltinByteString,
  type Data,
  deserializeDatum,
  guard,
  type IFetcher,
  type Integer,
  type ISubmitter,
  type LanguageVersion,
  type List,
  mConStr0,
  mConStr1,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Vesting Vault — off-chain bindings (MeshJS).
//
// Adapted from the ContractsLibrary MeshJS library
// (`input-output-hk/contracts-library`, `offchain/meshjs/lib/src/vesting/`,
// Apache-2.0):
//   - datum/redeemer encoding, the vesting math, bundle validation and
//     `assertLockValue` follow `vesting/datum.ts` and `vesting/vesting.ts`;
//   - authorization (key signer / script withdraw-0) follows
//     `authorization.ts`.
//
// Two deliberate departures from the library:
//   1. The library pins its own compiled script in `vesting/blueprint.ts`.
//      This project reads the script from the bundled CIP-57 blueprint
//      (`../blueprint/plutus.json`, via `./blueprint.generated.js`) — the
//      on-chain → off-chain contract in this repo (see AGENTS.md). The
//      part-builders therefore take the `PlutusScript` as a parameter.
//   2. `cancelParts` requires `validFrom > recoveryTime` (strict), where the
//      library allows `==`. The validator rejects `==` (spec/vesting.md
//      §"Cancel"), so the stricter builder check fails fast with a clear
//      error instead of an on-chain rejection.
//
// New here: `vestingDatumFromData` — parses a `VestingDatum` back out of a
// UTxO's inline datum, so the CLI can claim/cancel a lock it only knows by
// transaction hash.
//
// This module has no Node-only dependencies (no `fs`), so it is safe to
// import in a browser frontend as well as a backend. The on-chain blueprint
// is bundled in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the contract always knows its validator
// — consumers never supply it.

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** Default floor (lovelace) for a continuing output's ada (library default). */
export const DEFAULT_MIN_UTXO_LOVELACE = 1_500_000n;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** A credential: a key hash, or the hash of an approving script. */
export type Credential =
  | { kind: "key"; hash: string }
  | { kind: "script"; hash: string };

/** One asset in a vesting bundle, with its original total quantity. */
export type VestedAsset = {
  /** Policy id; "" for ada. */
  policyId: string;
  /** Asset name as a hex string; "" for ada. */
  assetName: string;
  total: bigint;
};

/** Immutable vesting state (inline datum). Times are POSIX milliseconds. */
export type VestingDatum = {
  beneficiary: Credential;
  locker: Credential;
  vesting: VestedAsset[];
  startTime: number;
  endTime: number;
  recoveryTime: number;
};

// Aiken prefixes validator titles with their module name, e.g.
// "linear_vesting.linear_vesting.spend". We match on the
// "<validator>.<purpose>" suffix so the lookup is independent of the module
// (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The compiled `linear_vesting` spend validator out of a blueprint. */
export function getVestingValidators(blueprint: Blueprint): {
  vesting: string;
} {
  return { vesting: findValidator(blueprint, "linear_vesting.spend") };
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The vesting validator bundled at build time. Throws if none was bundled —
 * build the on-chain component and run the off-chain `just build`, or pass
 * `validators` to the contract explicitly.
 */
export function getBundledValidators(): { vesting: string } {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `validators` to VestingContract.",
    );
  }
  return getVestingValidators(bundledBlueprint);
}

// ---------------------------------------------------------------------------
// Datum / redeemer encoding
// ---------------------------------------------------------------------------

/** Credential → Constr 0 [vkh] (key) | Constr 1 [scripthash] (script). */
export function credentialToData(c: Credential): Data {
  return c.kind === "key" ? mConStr0([c.hash]) : mConStr1([c.hash]);
}

export function vestedAssetToData(a: VestedAsset): Data {
  return mConStr0([a.policyId, a.assetName, a.total]);
}

export function vestingDatumToData(d: VestingDatum): Data {
  return mConStr0([
    credentialToData(d.beneficiary),
    credentialToData(d.locker),
    d.vesting.map(vestedAssetToData),
    d.startTime,
    d.endTime,
    d.recoveryTime,
  ]);
}

/** The `Claim` redeemer (beneficiary withdraws the vested portion). */
export function claimRedeemer(): Data {
  return mConStr0([]);
}

/** The `Cancel` redeemer (locker recovers the remainder after recoveryTime). */
export function cancelRedeemer(): Data {
  return mConStr1([]);
}

// --- Parsing a datum back out of a UTxO (for the CLI) -----------------------
// `deserializeDatum` returns plain objects: Constr `{ constructor: bigint,
// fields: Data[] }`, bytes `{ bytes: "<hex>" }`, ints `{ int: bigint }`,
// lists `{ list: Data[] }`.

function asConstr(d: Data): { constructor: bigint; fields: Data[] } {
  const c = d as unknown as { constructor?: unknown; fields?: unknown };
  if (typeof c.constructor !== "bigint" || !Array.isArray(c.fields)) {
    throw new Error("Invalid datum: expected a Constr");
  }
  return c as { constructor: bigint; fields: Data[] };
}

function asBytes(d: Data): string {
  const b = (d as unknown as BuiltinByteString).bytes;
  if (typeof b !== "string") throw new Error("Invalid datum: expected bytes");
  return b;
}

function asInt(d: Data): bigint {
  const i = (d as unknown as Integer).int;
  if (typeof i !== "bigint") throw new Error("Invalid datum: expected an int");
  return i;
}

function asList(d: Data): Data[] {
  const l = (d as unknown as List).list;
  if (!Array.isArray(l)) throw new Error("Invalid datum: expected a list");
  return l;
}

function credentialFromData(d: Data): Credential {
  const c = asConstr(d);
  const hash = asBytes(c.fields[0]!);
  if (c.constructor === 0n) return { kind: "key", hash };
  if (c.constructor === 1n) return { kind: "script", hash };
  throw new Error(`Invalid datum: unknown credential constructor ${c.constructor}`);
}

/**
 * Parse a `VestingDatum` out of deserialized datum data. Throws on a datum
 * that is not a vesting datum (wrong shape, wrong constructors, time out of
 * the safe-integer range).
 */
export function vestingDatumFromData(data: Data): VestingDatum {
  const datum = asConstr(data);
  if (datum.constructor !== 0n || datum.fields.length !== 6) {
    throw new Error("Invalid datum: expected VestingDatum (Constr 0, 6 fields)");
  }
  const [beneficiary, locker, vesting, start, end, recovery] = datum.fields as [
    Data,
    Data,
    Data,
    Data,
    Data,
    Data,
  ];
  const startTime = asInt(start);
  const endTime = asInt(end);
  const recoveryTime = asInt(recovery);
  for (const [name, t] of [
    ["startTime", startTime],
    ["endTime", endTime],
    ["recoveryTime", recoveryTime],
  ] as const) {
    if (t > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid datum: ${name} exceeds the safe-integer range`);
    }
  }
  return {
    beneficiary: credentialFromData(beneficiary),
    locker: credentialFromData(locker),
    vesting: asList(vesting).map((entry) => {
      const asset = asConstr(entry);
      if (asset.constructor !== 0n || asset.fields.length !== 3) {
        throw new Error("Invalid datum: expected VestedAsset (Constr 0, 3 fields)");
      }
      return {
        policyId: asBytes(asset.fields[0]!),
        assetName: asBytes(asset.fields[1]!),
        total: asInt(asset.fields[2]!),
      };
    }),
    startTime: Number(startTime),
    endTime: Number(endTime),
    recoveryTime: Number(recoveryTime),
  };
}

// ---------------------------------------------------------------------------
// Vesting math + bundle validation (mirrors on-chain `vested_quantity`)
// ---------------------------------------------------------------------------

/**
 * Quantity of an asset vested by `now`, mirroring `vested_quantity` in
 * `onchain/validators/linear_vesting.ak`. Floored via BigInt division,
 * non-decreasing in `now`. All times in POSIX milliseconds. Caller guarantees
 * `start < end`.
 */
export function vestedQuantity(
  total: bigint,
  start: number,
  end: number,
  now: number,
): bigint {
  if (now <= start) return 0n;
  if (now >= end) return total;
  return (total * BigInt(now - start)) / BigInt(end - start);
}

/**
 * For each asset in the bundle, the quantity that must REMAIN locked in the
 * continuing output at time `now`: `total - vested(now)`. Entries that reach
 * zero are dropped. Returns [] when fully vested (no continuing output needed).
 */
export function requiredRemainder(
  datum: VestingDatum,
  now: number,
): VestedAsset[] {
  return datum.vesting
    .map((a) => ({
      ...a,
      total:
        a.total - vestedQuantity(a.total, datum.startTime, datum.endTime, now),
    }))
    .filter((a) => a.total > 0n);
}

/** Byte-wise order on `(policyId, assetName)`, matching the on-chain check. */
function compareAssetKey(a: VestedAsset, b: VestedAsset): number {
  const cmp = (x: string, y: string) => {
    const [l, r] = [x.toLowerCase(), y.toLowerCase()];
    return l < r ? -1 : l > r ? 1 : 0;
  };
  return cmp(a.policyId, b.policyId) || cmp(a.assetName, b.assetName);
}

/**
 * Returns a copy of `vesting` sorted into the order the validator requires
 * (byte-wise by policy id, then asset name; ada first). Does not merge
 * duplicates: `assertValidBundle` still rejects them.
 */
export function sortVestingBundle(vesting: VestedAsset[]): VestedAsset[] {
  return [...vesting].sort(compareAssetKey);
}

/**
 * Throws unless `vesting` is well-formed (spec §3.1): keys strictly ascending
 * (so no asset appears twice) and every total non-negative. A bundle that
 * breaks this can never be claimed; only the locker can recover it after
 * `recoveryTime`.
 */
export function assertValidBundle(vesting: VestedAsset[]): void {
  vesting.forEach((a, i) => {
    if (a.total < 0n) {
      throw new Error(`Invalid vesting bundle: negative total at index ${i}`);
    }
    if (i > 0 && compareAssetKey(vesting[i - 1]!, a) >= 0) {
      throw new Error(
        `Invalid vesting bundle: entries must be strictly ascending by (policyId, assetName) with no duplicates (index ${i}); use sortVestingBundle`,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Lock-value validation (off-chain duty: the validator does NOT check a lock)
// ---------------------------------------------------------------------------

function assetUnit(policyId: string, assetName: string): string {
  return policyId === "" ? "lovelace" : policyId + assetName;
}

/** Continuing-output assets: the required remainder, with ada floored to
 * `minLovelace` (adding an ada entry if the bundle has none). Zero-quantity
 * entries are omitted: they cannot be represented as an output asset. */
function remainderToAssets(
  remainder: VestedAsset[],
  minLovelace: bigint,
): Asset[] {
  const assets: Asset[] = [];
  let hasAda = false;
  for (const a of remainder) {
    const unit = assetUnit(a.policyId, a.assetName);
    if (unit === "lovelace") {
      hasAda = true;
      const q = a.total < minLovelace ? minLovelace : a.total;
      if (q > 0n) assets.push({ unit, quantity: q.toString() });
    } else if (a.total > 0n) {
      assets.push({ unit, quantity: a.total.toString() });
    }
  }
  if (!hasAda && minLovelace > 0n) {
    assets.unshift({ unit: "lovelace", quantity: minLovelace.toString() });
  }
  return assets;
}

const ADA_KEY = ":";

/** Canonical case-insensitive key for a datum asset. */
function datumAssetKey(a: VestedAsset): string {
  return `${a.policyId.toLowerCase()}:${a.assetName.toLowerCase()}`;
}

/** Canonical key for a MeshJS `Asset.unit` (`lovelace` or policy+name). */
function unitAssetKey(unit: string): string {
  if (unit === "lovelace") return ADA_KEY;
  if (unit.length < 56) {
    throw new Error(`Invalid asset unit: expected policy id plus asset name`);
  }
  return `${unit.slice(0, 56).toLowerCase()}:${unit.slice(56).toLowerCase()}`;
}

function displayUnit(unit: string): string {
  return unit === "lovelace" ? "ada" : unit;
}

export type LockValueOptions = {
  /** Ada floor used when building the default lock output, in lovelace. */
  minLovelace: bigint;
  /**
   * Permit value beyond the scheduled totals (including unlisted assets)
   * instead of rejecting it. Such value is not schedule-protected: the
   * beneficiary can sweep it on the first partial claim.
   */
  allowUnprotectedValue?: boolean;
  /** Warning sink for intentional unprotected value; defaults to `console`. */
  logger?: Pick<Console, "warn">;
};

/**
 * Validate that a lock output's value matches the datum totals (spec §4.1).
 *
 * Rejects:
 * - a shortfall of any asset listed in `vesting` (it blocks partial claims), and
 * - value above the scheduled totals, unlisted tokens, or unlisted ada beyond
 *   the min-ada floor, unless `allowUnprotectedValue` is set.
 *
 * The ada allowance is `max(listed ada total, minLovelace)`: the output needs
 * min-ada to exist, and that unavoidable floor is always permitted.
 */
export function assertLockValue(
  datum: VestingDatum,
  assets: Asset[],
  options: LockValueOptions,
): void {
  if (options.minLovelace < 0n) {
    throw new Error("Invalid minUtxoLovelace: must be non-negative");
  }

  const actual = new Map<string, { unit: string; quantity: bigint }>();
  for (const asset of assets) {
    if (!/^\d+$/.test(asset.quantity)) {
      throw new Error(
        `Invalid lock value: ${displayUnit(asset.unit)} quantity '${asset.quantity}' is not a non-negative integer`,
      );
    }
    const quantity = BigInt(asset.quantity);
    if (quantity === 0n) continue;
    const key = unitAssetKey(asset.unit);
    const previous = actual.get(key);
    actual.set(key, {
      unit: asset.unit,
      quantity: (previous?.quantity ?? 0n) + quantity,
    });
  }

  const shortfalls: string[] = [];
  for (const required of datum.vesting) {
    const have = actual.get(datumAssetKey(required))?.quantity ?? 0n;
    if (have < required.total) {
      shortfalls.push(
        `${required.total - have} of ${displayUnit(assetUnit(required.policyId, required.assetName))}`,
      );
    }
  }
  if (shortfalls.length > 0) {
    throw new Error(
      `Invalid lock value: output is short of the datum totals (${shortfalls.join(", ")}); a shortfall blocks every partial claim until endTime`,
    );
  }

  const actualAda = actual.get(ADA_KEY)?.quantity ?? 0n;
  if (actualAda < options.minLovelace) {
    throw new Error(
      `Invalid lock value: output holds ${actualAda} lovelace but the min-ada floor is ${options.minLovelace}`,
    );
  }

  // Every listed asset may be present up to its scheduled total. Ada gets the
  // extra min-ada allowance because an output cannot exist without it.
  const allowed = new Map<string, bigint>();
  for (const listed of datum.vesting) {
    allowed.set(datumAssetKey(listed), listed.total);
  }
  const listedAda = allowed.get(ADA_KEY) ?? 0n;
  if (options.minLovelace > listedAda) {
    allowed.set(ADA_KEY, options.minLovelace);
  }

  const excesses: string[] = [];
  for (const [key, asset] of actual) {
    const excess = asset.quantity - (allowed.get(key) ?? 0n);
    if (excess > 0n) {
      excesses.push(`${excess} of ${displayUnit(asset.unit)}`);
    }
  }
  if (excesses.length === 0) return;

  const detail = excesses.join(", ");
  const consequence =
    "value beyond the scheduled totals is not schedule-protected and can be swept by the beneficiary on the first partial claim";
  if (!options.allowUnprotectedValue) {
    throw new Error(
      `Invalid lock value: ${detail} exceeds the datum totals; ${consequence}. Pass allowUnprotectedValue: true only if intentional`,
    );
  }
  (options.logger ?? console).warn(
    `Vesting lock includes unprotected value: ${detail}; ${consequence}.`,
  );
}

// ---------------------------------------------------------------------------
// Authorization (key signer / script withdraw-0)
// ---------------------------------------------------------------------------

/**
 * How to satisfy a **script** credential: invoke its approving script as a
 * withdraw-0. Provide the script either inline (`scriptCbor`) or by reference
 * (`reference`). For the common case you only need `{ scriptCbor, redeemer }`.
 */
export type ScriptAuthorizer = {
  /** The approving script, inlined (hex). Provide this OR `reference`. */
  scriptCbor?: string;
  /** Or an on-chain UTxO carrying the approving script as a reference script. */
  reference?: UTxO;
  /**
   * Script hash. Computed from `scriptCbor` when omitted; required alongside
   * `reference` if the reference UTxO does not carry one.
   */
  scriptHash?: string;
  /** Redeemer the approving script expects. Defaults to unit (`Constr 0 []`). */
  redeemer?: Data;
  /** Plutus version of the approving script. Default `"V3"`. */
  version?: LanguageVersion;
  /**
   * Escape hatch: you add the authorizing parts yourself, so the library wires
   * nothing. For genuinely custom invocations.
   */
  manual?: boolean;
};

const UNIT: Data = mConStr0([]);

/**
 * The script hash an authorizer will invoke, or `undefined` when the
 * credential needs no script invocation (a key credential, or `manual: true`).
 * Throws for a script credential whose authorizer cannot be resolved.
 */
export function authorizerScriptHash(
  credential: Credential,
  authorizer: ScriptAuthorizer | undefined,
): string | undefined {
  if (credential.kind === "key" || !authorizer || authorizer.manual) {
    return undefined;
  }
  const version = authorizer.version ?? "V3";
  const hash =
    authorizer.scriptHash ??
    (authorizer.scriptCbor !== undefined
      ? resolveScriptHash(authorizer.scriptCbor, version)
      : authorizer.reference?.output.scriptHash);
  if (hash === undefined) {
    throw new Error(
      "Cannot determine the authorizer script hash: provide `scriptCbor`, or " +
        "`scriptHash` alongside `reference`.",
    );
  }
  return hash;
}

/**
 * The parts that authorize `credential`.
 *
 * - Key credential: a required signer (`authorizer` is ignored).
 * - Script credential: the withdraw-0 described by `authorizer`, after
 *   verifying the script hash matches the credential. A script held in a
 *   reference output is read from it.
 *
 * Throws early on a missing or mismatched authorizer, so mistakes surface as
 * a clear error rather than an unsatisfiable transaction.
 */
export function authorizationParts(
  credential: Credential,
  authorizer: ScriptAuthorizer | undefined,
): PartEntry[] {
  if (credential.kind === "key") {
    return [guard.pubKey({ keyHash: credential.hash })];
  }
  if (!authorizer) {
    throw new Error(
      "This credential is a script, so it must be authorized by invoking its " +
        "approving script. Pass `authorizer: { scriptCbor, redeemer }` (or " +
        "`{ manual: true }` if you add the withdrawal yourself).",
    );
  }
  if (authorizer.manual) return [];

  const version = authorizer.version ?? "V3";
  const hash = authorizerScriptHash(credential, authorizer);
  if (hash !== credential.hash) {
    throw new Error(
      `Authorizer script hash (${hash}) does not match the credential in the ` +
        `datum (${credential.hash}).`,
    );
  }

  let script: { code: string; version: LanguageVersion } | {
    reference: UTxO;
    scriptHash: string;
    version: LanguageVersion;
  };
  if (authorizer.scriptCbor !== undefined) {
    script = { code: authorizer.scriptCbor, version };
  } else if (authorizer.reference !== undefined) {
    script = { reference: authorizer.reference, scriptHash: hash, version };
  } else {
    throw new Error(
      "`authorizer` needs one of `scriptCbor`, `reference`, or `manual: true`.",
    );
  }
  return [
    withdrawal.plutus({
      script,
      redeemer: { data: authorizer.redeemer ?? UNIT },
      amount: 0n,
    }),
  ];
}

// ---------------------------------------------------------------------------
// Transaction part builders
// ---------------------------------------------------------------------------

/** The Plutus V3 script in the form MeshJS expects (double-CBOR-encoded). */
export function vestingScript(compiledCode: string): PlutusScript {
  return { code: applyCborEncoding(compiledCode), version: LANGUAGE_VERSION };
}

/** Bech32 address of the vesting script for the given network id (0 = test). */
export function vestingScriptAddress(
  script: PlutusScript,
  networkId = 0,
): string {
  return serializePlutusScript(script, undefined, networkId).address;
}

export type LockParams = {
  /** The vesting script (from the bundled blueprint). */
  script: PlutusScript;
  /** The vesting terms. `startTime`/`endTime` are POSIX milliseconds. */
  datum: VestingDatum;
  /**
   * Exact assets to lock. Defaults to the datum's `vesting` bundle with ada
   * floored to `minUtxoLovelace`.
   *
   * The value must cover every datum total. Unlisted value and quantities
   * above the scheduled totals are rejected because they are not
   * schedule-protected (the beneficiary can sweep them immediately).
   */
  lockAssets?: Asset[];
  /**
   * Opt in to locking value beyond the datum totals (including unlisted
   * assets). This emits a warning: that value is not schedule-protected and
   * can be swept by the beneficiary on the first partial claim.
   */
  allowUnprotectedValue?: boolean;
  /** Network id of the script address: 0 for test networks, 1 for mainnet. */
  networkId?: number;
  minUtxoLovelace?: bigint;
};

/** Lock: send the bundle to the script with an inline datum. */
export function lockParts(p: LockParams): PartEntry[] {
  const { startTime, endTime, recoveryTime } = p.datum;
  if (!(startTime < endTime && endTime < recoveryTime)) {
    throw new Error(
      "Invalid schedule: require startTime < endTime < recoveryTime",
    );
  }
  assertValidBundle(p.datum.vesting);
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const assets =
    p.lockAssets ?? remainderToAssets(p.datum.vesting, minLovelace); // full bundle, ada floored
  assertLockValue(p.datum, assets, {
    minLovelace,
    allowUnprotectedValue: p.allowUnprotectedValue,
  });

  return [
    output({
      address: vestingScriptAddress(p.script, p.networkId ?? 0),
      value: assets,
      datum: { type: "inline", data: vestingDatumToData(p.datum) },
    }),
  ];
}

export type ClaimParams = {
  /** The vesting script (from the bundled blueprint). */
  script: PlutusScript;
  /** The script UTxO being claimed. */
  vestingUtxo: UTxO;
  /** Its datum (the value you locked with). */
  datum: VestingDatum;
  /**
   * POSIX ms the transaction is valid from: the on-chain "now" the vested
   * amount is computed at. The builder rounds it up to a slot start, which
   * only vests more, so the remainder computed here stays sufficient.
   * Callers must pass a value at or behind chain time (see `getChainNowMs`
   * in node.ts): a wall clock ahead of the chain tip makes `invalidBefore`
   * a future slot and the ledger refuses the transaction with
   * OutsideValidityIntervalUTxO.
   */
  validFrom: number;
  /**
   * Required only when `datum.beneficiary` is a **script** credential: how to
   * invoke its approving script (withdraw-0). Ignored for key beneficiaries.
   */
  authorizer?: ScriptAuthorizer;
  minUtxoLovelace?: bigint;
};

/**
 * Claim: spend the vesting UTxO and return the required remainder to the
 * script (unless fully vested). The claimed portion goes to the payer's change.
 *
 * Works for both key and script beneficiaries: a key beneficiary is added as a
 * required signer; a script beneficiary is authorized via the `authorizer`
 * (see `ScriptAuthorizer`).
 */
export function claimParts(p: ClaimParams): PartEntry[] {
  const { datum, validFrom } = p;
  if (datum.startTime >= datum.endTime) {
    throw new Error("Invalid schedule: startTime must be < endTime");
  }
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const remainder = requiredRemainder(datum, validFrom);

  return [
    spend.plutus({
      utxo: p.vestingUtxo,
      script: p.script,
      redeemer: { data: claimRedeemer() },
    }),
    remainder.length > 0 &&
      output({
        address: p.vestingUtxo.output.address,
        value: remainderToAssets(remainder, minLovelace),
        datum: { type: "inline", data: vestingDatumToData(datum) },
      }),
    authorizationParts(datum.beneficiary, p.authorizer),
    validity({ from: validFrom }),
  ];
}

export type CancelParams = {
  /** The vesting script (from the bundled blueprint). */
  script: PlutusScript;
  /** The script UTxO being recovered. */
  vestingUtxo: UTxO;
  /** Its datum. */
  datum: VestingDatum;
  /**
   * POSIX ms the transaction is valid from; must be strictly after
   * `recoveryTime`. Same chain-time rule as claim: pass a value at or behind
   * chain time (see `getChainNowMs` in node.ts), or the ledger refuses the
   * transaction with OutsideValidityIntervalUTxO.
   */
  validFrom: number;
  /**
   * Required only when `datum.locker` is a **script** credential: how to invoke
   * its approving script (withdraw-0). Ignored for key lockers.
   */
  authorizer?: ScriptAuthorizer;
};

/**
 * Cancel: after `recoveryTime`, the locker recovers the entire remaining
 * bundle to the payer's change. No continuing output is produced.
 *
 * Works for both key and script lockers: a key locker is added as a required
 * signer; a script locker is authorized via the `authorizer`.
 *
 * Note: the library allows `validFrom == recoveryTime`; this builder requires
 * strictly after, because the validator rejects `==` (spec/vesting.md
 * §"Cancel"). Passing exactly `recoveryTime` fails fast here.
 */
export function cancelParts(p: CancelParams): PartEntry[] {
  const { datum, validFrom } = p;
  if (
    !(datum.startTime < datum.endTime && datum.endTime < datum.recoveryTime)
  ) {
    throw new Error(
      "Invalid schedule: require startTime < endTime < recoveryTime",
    );
  }
  if (validFrom <= datum.recoveryTime) {
    throw new Error("Cannot cancel at or before recoveryTime");
  }

  return [
    spend.plutus({
      utxo: p.vestingUtxo,
      script: p.script,
      redeemer: { data: cancelRedeemer() },
    }),
    authorizationParts(datum.locker, p.authorizer),
    validity({ from: validFrom }),
  ];
}

// ---------------------------------------------------------------------------
// Contract: the bundled-blueprint + wallet wiring
// ---------------------------------------------------------------------------

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (KoiosProvider, YaciProvider, ...) is both.
 */
export type VestingProvider = IFetcher & ISubmitter;

export type VestingContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: VestingProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend).
   */
  wallet: TxWallet;
};

export class VestingContract {
  private readonly provider: VestingProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;
  private readonly vestingCompiledCode: string;

  constructor(input: VestingContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the script's execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
    });
    this.networkId =
      typeof input.network === "string"
        ? input.network === "mainnet"
          ? 1
          : 0
        : (input.network.networkId ?? 0) === 1
          ? 1
          : 0;
    this.vestingCompiledCode = getBundledValidators().vesting;
  }

  /** The vesting script from the bundled blueprint (double-CBOR-encoded). */
  getVestingScript(): PlutusScript {
    return vestingScript(this.vestingCompiledCode);
  }

  /** Bech32 address of the vesting script on this contract's network. */
  getScriptAddress(): string {
    return vestingScriptAddress(this.getVestingScript(), this.networkId);
  }

  /**
   * Build a transaction that locks a vesting bundle at the script address
   * with an inline datum. Returns the built, UNSIGNED transaction:
   * `await built.sign()` then `await built.submit()` (the wallet signs), or
   * hand `built.tx` to your own signer.
   */
  lock = async (
    datum: VestingDatum,
    opts?: {
      lockAssets?: Asset[];
      allowUnprotectedValue?: boolean;
      minUtxoLovelace?: bigint;
    },
  ): Promise<BuiltTx> =>
    this.builder.build(
      lockParts({ script: this.getVestingScript(), datum, ...opts }),
      { payer: this.wallet },
    );

  /**
   * Build a transaction that claims the vested portion of a vesting UTxO.
   * `validFrom` is the on-chain "now" (POSIX ms, usually `Date.now()`): the
   * vested amount is computed at that instant, and the remainder returns to
   * the script as a continuing output (unless fully vested). The wallet
   * signing this transaction must be the beneficiary (key credential), or
   * pass `authorizer` for a script beneficiary.
   */
  claim = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom: number,
    authorizer?: ScriptAuthorizer,
  ): Promise<BuiltTx> =>
    this.builder.build(
      claimParts({
        script: this.getVestingScript(),
        vestingUtxo,
        datum,
        validFrom,
        authorizer,
      }),
      { payer: this.wallet },
    );

  /**
   * Build a transaction that recovers the remainder of a vesting UTxO after
   * `recoveryTime`. `validFrom` must be strictly after `recoveryTime`. The
   * wallet signing this transaction must be the locker (key credential), or
   * pass `authorizer` for a script locker.
   */
  cancel = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom: number,
    authorizer?: ScriptAuthorizer,
  ): Promise<BuiltTx> =>
    this.builder.build(
      cancelParts({
        script: this.getVestingScript(),
        vestingUtxo,
        datum,
        validFrom,
        authorizer,
      }),
      { payer: this.wallet },
    );

  /**
   * Find the vesting UTxO produced by a `lock` transaction: the output at
   * the script address carrying an inline datum.
   */
  getVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    const scriptAddress = this.getScriptAddress();
    return utxos.find(
      (u) =>
        u.output.address === scriptAddress &&
        u.output.plutusData !== undefined,
    );
  };

  /**
   * Find the vesting UTxO produced by a `lock` transaction and parse its
   * inline datum. Returns `undefined` when the transaction has no vesting
   * output; throws when the datum is not a vesting datum.
   */
  getVestingDatum = async (
    txHash: string,
  ): Promise<{ utxo: UTxO; datum: VestingDatum } | undefined> => {
    const utxo = await this.getVestingUtxo(txHash);
    if (utxo === undefined) return undefined;
    return {
      utxo,
      datum: vestingDatumFromData(deserializeDatum(utxo.output.plutusData!)),
    };
  };
}
