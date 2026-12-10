# Vesting Vault

Linear vesting on Cardano: lock ADA (or native tokens) for one beneficiary,
released continuously from `start_time` to `end_time`. The beneficiary claims
the vested portion at any time; the locker recovers the unclaimed remainder
after `recovery_time`. Built for the **Cardano DevX Hackathon** (10–13 Dec
2026, $20,000 pool) with [cardano-init](https://github.com/input-output-hk/cardano-init)
and the [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
linear vesting contract (forked with attribution, see `on-chain/`).

**Team:** solo — Maulidian Arif Rofiat ([Maulidian14](https://github.com/Maulidian14)).

**Business model (pitch):** flat **2 ADA per schedule**, charged as the
protocol fee. The validator itself is fee-free; the fee is collected by the
frontend/CLI at lock time in the production flow.

## Architecture

```
vesting-vault/
├── Justfile                    # Task orchestration (build/test/frontend)
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken — linear vesting validator (ContractsLibrary)
├── off-chain/                  # MeshJS (TypeScript) — Lock/Claim/Cancel + CLI
├── frontend/                   # Next.js + MeshJS — create / dashboard / claim / cancel
├── devnet/                     # Yaci DevKit (TypeScript)
├── blueprint/                  # CIP-57 Plutus blueprint (drop or build plutus.json here)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Quick Start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests in order
just frontend # Dev server on http://localhost:3000 (Koios Preprod)
just clean    # Remove build artifacts
```

## Network & provider

The active network is `CARDANO_NETWORK` in [`.env`](.env) — currently
**preprod**. With no local devnet (`INDEXER_URL` blank) the off-chain code
and the frontend read the chain through **Koios Preprod**
(`https://preprod.koios.rest/api/v1`) with **no API key and no registration**.
Blockfrost/Demeter are not used.

> Mesh note: `new KoiosProvider(url)` always sends
> `Authorization: Bearer undefined`, which Koios rejects with 403. This
> project uses the network-name form, `new KoiosProvider("preprod")`, which
> sends no `Authorization` header (verified live 10 Dec 2026).

## On-chain: Aiken

The `on-chain/` directory contains the linear vesting validator (a thin
wrapper over `contracts_library/vesting/linear` plus its own tests).

```bash
just build-on-chain   # aiken build → blueprint/plutus.json
just test-on-chain    # aiken check (26 checks)
```

## Off-chain: MeshJS

Lock / claim / cancel builders plus a CLI. The deployer wallet's mnemonic
lives in `off-chain/.env.local` (gitignored, never committed).

```bash
just build-off-chain
just test-off-chain
npx tsx src/cli.ts status
npx tsx src/cli.ts lock <beneficiaryKeyHash> <lockerKeyHash> <startMs> <endMs> <recoveryMs> <lovelace>
npx tsx src/cli.ts claim <lockTxHash>
npx tsx src/cli.ts cancel <lockTxHash>
```

## Frontend: Next.js

`frontend/` — create a schedule, watch vesting progress live, claim or
cancel from the user's own CIP-30 wallet (Eternl, Lace, …). No mnemonic is
ever stored in the frontend.

```bash
just frontend   # http://localhost:3000, against Koios Preprod
```

## Deployment (Preprod)

Validator: `linear_vesting.linear_vesting.spend` (Plutus V3).

| Item | Value |
| --- | --- |
| Script address | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| Deployer wallet | `addr_test1qq9p837jpzwyhff2vu6fvkmumxg0xmgk4w920e2qm3ceqar3tww7sgmkn66m2f2q0mlhcfxvqsj43elwwlt3qml7kkhqmv2mnj` |
| Lock A (claim test) | tx `7b76c19d949038e319ff0c4d9ddd5c4cb184cfd9e3ffaebab5817ab56ef66545`, block 5513123, 5 ADA, schedule 2026-12-10 22:33:51 → 22:39:51 WIB, recovery after 22:45:51 WIB |
| Lock B (cancel test) | tx `fd05a53c60d3350fd26c7002be59d72849107e0d5460bf69c3d4e06b5af7570e`, block 5513125, 5 ADA, same schedule as Lock A |
| Claim (Lock A) | tx `9f0837b7d75e157700d282ee6288c5026ee1fdc9c9050ae0bc13e044d56c591a`, block 5513171, fee 264,498 lovelace — full 5 ADA vested claimed; lock UTxO spent, deployer balance 9,994,390,684 lovelace after |
| Cancel (Lock B) | tx `8f3551f6d27b986262511af4417daa547c42b79291081acbb7a20e347fd74ddc`, block 5513172, fee 262,239 lovelace — full 5 ADA remainder recovered; no our locks left at the script address; deployer balance 9,999,128,445 lovelace (10,000 − 871,555 fees) |
| Frontend (hosted) | https://vesting-vault-maulidianarif33509-4673.vercel.app/ — Next.js + MeshJS dashboard / create / claim-cancel on Preprod (Vercel project `vesting-vault`, production deployment `dpl_5o3Wi46qR6ufyWVkF444BabfhTnJ`, public, no login wall) |

**Policy IDs:** the demo locks pure ADA, which has no minting policy — so
there is no policy ID to list. (A token lock would list its policy ID here.)

## Devnet: Yaci DevKit

The `devnet/` directory runs a local throwaway chain via Yaci DevKit.
`just test-integration` spins it up, runs an integration smoke test, and
tears it down; `just -f devnet/Justfile dev` starts a persistent devnet that
off-chain components connect to automatically (via `.env`).

```bash
just test-integration
```
