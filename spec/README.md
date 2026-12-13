# Estuary Protocol & Architecture Specifications

This directory holds the **human-readable specifications** for **Estuary** (`https://github.com/DanielAlejandroAnana/estuary`): what the system and each on-chain protocol do, why they are safe, and how the off-chain modular monolith interacts with Cardano. Nothing here is executed; it is the source of truth against which validators, backend modules, tests, and future formal proofs are reviewed.

## Conventions

- **One document per protocol or architectural domain**, listed in the catalog below.
- Every protocol document follows the [`contracts-library`](../../contracts-library/docs/ARCHITECTURE.md) structure:
  - **Actors** & **Assets**
  - **Validators** (parameters, datum, redeemer, and ledger rules)
  - **Transactions** (inputs, reference inputs, mints, outputs, validity range)
  - **Traceable Clause IDs** (`<PREFIX>-I*` Invariants, `<PREFIX>-C*` Completeness, `<PREFIX>-R*` Robustness / Threat Model) so Aiken unit/fuzz tests, E2E specs, and future Lean 4 / Lean-Blaster formal proofs map 1:1 to specification clauses.
  - **Out of Scope** & **Composability Rules** (`ARCHITECTURE.md` §1.1: assert only properties of own UTxOs, authorization, and validity range—never global transaction shape).
- **Spec-code sync**: any change to a validator, datum, redeemer, or API contract updates its spec in the same change.

## Documents

| Document | Scope | Clause Prefix |
|---|---|---|
| [`architecture.md`](architecture.md) | Vertically integrated **2 + 3 + 8** DeFi stack, modular monolith (NestJS + CQRS + DI + Idempotency), PostgreSQL + Drizzle read/rollback model, React + CIP-30 UI, validation pyramid, and sequenced Phase 1 (`#8` + `#2`) → Phase 2 (`#3` + Staking) → Demeter Preprod roadmap | `ARCH-*` |
| [`protocol-settings.md`](protocol-settings.md) | Global `EstuarySettings` (swap, composer `#2`, and LP-lending `#3` fee caps) & emergency pause via `contracts-library` (`settings_typed`) | `S-*` |
| [`smart-actions.md`](smart-actions.md) | **Phase 1 (Strategy #2)**: Non-custodial single-signature `IntentEscrow` composer for collateral swaps, auto stop-loss/repay, refinancing, and multi-DEX swap intents | `A-*` |
| [`execution-engine.md`](execution-engine.md) | **Phase 1 (Strategy #8)**: Off-chain Multi-DEX Router, Intent Solver, Loan Health Monitor, Liquidation & Cross-DEX Arbitrage Engine | `E-*` |
| [`pools-swaps.md`](pools-swaps.md) | Constant-product AMM liquidity pools & swaps (Phase 1 base liquidity + local Devnet routing/arb target) + Phase 4 P2P distributed limit-order swap extension | `P-*` |
| [`p2p-loans.md`](p2p-loans.md) | Fixed-term P2P loans + **Phase 2 (Strategy #3)** LP-Token Collateral Lending with `#8` automated DEX unwrap liquidation & Option B2 direct farm rewards | `L-*` |
| [`staking.md`](staking.md) | Dual-layer staking + **Phase 2 Integrated B2 Farm**: Native ADA liquid delegation, `ESTUARY` incentive token farm (`RewardTreasury` serving both standalone stakers & active `#3` LP borrowers), and optional `linear_vesting` lockups | `K-*` |
| [`qa-test-flows.md`](qa-test-flows.md) | Glossary-grounded QA test case flows, Mermaid QA flowcharts, traceable `QA-*` test suites, and automation command matrix | `QA-*` |
| [`security-checklist.md`](security-checklist.md) | Phase 3 Cardano security hardening audit (on-chain Plutus v3, API/Engine caps, Lace CIP-30 safety, and pre-production checklist) | `SEC-*` |
| [`giftcard.md`](giftcard.md) | Original `cardano-init` worked example (retained as reference until replaced in Phase 1) | — |
