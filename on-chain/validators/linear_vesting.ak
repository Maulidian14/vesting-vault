//// Linear vesting — spending validator for the Vesting Vault.
////
//// Forked / adapted from the ContractsLibrary reference validator
//// (`input-output-hk/contracts-library`, `onchain/validators/linear_vesting.ak`,
//// Apache-2.0, commit 34747a100eb1be1c0477eec2ff09c2e76b9c614e):
//// a thin wrapper that dispatches on the redeemer and delegates to the
//// reusable logic in `contracts_library/vesting/linear`
//// (package `input-output-hk/contracts-library-aiken` v0.2.0, declared in
//// `aiken.toml`). The tests below are our own: they cover the vesting formula,
//// the Claim/Cancel paths, and the spec's must-reject cases.
////
//// Spec: `spec/vesting.md` (condensed from the library's
//// `docs/vesting/spec.md`). Schedule: pure linear, no cliff; times are POSIX
//// milliseconds; `now` is the lower bound of the validity range.

use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  DatumHash, InlineDatum, Input, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/vesting/linear.{bundle_well_formed, vested_quantity}
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}
use helpers.{mock_output_reference}

validator linear_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        linear.validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> linear.validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
// Fixtures (adapted from the library's linear.test.ak): a single-asset (ada)
// schedule of 100 lovelace over [1000, 2000], recovery at 3000.

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const token_policy = #"33333333333333333333333333333333333333333333333333333333"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

fn datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn input_with(d: VestingDatum, value: assets.Assets, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output: Output {
      address: from_script(own_script),
      value,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn output_with(d: VestingDatum, value: assets.Assets) -> Output {
  Output {
    address: from_script(own_script),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn claim_tx(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

// ------------------------------------------------------- vested_quantity formula

test vested_zero_at_or_before_start() {
  vested_quantity(100, 1000, 2000, 1000) == 0
    && vested_quantity(100, 1000, 2000, 999) == 0
}

test vested_full_at_or_after_end() {
  vested_quantity(100, 1000, 2000, 2000) == 100
    && vested_quantity(100, 1000, 2000, 2001) == 100
}

test vested_midpoint_is_half() {
  // Halfway through [1000, 2000], half of 100 has vested.
  vested_quantity(100, 1000, 2000, 1500) == 50
}

test vested_floors_fraction() {
  // 3 * (1500 - 1000) / (2000 - 1000) = 1.5 -> floored to 1, never over-releases.
  vested_quantity(3, 1000, 2000, 1500) == 1
}

// ------------------------------------------------------- bundle well-formedness

test bundle_empty_ok() {
  bundle_well_formed([])
}

test bundle_sorted_ok() {
  bundle_well_formed(
    [
      VestedAsset { policy: "", name: "", total: 100 },
      VestedAsset { policy: token_policy, name: "A", total: 1 },
      VestedAsset { policy: token_policy, name: "B", total: 0 },
    ],
  )
}

test bundle_rejects_duplicate() {
  !bundle_well_formed(
    [
      VestedAsset { policy: token_policy, name: "TOKEN", total: 100 },
      VestedAsset { policy: token_policy, name: "TOKEN", total: 100 },
    ],
  )
}

test bundle_rejects_unsorted() {
  !bundle_well_formed(
    [
      VestedAsset { policy: token_policy, name: "B", total: 1 },
      VestedAsset { policy: token_policy, name: "A", total: 1 },
    ],
  )
}

test bundle_rejects_negative_total() {
  !bundle_well_formed([VestedAsset { policy: "", name: "", total: -1 }])
}

// ------------------------------------------------------------ happy-path claims

test partial_claim_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(50))],
    [beneficiary_key],
  )
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test full_claim_takes_everything() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(2000, [input], [], [beneficiary_key])
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test claim_at_start_must_keep_all() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(
    1000,
    [input],
    [output_with(datum(), assets.from_lovelace(100))],
    [beneficiary_key],
  )
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test multi_asset_partial_ok() {
  // At 1500 half of each total has vested: keep exactly 50 ada + 5 TOKEN.
  let d = VestingDatum {
    ..datum(),
    vesting: [
      VestedAsset { policy: "", name: "", total: 100 },
      VestedAsset { policy: token_policy, name: "TOKEN", total: 10 },
    ],
  }
  let locked = assets.from_lovelace(100)
    |> assets.merge(assets.from_asset(token_policy, "TOKEN", 10))
  let kept = assets.from_lovelace(50)
    |> assets.merge(assets.from_asset(token_policy, "TOKEN", 5))
  let input = input_with(d, locked, 0)
  let tx = claim_tx(1500, [input], [output_with(d, kept)], [beneficiary_key])
  linear_vesting.spend(
    Some(d),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

// ------------------------------------------------------------- adversarial claims

test rejects_overclaim() fail {
  // 1500 ms in, 50 must stay; the continuation keeps only 40.
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(40))],
    [beneficiary_key],
  )
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test rejects_unauthorized_claim() fail {
  // The locker (not the beneficiary) cannot claim.
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(50))],
    [locker_key],
  )
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test rejects_schedule_tampering() fail {
  // Continuation datum with end_time moved forward: not the spent datum.
  let mutated = VestingDatum { ..datum(), end_time: 1100 }
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(
    1500,
    [input],
    [output_with(mutated, assets.from_lovelace(50))],
    [beneficiary_key],
  )
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test rejects_datum_hash_input() fail {
  // A UTxO locked with a datum hash (not inline) can never be claimed.
  let input = Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: Output {
      address: from_script(own_script),
      value: assets.from_lovelace(100),
      datum: DatumHash(tx_id),
      reference_script: None,
    },
  }
  let tx = claim_tx(2000, [input], [], [beneficiary_key])
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test rejects_missing_datum() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(2000, [input], [], [beneficiary_key])
  linear_vesting.spend(None, Claim, mock_output_reference(0), tx)
}

test rejects_instance_merge() fail {
  // Two identical inputs collapsed into ONE continuation of 100: with k = 2
  // the tx must carry >= 2 continuations, not 1 (spec §5.1).
  let input0 = input_with(datum(), assets.from_lovelace(100), 0)
  let input1 = input_with(datum(), assets.from_lovelace(100), 1)
  let tx = claim_tx(
    1500,
    [input0, input1],
    [output_with(datum(), assets.from_lovelace(100))],
    [beneficiary_key],
  )
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

test rejects_no_continuation_just_before_end() fail {
  // now == end_time - 1: required is 1, still non-zero, so a claim with no
  // continuation must be rejected.
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(1999, [input], [], [beneficiary_key])
  linear_vesting.spend(
    Some(datum()),
    Claim,
    mock_output_reference(0),
    tx,
  )
}

// --------------------------------------------------------------------- cancel

test cancel_after_recovery_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(3001, [input], [], [locker_key])
  linear_vesting.spend(
    Some(datum()),
    Cancel,
    mock_output_reference(0),
    tx,
  )
}

test rejects_cancel_before_recovery() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(2999, [input], [], [locker_key])
  linear_vesting.spend(
    Some(datum()),
    Cancel,
    mock_output_reference(0),
    tx,
  )
}

test rejects_cancel_at_recovery_exact() fail {
  // Boundary: `now` must be STRICTLY after recovery_time; exactly at it fails.
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(3000, [input], [], [locker_key])
  linear_vesting.spend(
    Some(datum()),
    Cancel,
    mock_output_reference(0),
    tx,
  )
}

test rejects_cancel_by_non_locker() fail {
  // The beneficiary cannot cancel; only the locker credential satisfies it.
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = claim_tx(3000, [input], [], [beneficiary_key])
  linear_vesting.spend(
    Some(datum()),
    Cancel,
    mock_output_reference(0),
    tx,
  )
}

test rejects_cancel_with_recovery_not_after_end() fail {
  // A malformed datum with recovery_time <= end_time must not allow recovery.
  let d = VestingDatum { ..datum(), recovery_time: 1500 }
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = claim_tx(1500, [input], [], [locker_key])
  linear_vesting.spend(
    Some(d),
    Cancel,
    mock_output_reference(0),
    tx,
  )
}

test cancel_recovers_malformed_bundle() {
  // A malformed bundle must not strand funds: Cancel ignores the bundle.
  let d = VestingDatum {
    ..datum(),
    vesting: [
      VestedAsset { policy: token_policy, name: "TOKEN", total: 100 },
      VestedAsset { policy: token_policy, name: "TOKEN", total: 100 },
    ],
  }
  let input = input_with(d, assets.from_asset(token_policy, "TOKEN", 200), 0)
  let tx = claim_tx(3001, [input], [], [locker_key])
  linear_vesting.spend(
    Some(d),
    Cancel,
    mock_output_reference(0),
    tx,
  )
}
