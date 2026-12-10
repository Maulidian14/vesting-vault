# Linear Vesting — Vesting Vault protocol

> Condensed from the ContractsLibrary specification
> (`input-output-hk/contracts-library`, `docs/vesting/spec.md`, status Draft,
> contract `vesting/linear`). Where this document and the library spec disagree,
> the library spec governs; flag it rather than silently picking one.
>
> Implementation: `on-chain/validators/linear_vesting.ak` (thin wrapper over
> `contracts_library/vesting/linear`, package
> `input-output-hk/contracts-library-aiken` v0.2.0) and
> `off-chain/src/contract.ts` (MeshJS builders Lock/Claim/Cancel).

## Overview

A **linear vesting** instance locks a bundle of assets on behalf of a single
**beneficiary** and releases it continuously between `start_time` and
`end_time`. The beneficiary may withdraw whatever portion has vested so far;
the rest stays locked under the same terms. Before `start_time` nothing is
claimable; at or after `end_time` everything is. The schedule is fixed at lock
time and never changes. After `recovery_time` (always strictly after
`end_time`), the **locker** may recover whatever the beneficiary left
unclaimed.

Schedule: **pure linear, no cliff**. The 2 ADA fee per schedule is a business
rule for the pitch, not an on-chain rule — it is collected off-chain, never
enforced by the validator.

## Actors

| Actor       | Role                                                                 |
|-------------|----------------------------------------------------------------------|
| Locker      | Creates the vesting UTxO. After `recovery_time` recovers the remainder (`Cancel`). Cannot touch vested funds, cannot recover before `recovery_time`. |
| Beneficiary | The only party who can withdraw on the schedule (`Claim`). Identified by a `Credential` (key, multisig, DAO, or script). |

## Datum (on-chain state)

A vesting UTxO carries an **inline** datum (CIP-32; datum hashes are rejected):

| Field          | Type                              | Meaning |
|----------------|-----------------------------------|---------|
| `beneficiary`  | `Credential`                      | Who may `Claim` starting at `start_time`. |
| `locker`       | `Credential`                      | Who may `Cancel` after `recovery_time`. |
| `vesting`      | list of `(policy_id, asset_name, total_quantity)` | The original locked bundle. Strictly ascending by `(policy_id, asset_name)` (ada `("", "")` first), every `total_quantity >= 0`. |
| `start_time`   | POSIX time, **milliseconds**      | When vesting begins. |
| `end_time`     | POSIX time, **milliseconds**      | When vesting completes. |
| `recovery_time`| POSIX time, **milliseconds**      | When the locker may recover the remainder. Must be `> end_time`. |

The datum is **immutable**: written once at lock time, every continuing output
reproduces it byte-for-byte.

## Redeemer

| Redeemer | Action |
|----------|--------|
| `Claim`  | Beneficiary withdraws up to the currently-vested amount. Constructor 0. |
| `Cancel` | Locker recovers the remainder once `recovery_time` has passed. Constructor 1. |

Neither redeemer carries fields.

## The vesting function

For a single asset with original total `T`, given `[start, end]` and `now`
(the **lower bound** of the transaction validity range):

```
vested(T, start, end, now) =
    0                                  if now <= start
    T                                  if now >= end
    floor( T * (now - start) / (end - start) )   otherwise
```

The amount that must remain locked is `T - vested(...)`. A well-formed
schedule satisfies `start_time < end_time < recovery_time`.

## Validators

### `linear_vesting` (spending validator, Plutus V3)

No parameters. One validator, two redeemers.

**`Claim` accepts when all of:**
- C0 — datum sane: `start_time < end_time`; `vesting` strictly ascending with
  every total `>= 0`.
- C1 — `beneficiary` credential satisfied (key signature in
  `extra_signatories`, or script invoked via a withdrawal, withdraw-0).
- C2 — the spent input carries an **inline** datum; continuations reproduce it.
- C3/C4 — for each spent datum, at least `k` continuations at the spent
  input's full address (payment **and** stake credential) carrying that datum,
  **each** holding `>= total - vested(now)` of every listed asset, where `k`
  is the number of contract inputs sharing that address and datum
  (count-preserving: no double satisfaction, no instance merging).
- C9 — every continuation holds only ada and listed assets, no reference script.
- C5 — the validity range has a **finite** lower bound.
- At or after `end_time` the required remainder is zero: full claim, no
  continuation needed.

**`Cancel` accepts when all of:**
- C6 — `locker` credential satisfied (as C1).
- C7 — `now > recovery_time` (**strictly**; the validity range is entirely
  after `recovery_time`) and `start_time < end_time < recovery_time`.
- No continuing output required.

## Transactions

### Lock

| | |
|---|---|
| Inputs  | Any wallet UTxOs funding the bundle + fees. |
| Outputs | One contract output at the `linear_vesting` script address whose value covers the bundle and satisfies min-UTxO, with the **inline** `VestingDatum`. |
| Redeemer | n/a (no script executes on creation). |
| Builder must uphold | `start_time < end_time < recovery_time`; `vesting` strictly ascending, totals `>= 0`; output value covers every listed total; datum inline. Value above the totals or unlisted assets is rejected by default (not schedule-protected). |

> The on-chain code does **not** validate the lock. Correctness of locking is
> the off-chain builder's responsibility (`off-chain/src/contract.ts`,
> `assertLockValue`).

### Claim (partial, `now < end_time`)

| | |
|---|---|
| Inputs  | One or more contract inputs + beneficiary's fee UTxOs. |
| Outputs | Per spent instance, a continuing contract output at the **same full address**, same datum, holding at least `total - vested(now)` per asset; claimed remainder to the beneficiary. |
| Redeemer | `Claim`. |
| Validity range | Lower bound finite, set to the desired "now" (`>= start_time` for a non-zero claim). |

### Claim (full, `now >= end_time`)

No continuing output required; the entire bundle may be taken.

### Cancel

| | |
|---|---|
| Inputs  | One or more contract inputs + locker's fee UTxOs. |
| Outputs | No continuing output; the remainder flows to the locker. |
| Redeemer | `Cancel`. |
| Validity range | Lower bound finite and **strictly** after `recovery_time` (set to `recovery_time + 1` ms or later). |

## Invariants

1. **Claim authorization.** Only the `beneficiary` credential can `Claim`.
2. **No over-release.** After a `Claim`, each instance's remainder stays locked
   per the count-preserving rule, so cumulative removals never exceed
   `vested(...)`, even across transactions.
3. **Schedule integrity.** A continuation reproduces the datum exactly at the
   spent input's full address; neither the schedule nor the delegation can be
   edited mid-flight.
4. **Clean continuation.** Continuations hold only ada and listed assets, no
   reference script.
5. **Full vesting ⇒ free.** At `now >= end_time` the bundle may be fully
   withdrawn with no continuing output.
6. **Cancel authorization & timing.** Only the `locker`, only after
   `recovery_time` (strict), with a valid schedule ordering.
7. **Composability.** The validator asserts only about its own inputs,
   continuations, the validity range, and authorization — never about total
   input/output counts.
8. **Well-formed instance.** A correctly locked instance has an inline datum
   with `start_time < end_time < recovery_time`, a strictly ascending bundle
   with non-negative totals, and value covering each total (off-chain duty).

## Out of scope

- Cliff schedules (a future, additive change in the library spec).
- Clawback of unvested funds or cancel before `recovery_time` (does not exist).
- Enforcement of the 2 ADA schedule fee on-chain (business rule, off-chain).
- Validating the lock on-chain (see Lock note above).

## Implementation

- Validators: `on-chain/validators/linear_vesting.ak` (Aiken, Plutus V3).
- Transactions: `off-chain/src/contract.ts` (MeshJS builders + `VestingContract`).
- Compiled validator: `blueprint/plutus.json` (CIP-57 blueprint), title
  `linear_vesting.spend`.
- Tests: Aiken tests in the validator file (formula, Claim/Cancel paths,
  must-reject cases); off-chain unit tests in
  `off-chain/src/contract.test.ts`; devnet round-trip in
  `off-chain/src/contract.integration.test.ts` (skipped without a devnet).
