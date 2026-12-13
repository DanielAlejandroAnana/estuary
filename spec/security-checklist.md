# Estuary Phase 3 Cardano Security Hardening Checklist

> Status: **Phase 3 Hardening Audit**
> Clause Prefix: `SEC-*`
> Scope: Plutus v3 validators ([`pool.ak`](../on-chain/validators/pool.ak), [`intent_escrow.ak`](../on-chain/validators/intent_escrow.ak), [`protocol_settings.ak`](../on-chain/lib/protocol_settings.ak)), `EstuarySettings`, `apps/api`, and `apps/web` CIP-30 / Lace signing.

---

## 1. On-Chain Plutus v3 Security Audit

| ID | Risk Vector | Mitigation Implemented in Estuary | Verification Evidence |
|---|---|---|---|
| **`SEC-01`** | **Double Satisfaction** (spending 2 script inputs satisfied by 1 output) | `intent_escrow` requires `OutputReceiptDatum { source_ref: own_ref, tag }` on recipient, treasury, and refund outputs (`A-R1`); `pool_spend` binds unique `pool_nft` at `outputs[out_ix]` (`P-R1`). | [`intent_escrow.ak`](../on-chain/validators/intent_escrow.ak) (`has_receipt_datum`), [`pool.ak`](../on-chain/validators/pool.ak) |
| **`SEC-02`** | **Fake Settings / Oracle Reference Input Spoofing** | `(settings_policy, settings_token_name)` are compile-time script parameters on `pool_spend`, `pool_nft`, `intent_escrow`, and `intent_nft` (`S-R3`); conditional price triggers pin `oracle_nft` inside `IntentDatum` (`A-R2`). | [`protocol_settings.ak`](../on-chain/lib/protocol_settings.ak), `execute_fails_on_stale_oracle` |
| **`SEC-03`** | **Stale Oracle / Time-Bound Manipulation** | `PriceBelow` / `PriceAbove` enforce `tx_ub <= oracle.valid_until_ms` (`A-R2`); `Execute` enforces `tx_ub <= expires_at_ms` while `RefundExpired` enforces `tx_lb > expires_at_ms` (`A-I4`). | [`intent_escrow.ak`](../on-chain/validators/intent_escrow.ak) |
| **`SEC-04`** | **Datum Hijacking & Parameter Tampering** | `pool_spend` asserts `pool_nft`, `lp_policy`, `asset_a`, `asset_b`, `reserved_ada`, and `fee_bps` remain unchanged across every spend (`P-R2`). | [`pool.ak`](../on-chain/validators/pool.ak) (`common_ok`) |
| **`SEC-05`** | **First-Depositor LP Share Inflation Attack** | `pool_nft` enforces `total_lp_shares == isqrt(r_a * r_b)` and permanently locks `minimum_liquidity = 1_000`; `Withdraw` forbids dropping below `1_000` (`P-R3`, `P-I4`). | [`pool.ak`](../on-chain/validators/pool.ak) (`withdraw_fails_below_minimum_liquidity`) |
| **`SEC-06`** | **Rounding & Division-Precision Exploitation** | `Swap` verifies un-divided `(r_in * 10_000 + effective_in) * r_out_after >= r_in * r_out * 10_000`; `Deposit` floors minted LP; `Withdraw` floors redeemed reserves (`P-R4`). | [`pool.ak`](../on-chain/validators/pool.ak) (`property_swap_k_monotonicity`) |
| **`SEC-07`** | **Token Smuggling / Value Pollution** | `has_only_pool_assets` rejects foreign tokens on every pool creation and continuation output (`P-R5`). | [`types.ak`](../on-chain/lib/types.ak) |
| **`SEC-08`** | **Admin Pause Lock-In** | `Withdraw` (Pools), `Cancel` (owner-authorized), and `RefundExpired` (permissionless post-expiry) remain permanently open when `pause_protocol == True` (`S-I3`). | `withdraw_allowed_even_when_paused`, `cancel_allowed_even_when_paused`, `estuary.integration.test.ts` |

---

## 2. Off-Chain, API & Lace CIP-30 Security Checklist

| ID | Risk Vector | Mitigation Implemented in Estuary | Verification Evidence |
|---|---|---|---|
| **`SEC-09`** | **Custodial Key Exposure** | `apps/web` and `apps/api` build unsigned tx CBOR (`createIntentForPayer`, `cancelIntentForPayer`); private keys stay inside **Lace** (`signTx` returns witness set merged via `addWitnesses`). | [`intents.ts`](../off-chain/src/intents.ts), [`cardano-tx.service.ts`](../apps/api/src/core/cardano-tx.service.ts) |
| **`SEC-10`** | **Mainnet / Wrong-Network Signing** | `WalletsController` and `apps/web` check `networkId !== expectedNetworkId` (`0` for Preprod) and render a blocking warning banner if Lace is on Mainnet. | [`wallets.controller.ts`](../apps/api/src/modules/wallets/wallets.controller.ts), [`api.spec.ts`](../apps/api/src/api.spec.ts) |
| **`SEC-11`** | **Secret Leakage (`DEMETER_API_KEY` / `MNEMONIC`)** | Secrets stay in gitignored `off-chain/.env.local`; `ChainProviderService`, `GET /api/v1/network/status`, and `preprod-check` never expose raw keys or mnemonics. | [`.gitignore`](../.gitignore), [`chain-provider.service.ts`](../apps/api/src/core/chain-provider.service.ts) |
| **`SEC-12`** | **Duplicate Tx Builds / Replay Race** | `IdempotencyInterceptor` enforces `(idempotency_key, route, wallet_address)` + canonical SHA-256 hash (`409` in-flight, `422` mismatch, `Idempotency-Replayed: true`). | [`idempotency.interceptor.ts`](../apps/api/src/core/idempotency.interceptor.ts), [`api.spec.ts`](../apps/api/src/api.spec.ts) |
| **`SEC-13`** | **Runaway Solver / Bot Drain (`#8`)** | Enforces `MAX_TX_CAPITAL_LOVELACE` (`500` ADA cap), `minArbProfitLovelace`, `pauseProtocol` halt, operator kill switch, and 5-failure circuit breaker (`E-I5`, `E-R4`, `E-R6`). | [`execution-engine.service.ts`](../apps/api/src/modules/engine/execution-engine.service.ts), [`api.spec.ts`](../apps/api/src/api.spec.ts) |
| **`SEC-14`** | **Min-UTxO ADA Underfunding** | `launchSettings` uses `minUtxoLovelace = 2_500_000n` (verified on Yaci DevKit `proposePaused`); `IntentEscrow` locks `2_000_000n + maxSolverFeeLovelace`. | [`settings.ts`](../off-chain/src/settings.ts), `estuary.integration.test.ts` |

---

## 3. Pre-Production Checklist (`Preprod` → Future `Mainnet`)

- [x] `just -f on-chain/Justfile build && test` passes (`16/16` Aiken checks, `0` warnings).
- [x] `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` passes live on Yaci DevKit (`10/10` tests).
- [x] `EstuarySettings` deployed on Preprod (`off-chain/settings.json`: `f20485a608818b6a9aa2ecde92711fb5b3e490e993939ffbfaa3d962402a093f#0`) and `preprod-check` verified (`HTTP 200`, `9997 ADA`).
- [ ] Execute live Preprod **Lace** `CreateIntent` (`tADA`) → verify on `preprod.cardanoscan.io` → execute pause-exempt `CancelIntent` in `apps/web`.
- [ ] Before any Mainnet deployment: configure hardware/multisig `Credential` for `EstuarySettings` (`propose_auth` / `apply_auth`), enable external DEX adapters + real Charli3/Orcfax oracles, and commission an independent third-party Plutus audit.
