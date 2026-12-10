import { deserializeDatum, mConStr0, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  assertLockValue,
  assertValidBundle,
  cancelParts,
  claimParts,
  getBundledValidators,
  vestingScript,
  hasBundledBlueprint,
  lockParts,
  requiredRemainder,
  sortVestingBundle,
  vestedQuantity,
  vestingDatumFromData,
  vestingDatumToData,
  VestingContract,
  type VestingDatum,
  vestingScriptAddress,
  type VestedAsset,
} from "./contract.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — datum math, bundle
// validation and part building are pure (the script comes from the bundled
// blueprint, never from the network).
const bundled = hasBundledBlueprint();

const BENEFICIARY = "11".repeat(28);
const LOCKER = "44".repeat(28);
const TOKEN_POLICY = "33".repeat(28);
const TOKEN_NAME_HEX = "544f4b454e"; // "TOKEN"

const DATUM: VestingDatum = {
  beneficiary: { kind: "key", hash: BENEFICIARY },
  locker: { kind: "key", hash: LOCKER },
  vesting: [
    { policyId: "", assetName: "", total: 100n },
    { policyId: TOKEN_POLICY, assetName: TOKEN_NAME_HEX, total: 10n },
  ],
  startTime: 1000,
  endTime: 2000,
  recoveryTime: 3000,
};

/** A dummy script: enough for the validation-throw paths, which never use it. */
const DUMMY_SCRIPT = { code: "00", version: "V3" } as const;

describe("Vesting off-chain", () => {
  it("round-trips a datum through CBOR", () => {
    const cbor = serializeData(vestingDatumToData(DATUM));
    expect(vestingDatumFromData(deserializeDatum(cbor))).toEqual(DATUM);
  });

  it("round-trips a script-credential datum through CBOR", () => {
    const scriptDatum: VestingDatum = {
      ...DATUM,
      beneficiary: { kind: "script", hash: "22".repeat(28) },
    };
    const cbor = serializeData(vestingDatumToData(scriptDatum));
    expect(vestingDatumFromData(deserializeDatum(cbor))).toEqual(scriptDatum);
  });

  it("rejects a datum that is not a vesting datum", () => {
    const cbor = serializeData(mConStr0([]));
    expect(() => vestingDatumFromData(deserializeDatum(cbor))).toThrow(
      /VestingDatum/,
    );
  });

  it("vestedQuantity: 0 at/before start, full at/after end", () => {
    expect(vestedQuantity(100n, 1000, 2000, 500)).toBe(0n);
    expect(vestedQuantity(100n, 1000, 2000, 1000)).toBe(0n);
    expect(vestedQuantity(100n, 1000, 2000, 2000)).toBe(100n);
    expect(vestedQuantity(100n, 1000, 2000, 9999)).toBe(100n);
  });

  it("vestedQuantity: half at the midpoint, floors fractions", () => {
    expect(vestedQuantity(100n, 1000, 2000, 1500)).toBe(50n);
    // 3 * (1500-1000)/(2000-1000) = 1.5 → 1
    expect(vestedQuantity(3n, 1000, 2000, 1500)).toBe(1n);
  });

  it("requiredRemainder: full before start, half at midpoint, empty at end", () => {
    expect(requiredRemainder(DATUM, 1000)).toEqual(DATUM.vesting);
    expect(requiredRemainder(DATUM, 1500)).toEqual([
      { policyId: "", assetName: "", total: 50n },
      { policyId: TOKEN_POLICY, assetName: TOKEN_NAME_HEX, total: 5n },
    ]);
    expect(requiredRemainder(DATUM, 2000)).toEqual([]);
  });

  it("sortVestingBundle orders ada first, then by policy id", () => {
    const unsorted: VestedAsset[] = [
      { policyId: TOKEN_POLICY, assetName: TOKEN_NAME_HEX, total: 10n },
      { policyId: "", assetName: "", total: 100n },
    ];
    expect(sortVestingBundle(unsorted)).toEqual(DATUM.vesting);
  });

  it("assertValidBundle accepts a sorted bundle and rejects bad ones", () => {
    expect(() => assertValidBundle(DATUM.vesting)).not.toThrow();
    expect(() =>
      assertValidBundle([
        { policyId: "", assetName: "", total: 100n },
        { policyId: "", assetName: "", total: 10n },
      ]),
    ).toThrow(/duplicates/);
    expect(() =>
      assertValidBundle([
        { policyId: TOKEN_POLICY, assetName: TOKEN_NAME_HEX, total: 10n },
        { policyId: "", assetName: "", total: 100n },
      ]),
    ).toThrow(/strictly ascending/);
    expect(() =>
      assertValidBundle([{ policyId: "", assetName: "", total: -1n }]),
    ).toThrow(/negative/);
  });

  it("assertLockValue accepts exact totals and rejects shortfall/excess", () => {
    const exact = [
      { unit: "lovelace", quantity: "1500000" },
      { unit: TOKEN_POLICY + TOKEN_NAME_HEX, quantity: "10" },
    ];
    // Ada total 100 is below the 1.5M floor, so the floor governs the ada.
    expect(() =>
      assertLockValue(DATUM, exact, { minLovelace: 1_500_000n }),
    ).not.toThrow();
    expect(() =>
      assertLockValue(
        DATUM,
        [{ unit: TOKEN_POLICY + TOKEN_NAME_HEX, quantity: "9" }],
        { minLovelace: 1_500_000n },
      ),
    ).toThrow(/short/);
    expect(() =>
      assertLockValue(
        DATUM,
        [
          { unit: "lovelace", quantity: "2000000" },
          { unit: TOKEN_POLICY + TOKEN_NAME_HEX, quantity: "10" },
        ],
        { minLovelace: 1_500_000n },
      ),
    ).toThrow(/exceeds/);
  });

  it("assertLockValue warns instead of throwing when excess is allowed", () => {
    const warned: string[] = [];
    expect(() =>
      assertLockValue(
        DATUM,
        [
          { unit: "lovelace", quantity: "2000000" },
          { unit: TOKEN_POLICY + TOKEN_NAME_HEX, quantity: "10" },
        ],
        {
          minLovelace: 1_500_000n,
          allowUnprotectedValue: true,
          logger: { warn: (msg: string) => warned.push(msg) },
        },
      ),
    ).not.toThrow();
    expect(warned.length).toBe(1);
  });

  it("lockParts rejects a bad schedule and a bad bundle", () => {
    expect(() =>
      lockParts({
        script: DUMMY_SCRIPT,
        datum: { ...DATUM, startTime: 2000, endTime: 2000 },
      }),
    ).toThrow(/startTime < endTime < recoveryTime/);
    expect(() =>
      lockParts({
        script: DUMMY_SCRIPT,
        datum: {
          ...DATUM,
          vesting: [
            { policyId: "", assetName: "", total: 100n },
            { policyId: "", assetName: "", total: 10n },
          ],
        },
      }),
    ).toThrow(/duplicates/);
  });

  it.runIf(bundled)("bundles the linear_vesting validator from the blueprint", () => {
    const { vesting } = getBundledValidators();
    expect(vesting.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "derives the vesting script address from the bundled blueprint",
    () => {
      // No validators passed — the contract uses the bundled blueprint.
      const contract = new VestingContract({
        // Pure derivation does not touch these; cast for the offline test.
        provider: undefined as never,
        wallet: undefined as never,
        network: "preprod",
      });
      const address = contract.getScriptAddress();
      // Preprod/preview script addresses are bech32 with the `addr_test` HRP.
      expect(address.startsWith("addr_test")).toBe(true);
    },
  );

  it.runIf(bundled)("lockParts builds one output at the script address", () => {
    const script = vestingScript(getBundledValidators().vesting);
    const parts = lockParts({ script, datum: DATUM });
    expect(parts).toHaveLength(1);
  });

  it.runIf(bundled)(
    "claimParts keeps a continuation when partially vested, none when fully vested",
    () => {
      const script = vestingScript(getBundledValidators().vesting);
      const utxo = {
        input: { txHash: "00".repeat(32), outputIndex: 0 },
        output: {
          address: vestingScriptAddress(script, 0),
          amount: [{ unit: "lovelace", quantity: "101500000" }],
          plutusData: serializeData(vestingDatumToData(DATUM)),
        },
      };
      const partial = claimParts({
        script,
        vestingUtxo: utxo,
        datum: DATUM,
        validFrom: 1500,
      });
      expect(partial[1]).not.toBe(false);
      const full = claimParts({
        script,
        vestingUtxo: utxo,
        datum: DATUM,
        validFrom: 2000,
      });
      expect(full[1]).toBe(false);
    },
  );

  it.runIf(bundled)("cancelParts rejects at/before recoveryTime", () => {
    const script = vestingScript(getBundledValidators().vesting);
    const utxo = {
      input: { txHash: "00".repeat(32), outputIndex: 0 },
      output: {
        address: vestingScriptAddress(script, 0),
        amount: [{ unit: "lovelace", quantity: "101500000" }],
      },
    };
    expect(() =>
      cancelParts({ script, vestingUtxo: utxo, datum: DATUM, validFrom: 3000 }),
    ).toThrow(/recoveryTime/);
    const parts = cancelParts({
      script,
      vestingUtxo: utxo,
      datum: DATUM,
      validFrom: 3001,
    });
    expect(parts).toHaveLength(3);
  });
});
