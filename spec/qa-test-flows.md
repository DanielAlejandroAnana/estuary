# Estuary QA Test Case Flow Specification

> Status: **Phase 1, Phase 2 & Phase 3 Active**
> Clause Prefix: `QA-*`
> Traceable Specs: [`architecture.md`](architecture.md) · [`protocol-settings.md`](protocol-settings.md) · [`pools-swaps.md`](pools-swaps.md) · [`smart-actions.md`](smart-actions.md) · [`execution-engine.md`](execution-engine.md) · [`p2p-loans.md`](p2p-loans.md) · [`staking.md`](staking.md) · [`security-checklist.md`](security-checklist.md)

This document defines the end-to-end **Quality Assurance (QA) test flows** for **Estuary**'s vertically integrated **2 + 3 + 8** Cardano DeFi stack, grounded in the domain glossary and mapped directly to Estuary's on-chain Plutus v3 validators, off-chain MeshJS builders, NestJS backend services, and accessible React CIP-30 UI.

---

## 1. Domain Glossary & Estuary Component Mapping

Every QA test case below exercises one or more of the following glossary terms across Estuary's layers.

### 1.1 Cardano, eUTxO & Wallet Security

| Glossary Term | Definition | Estuary Artifact / Endpoint |
|---|---|---|
| **eUTxO (Extended UTxO)** | Cardano's deterministic accounting model where state and funds live in discrete UTxOs carrying inline datums and validator scripts. | [`pool.ak`](../on-chain/validators/pool.ak), [`loan.ak`](../on-chain/validators/loan.ak), [`staking.ak`](../on-chain/validators/staking.ak) |
| **UTxO (Unspent Transaction Output)** | A single unspent box of ADA and/or native tokens at a wallet or script address; spent at most once per transaction. | [`off-chain/src/pools.ts`](../off-chain/src/pools.ts), [`off-chain/src/intents.ts`](../off-chain/src/intents.ts), [`off-chain/src/loans.ts`](../off-chain/src/loans.ts) |
| **Datum (Inline Datum, CIP-32)** | Structured Plutus data attached directly to a UTxO (`PoolDatum`, `IntentDatum`, `OracleDatum`, `LoanDatum`, `StakePositionDatum`, `RewardTreasuryDatum`, `OutputReceiptDatum`). | [`on-chain/lib/types.ak`](../on-chain/lib/types.ak), [`on-chain/lib/loan_types.ak`](../on-chain/lib/loan_types.ak) |
| **Reference Input (CIP-31)** | A read-only UTxO input (`EstuarySettings`, price `Oracle`, `PoolDatum`, `RewardTreasuryDatum`) read concurrently without spending or contending on it. | [`on-chain/lib/protocol_settings.ak`](../on-chain/lib/protocol_settings.ak) |
| **Native Token / Native Asset** | Ledger-native fungible tokens (USDM, DJED, `ESTUARY_LP`, `ESTUARY`) or one-shot thread NFTs (`pool_nft`, `intent_nft`, `loan_thread`, `stake_nft`). | [`pool.ak`](../on-chain/validators/pool.ak), [`intent_escrow.ak`](../on-chain/validators/intent_escrow.ak), [`staking.ak`](../on-chain/validators/staking.ak) |
| **Oracle** | Off-chain -> on-chain price feed (`OracleDatum { price_num, price_denom, valid_until_ms }`) with freshness TTL checked on-chain. | [`execution-engine.service.ts`](../apps/api/src/modules/engine/execution-engine.service.ts) (`OraclePriceSnapshot`), mock CIP-31 oracle UTxO on Devnet |
| **Provider** | On-chain -> off-chain infrastructure API (`YaciProvider` on local devnet; Demeter Blockfrost-compatible API on Preprod) + readiness diagnostics. | [`off-chain/src/node.ts`](../off-chain/src/node.ts), [`chain-provider.service.ts`](../apps/api/src/core/chain-provider.service.ts) (`GET /api/v1/network/status`) |
| **Ogmios & Kupo** | Local/Demeter Cardano node streaming, `evalTx` script evaluation, and fast UTxO indexing ports used by `#8`. | [`execution-engine.md`](execution-engine.md) §3 |
| **Batcher / Scooper** | Off-chain agent aggregating user order UTxOs into a single pool update on external Cardano AMMs. | External `DexAdapterPort` snapshots (`dex_pool_snapshots`) |
| **Batcher Fee** | Flat ~1–2 ADA fee charged per external DEX order; deducted when ranking routes and filtering arbitrage. | [`packages/shared/src/index.ts`](../packages/shared/src/index.ts) (`batcherFeeLovelace`) |
| **Keeper / Solver** | Automated off-chain bot watching `IntentEscrow` UTxOs and active `#3` LP-collateral loans, executing triggered intents, arbitrage, and liquidations. | [`execution-engine.service.ts`](../apps/api/src/modules/engine/execution-engine.service.ts) (`runTick`) |
| **Intent UTxO** | Non-custodial UTxO locking user funds + constraints (`min_output_amount`, `trigger`, `expires_at_ms`) for 1-signature execution. | [`intent_escrow.ak`](../on-chain/validators/intent_escrow.ak) (`IntentDatum`) |
| **CIP-30 / CIP-8 Wallet Association** | Browser wallet connection (e.g., Lace), CBOR address/balance decoding, Preprod vs Mainnet mismatch guard, and off-chain CIP-8 ownership proof. | [`apps/web/src/cip30.ts`](../apps/web/src/cip30.ts), `POST /api/v1/wallets/challenge`, `POST /api/v1/wallets/associate` |
| **Aiken** | Rust-inspired smart contract language compiling Estuary's 11 Plutus v3 validators into `blueprint/plutus.json`. | [`on-chain/aiken.toml`](../on-chain/aiken.toml) |

### 1.2 DEXs, Liquidity & Integrated Farming

| Glossary Term | Definition | Estuary Artifact / Endpoint |
|---|---|---|
| **DEX (Decentralized Exchange)** | Non-custodial token trading venue (Estuary AMM, Minswap, WingRiders, SundaeSwap, Splash). | `dex_pool_snapshots` (`GET /api/v1/pools`) |
| **AMM (Automated Market Maker)** | Constant-product ($x \cdot y \ge k$) formula pricing swaps deterministically from pooled reserves. | [`pool.ak`](../on-chain/validators/pool.ak) (`check_swap_k`), [`packages/shared/src/index.ts`](../packages/shared/src/index.ts) (`quoteConstantProductSwap`) |
| **Liquidity Pool** | Script UTxO holding canonical reserves (`asset_a < asset_b`) + unique `pool_nft` + `reserved_ada`. | [`pools-swaps.md`](pools-swaps.md) |
| **LP & LP Token** | Liquidity provider and proportional pool-share token (`ESTUARY_LP`, `lp_mint`), floored above `MINIMUM_LIQUIDITY = 1_000`. | [`pool.ak`](../on-chain/validators/pool.ak) (`lp_mint`) |
| **Stableswap / Deep Pool** | Low-slippage pool (`ADA/USDM`, `ADA/DJED`) backing Strategy `#3` LP-collateral lending and `ESTUARY` farms. | [`p2p-loans.md`](p2p-loans.md) §6 (`L-R7`) |
| **DEX Aggregator** | Multi-DEX router splitting/routing trades across pools for maximum net output after fees. | [`packages/shared/src/index.ts`](../packages/shared/src/index.ts) (`findBestMultiDexRoute`), `GET /api/v1/engine/route` |
| **Slippage** | Difference between expected quote and `min_output_amount` floor enforced on-chain (`slippageBps`). | `GET /api/v1/intents/quote` |
| **Impermanent Loss (IL)** | Value divergence experienced by an LP when pooled token prices move relative to holding. | [`p2p-loans.md`](p2p-loans.md) §6 |
| **Swap Fee** | Fee (`fee_bps`, e.g., `30` bps = `0.30%`) retained in pool reserves on each AMM swap. | `EstuaryParams.default_swap_fee_bps` |
| **Unwind** | Reversing a multi-step position (redeem LP tokens -> swap non-debt leg -> repay loan). | [`execution-engine.md`](execution-engine.md) §4.3 |
| **TVL (Total Value Locked)** | Total value held inside protocol smart contracts (`pool_spend`, `intent_escrow`, `loan_escrow`, `staking_position`, `reward_treasury`). | `GET /api/v1/pools`, `GET /api/v1/intents`, `GET /api/v1/loans`, `GET /api/v1/staking/vaults` |
| **Liquid Staking (Ouroboros)** | Layer 1 native non-custodial ADA stake-key delegation with zero smart-contract lockup or slashing. | [`staking.md`](staking.md) Layer 1, `GET /api/v1/staking/pools` |
| **ESTUARY Incentive Token** | Fixed-cap one-shot native protocol reward token emitted by `reward_treasury` vaults per millisecond of staked LP or borrowed LP collateral. | [`staking.ak`](../on-chain/validators/staking.ak) (`estuary_token`, `reward_treasury`) |
| **Integrated Farming (Option B2)** | Direct reward accrual on active `#3` LP-collateral `loan_escrow` UTxOs — borrowers earn `ESTUARY` without withdrawing or re-wrapping LP tokens. | [`loan.ak`](../on-chain/validators/loan.ak) (`ClaimFarmRewards`), `POST /api/v1/loans/:loanId/claim-farm-rewards` |
| **Linear Vesting** | Optional per-vault claim payout mode routing rewards into `contracts-library` `linear_vesting` (`VestingDatum`), vs. `0ms` immediate payout. | [`staking.ak`](../on-chain/validators/staking.ak) (`PayClaim`), `encodeVestingDatum` |
| **Emergency Unstake** | Pause-exempt (`S-I3`) and treasury-independent (`K-I4`) standalone farm exit burning `-1` `stake_nft` and returning 100% of staked LP. | [`staking.ak`](../on-chain/validators/staking.ak) (`EmergencyUnstake`), `POST /api/v1/staking/:positionId/emergency-unstake` |

### 1.3 Lending, Borrowing & Risk

| Glossary Term | Definition | Estuary Artifact / Endpoint |
|---|---|---|
| **Collateral** | Asset locked in `loan_escrow` to secure repayment (`FixedTermP2P` or `#3` `LpCollateral`). | [`loan.ak`](../on-chain/validators/loan.ak), [`loans.controller.ts`](../apps/api/src/modules/loans/loans.controller.ts) |
| **LTV (Loan-to-Value Ratio)** | `Debt / Collateral` ratio determining borrowing capacity and liquidation proximity. | [`p2p-loans.md`](p2p-loans.md) §6 (`L-R7`) |
| **Health Factor** | Safety ratio (`>= 1.00x` healthy; `< 1.00x` / `< 10_000 bps` eligible for underwater liquidation). | [`packages/shared/src/index.ts`](../packages/shared/src/index.ts) (`calcLoanHealthFactorBps`), `GET /api/v1/engine/liquidations` |
| **Liquidation & Liquidation Threshold** | Seizure and settlement of collateral past `deadline_ms` (`Liquidate`) or below `Health Factor < 1.00x` (`LiquidateUnderwater`). | [`loan.ak`](../on-chain/validators/loan.ak) (`Liquidate`, `LiquidateUnderwater`) |
| **Underwater Loan / Bad Debt** | Loan whose collateral value falls below threshold; prevented via `#8` continuous health monitoring + `LiquidateUnderwater`. | [`execution-engine.service.ts`](../apps/api/src/modules/engine/execution-engine.service.ts) (`evaluateLpLoanHealth`) |
| **Liquidator** | Keeper/solver (`#8`) or lender settling defaulted/underwater loans and logging `LIQUIDATION` PnL. | [`execution-engine.service.ts`](../apps/api/src/modules/engine/execution-engine.service.ts) (`runTick`) |
| **Liquidation Bonus / Penalty** | Discount (`500` bps = `5%` default) awarded to liquidators from seized collateral to ensure rapid settlement. | [`p2p-loans.md`](p2p-loans.md) §6 |
| **Collateral Swap** | `#2` Smart Action swapping volatile collateral (`ADA`) into stable collateral (`USDM`) in one signature. | [`smart-actions.md`](smart-actions.md) (`ActionKind.CollateralSwap`) |
| **Refinancing** | `#2` Smart Action moving debt from variable-rate pools into fixed-rate P2P terms. | [`smart-actions.md`](smart-actions.md) (`ActionKind.Refinance`) |
| **Stop-Loss / Auto-Protect** | `#2` Conditional `PriceBelow` intent repaying/exiting before liquidation threshold is reached. | [`intent_escrow.ak`](../on-chain/validators/intent_escrow.ak) (`StopLossRepay`) |

### 1.4 Profit Strategies & Business Metrics

| Glossary Term | Definition | Estuary Artifact / Endpoint |
|---|---|---|
| **Cross-DEX Arbitrage** | `#8` strategy buying underpriced asset on DEX A and selling on DEX B when net profit exceeds tx + batcher fees. | [`packages/shared/src/index.ts`](../packages/shared/src/index.ts) (`detectCrossDexArbitrage`), `GET /api/v1/engine/opportunities` |
| **Origination Fee** | One-time fee (`loan_origination_fee_bps`, `0..200` bps; default `50` bps = `0.50%`) paid to `EstuarySettings.treasury` when `#3` `LpCollateral` loan is funded. | [`loan.ak`](../on-chain/validators/loan.ak) (`Fund`), [`protocol-settings.md`](protocol-settings.md) |
| **Protocol Treasury** | Cold credential (`EstuarySettings.treasury`) receiving `#2` composer fees (`0.20%`), `#3` origination fees (`0.50%`), and swept `#8` profits. | [`protocol_settings.ak`](../on-chain/lib/protocol_settings.ak), [`intent_escrow.ak`](../on-chain/validators/intent_escrow.ak), [`loan.ak`](../on-chain/validators/loan.ak) |
| **Hot Wallet vs. Cold Wallet** | Bounded automated solver signer (`MAX_TX_CAPITAL_LOVELACE`) vs. offline cold `EstuarySettings.treasury`. | [`execution-engine.md`](execution-engine.md) §4.4 (`E-I5`) |
| **PnL (Profit and Loss)** | Realized net profit (`gross_revenue_lovelace - tx_and_batcher_fees_lovelace`) tracked per confirmed `SMART_ACTION`, `ARB`, and `LIQUIDATION` job. | `solver_pnl_ledger` (`GET /api/v1/engine/pnl`) |

---

## 2. QA Environments, Ports & Preconditions

### 2.1 Non-Conflicting Local Stack Ports

| Component | Default Port(s) | Start Command (from `defi-app/`) | Notes |
|---|---|---|---|
| **Yaci DevKit Node & Store** | `:8080` (Store API), `:10000` (Admin/Faucet), `:3001` (cardano-node), `:1337` (Ogmios) | `just -f devnet/Justfile dev` | Configurable via `just -f devnet/Justfile dev <port> <admin_port>`; publishes `INDEXER_URL`, `INDEXER_PORT`, `YACI_ADMIN_URL` into `.env`. |
| **Estuary API (`@estuary/api`)** | `:4000` (Swagger `/api/docs`) | `just -f apps/api/Justfile dev` | Runs on `:4000` to avoid colliding with Yaci's `:3001`. Uses `DATABASE_URL` (PostgreSQL) or embedded `PGlite` when blank. Seeds demo state on startup unless `SEED_DEMO=false`. |
| **Estuary Web UI (`@estuary/web`)** | `:5173` | `just -f apps/web/Justfile dev` | Connects to `VITE_API_URL` (defaults to `http://localhost:4000`); supports Lace/CIP-30 browser wallets or Practice Mode fallback. |

### 2.2 Standard Preconditions

1. **Compiled Blueprint**: `just -f on-chain/Justfile build` and `just build-off-chain` have bundled all **11 validators** (`22` blueprint handlers including `.else`): `pool_spend`, `pool_nft`, `lp_mint`, `intent_escrow`, `intent_nft`, `loan_escrow`, `loan_thread`, `estuary_token`, `staking_position`, `stake_nft`, `reward_treasury`.
2. **Funded Devnet / Testnet Wallets**: Test user wallet and `#8` solver `Hot Wallet` funded via `YACI_ADMIN_URL` faucet (`10` ADA collateral UTxO + `10,000` ADA spending UTxOs), or Preprod Lace wallet funded from the Cardano Preprod faucet (`GET /api/v1/network/status`).
3. **Settings Initialized**: `EstuarySettings` launched via `launchSettings` (`minUtxoLovelace = 2_500_000n`) with `pause_protocol = False`, `default_swap_fee_bps = 30`, `composer_fee_bps = 20`, `loan_origination_fee_bps = 50`.
4. **Seeded Pools, Vaults, Loan & Oracle**: Multi-DEX pool snapshots (`estuary`, `minswap`, `wingriders`), 2 `ESTUARY` farm vaults (`vault-ada-usdm-immediate`, `vault-ada-djed-vested`), 1 active Option B2 `#3` LP loan (`demo-lp-loan-b2`), and a fresh `Oracle` `Reference Input (CIP-31)` (`oracle_ada_usd`, `valid_until_ms > now`) present.

---

## 3. End-to-End QA Flow Diagrams

### 3.1 Strategy `#2` Smart Actions (`Intent UTxO`) QA Flow

```mermaid
flowchart TD
    U1["User Connects Lace CIP-30 or Practice Mode (:5173)"] --> U2["Request Multi-DEX Aggregator Quote (GET /api/v1/intents/quote)"]
    U2 --> U3["Review Net Output, Slippage Floor, Batcher Fee, and 0.20% Treasury Fee"]
    U3 --> U4["Build CreateIntent Tx with Idempotency-Key (POST /api/v1/intents/tx/build)"]
    U4 --> U5["Sign Single Intent UTxO Tx via CIP-30 (or Demo Fallback)"]
    U5 --> C1["On-Chain: intent_nft Mints +1 Thread NFT into intent_escrow"]

    C1 --> D1{"Protocol Paused or User Cancels?"}
    D1 -->|"User Confirms Cancel (Pause-Exempt)"| X1["Burn -1 Thread NFT & Return Locked Funds to Owner"]
    D1 -->|"Expired (tx_lower > expires_at_ms)"| X2["Permissionless RefundExpired Returns Funds to Owner"]
    D1 -->|"Open & Unpaused"| E1["Solver (#8) Evaluates Trigger & Fresh Oracle CIP-31 Ref Input"]

    E1 -->|"Stale Oracle or Trigger Not Met"| E2["Hold Intent Open (No Submission)"]
    E1 -->|"Trigger Met & Route >= min_output_amount"| E3["Execute Tx: Deliver >= min_out to Recipient + Fee to Treasury (OutputReceiptDatum)"]
```

### 3.2 Strategy `#8` Execution Engine QA Flow

```mermaid
flowchart TD
    F1["Indexer / ChainStream Feeds Multi-DEX Pool Snapshots, Active #3 Loans & Oracle Prices"] --> S1["Scan Open #2 Intents, Cross-DEX Pairs, and #3 LP-Loan Health"]
    S1 --> G1{"Settings Paused or Kill Switch Active or Circuit Breaker Tripped?"}
    G1 -->|"Yes"| H1["Halt Engine Submissions Immediately (E-R4 / E-R6)"]
    G1 -->|"No"| G2{"Profitable Arb/Intent or Underwater Loan (HF < 1.00x)?"}
    G2 -->|"No"| R1["Reject Micro-Arb / Hold Healthy Loans (E-I2 / E-R2)"]
    G2 -->|"Yes"| L1["Acquire Single-Flight Lease in execution_jobs (E-I4)"]
    L1 --> SIM["Run Pre-Submit Simulation Gate evalTx (E-I3)"]
    SIM -->|"Fail (increment consecutiveFailures)"| CB{"consecutiveFailures >= 5?"}
    CB -->|"Yes"| TRIP["Trip Circuit Breaker & Halt"]
    CB -->|"No"| REL["Release Lease & Mark Job FAILED"]
    SIM -->|"Pass"| SUB["Hot Wallet Submits Intent/Arb/LiquidateUnderwater & Logs Net PnL"]
```

### 3.3 API Idempotency & Slot-Atomic Rollback Flow

```mermaid
sequenceDiagram
    participant C as Client / Wallet
    participant I as IdempotencyInterceptor
    participant DB as PostgreSQL / PGlite
    participant P as RollbackProjector

    C->>I: POST /api/v1/intents/tx/build (Idempotency-Key: K1, Payload P1)
    I->>DB: Insert IN_PROGRESS (K1, route, wallet, sha256 P1)
    I-->>C: 201 Created (txHash, unsignedCbor) + mark COMPLETED
    C->>I: Retry (K1, Payload P1)
    I-->>C: Replay Stored Response + Header Idempotency-Replayed true
    C->>I: Reuse K1 with Modified Payload P2
    I-->>C: 422 Unprocessable Entity (IDEMPOTENCY_PAYLOAD_MISMATCH)

    Note over P,DB: Chain Reorg Detected above rollback_slot
    P->>DB: BEGIN -> Delete snapshots / intents / loans / vaults / positions / pnl > rollback_slot
    P->>DB: Revert pending_txs confirmed > rollback_slot back to SUBMITTED
    P->>DB: Update indexer_checkpoints to rollback_slot -> COMMIT
```

### 3.4 Strategy `#3` LP-Collateral Lending + Option B2 Integrated `ESTUARY` Farm Flow

```mermaid
flowchart TD
    L1["Borrower Locks Deep LP Collateral (ADA/USDM or ADA/DJED) into loan_escrow (OPEN)"] --> L2{"Lender Funds or Borrower Cancels?"}
    L2 -->|"Borrower Cancels via ConfirmDialog (Pause-Exempt)"| L3["Return Locked Collateral to Borrower (CANCELLED)"]
    L2 -->|"Lender Funds (Unpaused Only)"| L4["Mint +1 loan_thread + Pay 0.50% Origination Fee -> Loan ACTIVE"]

    L4 --> B2{"Enrolled in Option B2 ESTUARY Farm?"}
    B2 -->|"ClaimFarmRewards (Active Loan)"| B3["reward_treasury PayClaim Streams ESTUARY Directly to Borrower"]
    B3 -->|"vesting_duration_ms == 0"| B4["Immediate ESTUARY Payout to Borrower"]
    B3 -->|"vesting_duration_ms > 0"| B5["Route ESTUARY to contracts-library linear_vesting"]

    L4 --> M1{"Maturity, Repayment, or Health Check?"}
    M1 -->|"Borrower Repays <= deadline_ms (Pause-Exempt)"| R1["Burn -1 loan_thread -> Lender Gets Principal+Interest, Borrower Reclaims LP"]
    M1 -->|"Past deadline_ms (Default)"| D1["Lender Executes Liquidate (Pause-Exempt)"]
    M1 -->|"Execution Engine Detects HF < 1.00x (L-I5 / E-C3)"| U1["LiquidateUnderwater Uses Dual CIP-31 Refs (Pool + Oracle) -> Logs LIQUIDATION PnL"]
```

---

## 4. Traceable QA Test Case Suites

### Suite A — Protocol Settings & Pause Matrix (`EstuarySettings`)

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-S-01** | `Reference Input (CIP-31)`, `Protocol Treasury` | `S-I1`, `S-C1` | Funded auth wallet; blueprint built | 1. Call `launchSettings` (`minUtxoLovelace = 2_500_000n`).<br>2. Sign & submit.<br>3. Read Settings UTxO via `ProtocolSettings.read()`. | Unique Settings NFT minted; `EstuaryParams` decodes `pauseProtocol: false`, `defaultSwapFeeBps: 30`, `composerFeeBps: 20`, `loanOriginationFeeBps: 50`. | `off-chain/src/settings.test.ts`, `estuary.integration.test.ts` |
| **QA-S-02** | `UTxO`, `Datum` | `S-I2`, `S-C2`, `S-R2` | Launched `EstuarySettings` | 1. Call `proposePaused(true)` -> wait `applyAfter`.<br>2. Attempt `apply` before `applyAfter` (negative).<br>3. Call `apply` at `>= applyAfter`. | Early `apply` fails on-chain; post-delay `apply` flips `pauseProtocol = true` and clears `pending`. | `estuary.integration.test.ts` (live Yaci DevKit) |
| **QA-S-03** | `Protocol Treasury`, `Swap Fee` | `S-I4` | Settings datum builder | Construct `EstuaryParams` with `default_swap_fee_bps > 1000` or `composer_fee_bps > 100` or `loan_origination_fee_bps > 200`. | `protocol_settings.read` rejects out-of-bounds parameters (`S-I4`). | `on-chain/lib/protocol_settings.ak` |
| **QA-S-04** | `Intent UTxO`, `LP Token`, `Collateral`, `Emergency Unstake` | `S-I3`, `K-I4` | `pause_protocol = True` | Attempt `Withdraw` on `pool_spend`, `Cancel`/`RefundExpired` on `intent_escrow`, `Cancel`/`Repay`/`Liquidate` on `loan_escrow`, and `EmergencyUnstake` on `staking_position`. | All exit actions succeed despite active protocol pause (`S-I3`). | `pool.ak`, `intent_escrow.ak`, `loan.ak`, `staking.ak`, `apps/api/src/api.spec.ts` |

### Suite B — CP-AMM Liquidity Pools & Swaps (`pool_spend`, `pool_nft`, `lp_mint`)

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-P-01** | `Liquidity Pool`, `LP Token`, `Native Token` | `P-I1`, `P-I3`, `P-C1` | Unpaused Settings; canonical pair `ADA < USDM` | 1. Execute `CreatePool` with `100 ADA` + `100 USDM`.<br>2. Verify `pool_nft` +1 and `ESTUARY_LP` minted = `isqrt(R_a*R_b) - 1000`. | Pool UTxO created with `total_lp_shares = 100_000_000`; `MINIMUM_LIQUIDITY = 1_000` locked. | `pool.ak` (`create_pool_success`), `off-chain/src/estuary.test.ts` |
| **QA-P-02** | `AMM`, `Swap Fee`, `Slippage` | `P-I2`, `P-C2`, `P-R4` | Active pool (`100M / 100M`, `30` bps) | 1. Compute quote via `quoteConstantProductSwap` (`10M` in -> `9_066_108` out).<br>2. Submit `Swap { AToB, min_out: 9_000_000 }`. | Output reserves satisfy `(R_a * 10_000 + effective_in) * R_b' >= R_a * R_b * 10_000`; `Swap Fee` retained in pool. | `pool.ak` (`swap_a_to_b_success`), `packages/shared/src/index.test.ts` |
| **QA-P-03** | `AMM`, `Datum` | `P-R4`, `P-I2` | Active pool | Submit `Swap` attempting to take `max_out + 1` (`9_066_109`). | Validator rejects transaction across balanced and skewed pool bounds. | `pool.ak` (`swap_fails_on_k_violation`, `property_swap_k_monotonicity`) |
| **QA-P-04** | `Liquidity Pool`, `LP Token` | `P-C3`, `P-I3` | Active pool + unpaused Settings | Deposit proportional `10M / 10M` assets with `Deposit { min_lp: 10_000_000 }`. | Mints exact `+10_000_000` `ESTUARY_LP`; `total_lp_shares` increases to `110_000_000`. | `pool.ak` (`deposit_success`) |
| **QA-P-05** | `LP Token`, `Liquidity Pool` | `P-I4`, `P-C3`, `S-I3` | Paused Settings; pool with `10_000` shares | 1. `Withdraw` 10% while paused.<br>2. Attempt `Withdraw` leaving `total_lp_shares = 500 < 1_000`. | Paused `Withdraw` succeeds; sub-floor withdrawal fails below `MINIMUM_LIQUIDITY`. | `pool.ak` (`withdraw_allowed_even_when_paused`, `withdraw_fails_below_minimum_liquidity`) |

### Suite C — Strategy `#2` Smart Actions & Intent Composer (`intent_escrow`, `intent_nft`)

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-A-01** | `DEX Aggregator`, `Slippage`, `Batcher Fee`, `Protocol Treasury` | `A-C1` | Seeded multi-DEX pools in API DB | Call `GET /api/v1/intents/quote?inputAsset=lovelace&targetAsset=usdm&inputAmount=50000000&slippageBps=50`. | Returns best route legs, `expectedOut`, `minOutputAmount` (`-0.50%`), `totalBatcherFeeLovelace`, and `0.20%` `estimatedProtocolFee`. | `intents.controller.ts` |
| **QA-A-02** | `Intent UTxO`, `Keeper / Solver`, `Protocol Treasury` | `A-I1`, `A-I2`, `A-C2` | Live Yaci DevKit; launched `EstuarySettings` | 1. User signs single `createIntent` (`ComposedSwap`, `Immediate`).<br>2. Solver submits `executeIntent` delivering `minOutputAmount` to recipient and `0.20%` fee to `treasuryAddress`. | `intent_nft` minted `+1` then burned `-1`; recipient and treasury receive outputs tagged with `OutputReceiptDatum(own_ref)`. | `estuary.integration.test.ts` (live Yaci DevKit) |
| **QA-A-03** | `Stop-Loss / Auto-Protect`, `Oracle`, `Reference Input (CIP-31)` | `A-I3`, `A-C2` | `StopLossRepay` intent (`PriceBelow 0.55`) | Attach fresh `Oracle` CIP-31 ref input (`price = 0.50`, `valid_until_ms >= tx_ub`) and execute. | Validator verifies `0.50 * 100 <= 55 * 100` and freshness, then settles output and fee. | `intent_escrow.ak` (`execute_stoploss_with_fresh_oracle_success`) |
| **QA-A-04** | `Oracle`, `Stop-Loss / Auto-Protect` | `A-R2`, `A-R4` | `StopLossRepay` intent (`PriceBelow 0.55`) | 1. Execute with `Oracle` price `0.60 > 0.55`.<br>2. Execute with expired `Oracle` (`valid_until_ms < tx_ub`). | Both attempts fail on-chain (prevents premature execution and stale oracle injection). | `intent_escrow.ak` (`execute_stoploss_fails_when_price_above_trigger`, `execute_fails_on_stale_oracle`) |
| **QA-A-05** | `UTxO`, `Datum` | `A-R1` | Two open intents in same batched tx | Solver attempts to satisfy two `IntentEscrow` inputs using a single recipient output. | Second spend fails `OutputReceiptDatum.source_ref == own_ref` check. | `intent_escrow.ak` (`has_receipt_datum`) |
| **QA-A-06** | `Intent UTxO` | `A-I5`, `S-I3` | Protocol paused (`pause_protocol = True`); open intent | 1. Solver attempts `Execute` while paused.<br>2. Non-owner attempts `Cancel`.<br>3. Owner signs `Cancel`. | `Execute` rejected; non-owner `Cancel` rejected; owner `Cancel` succeeds and burns `-1` thread NFT even while paused. | `intent_escrow.ak` (`cancel_allowed_even_when_paused`, `cancel_fails_for_non_owner`), `estuary.integration.test.ts` |
| **QA-A-07** | `Intent UTxO`, `Keeper / Solver` | `A-I4`, `A-C3`, `A-R5` | Expired intent (`tx_lb > expires_at_ms`); paused protocol | Keeper/third party submits `RefundExpired { owner_out_ix: 0 }` returning `input_amount` to `owner_cred`. | Succeeds permissionlessly even while paused; burns `-1` thread NFT; `Execute` after expiry fails. | `intent_escrow.ak` (`refund_expired_permissionless_when_paused`) |

### Suite D — Strategy `#8` Execution Engine (`execution-engine.service.ts`)

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-E-01** | `DEX Aggregator`, `Slippage`, `Batcher Fee` | `E-I1` | Two pools (`estuary` `0` batcher fee, `minswap` `1.5 ADA` batcher fee) | Call `findBestMultiDexRoute` for large `200 ADA` swap. | Chooses 2-pool split route yielding strictly higher net output than single-pool execution. | `packages/shared/src/index.test.ts` |
| **QA-E-02** | `Cross-DEX Arbitrage`, `Keeper / Solver`, `PnL` | `E-C1`, `E-I1`, `E-I2` | Two skewed pools (`1 ADA = 2 USDM` vs `1 USDM = 2 ADA`) | Run `ExecutionEngineService.runTick()`. | Detects optimal arb trade size via ternary search, submits via `evalTx` gate, logs positive `netPnlLovelace` in `solver_pnl_ledger`. | `apps/api/src/api.spec.ts` |
| **QA-E-03** | `Batcher Fee`, `Cross-DEX Arbitrage` | `E-I2`, `E-R2` | Same skewed pools with `batcherFeeLovelace = 100 ADA` each | Run `detectCrossDexArbitrage` with `minNetProfit = 1 ADA`. | Returns `0` opportunities (fee-eroded trades blocked before tx build). | `packages/shared/src/index.test.ts` |
| **QA-E-04** | `Oracle`, `Stop-Loss / Auto-Protect` | `E-C2`, `E-R5` | Open `PriceBelow` intent in `smart_intents` | 1. Run `runTick` with expired oracle (`validUntilMs < now`).<br>2. Update oracle to fresh (`validUntilMs > now`, `price <= trigger`) and run `runTick`. | Step 1 skips intent; Step 2 executes intent, marks `EXECUTED`, and logs `SMART_ACTION` PnL. | `apps/api/src/api.spec.ts` |
| **QA-E-05** | `Keeper / Solver`, `UTxO` | `E-I4`, `E-R6` | Active job lease or `pauseProtocol = true` or `operatorKillSwitch = true` | 1. Attempt second lease on same `targetRef`.<br>2. Run `runTick` while paused or kill-switched. | Duplicate lease returns `null`; paused/kill-switched tick immediately returns `SETTINGS_PAUSED` / `OPERATOR_KILL_SWITCH`. | `apps/api/src/api.spec.ts` |
| **QA-E-06** | `Hot Wallet vs. Cold Wallet`, `Keeper / Solver` | `E-R4`, `E-I3` | Mock `TxExecutorPort` returning `EVAL_TX_FAILED` | Run `runTick()` 5 consecutive times on skewed pools, then check status and run 6th tick. | `consecutiveFailures` reaches `5`, `circuitBreakerTripped == true`, and 6th tick halts with `CIRCUIT_BREAKER_TRIPPED`. | `apps/api/src/api.spec.ts` |
| **QA-E-07** | `Health Factor`, `Underwater Loan / Bad Debt`, `Liquidator`, `PnL` | `E-C3`, `L-I5` | Active `#3` LP loan with `pool` + `oracle_ada_usd` | 1. Evaluate `GET /api/v1/engine/liquidations` when healthy (`HF >= 1.00x`).<br>2. Drop oracle price (`0.40 USDM/ADA`) -> `HF < 1.00x` -> call `runTick()`. | Healthy loan is held; underwater loan transitions to `LIQUIDATED`, returns in `executedLiquidations`, and logs `LIQUIDATION` PnL entry. | `apps/api/src/api.spec.ts`, `engine.controller.ts` |

### Suite E — API Idempotency & Slot-Atomic Rollback (`ARCH-IDEMP`, `ARCH-I2`)

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-ARCH-01** | `Provider` | `ARCH-IDEMP` | API `IdempotencyInterceptor` | Send `POST /api/v1/intents/tx/build` without `Idempotency-Key` header. | Returns `400 Bad Request` (`IDEMPOTENCY_KEY_REQUIRED`). | `apps/api/src/api.spec.ts` |
| **QA-ARCH-02** | `Provider` | `ARCH-IDEMP` | API `IdempotencyInterceptor` | 1. Send request with `Idempotency-Key: K1` and payload `{ walletAddress, amount }`.<br>2. Resend `K1` with reordered JSON keys `{ amount, walletAddress }`. | Canonical SHA-256 matches; returns stored response with header `Idempotency-Replayed: true` without re-executing handler. | `apps/api/src/api.spec.ts` |
| **QA-ARCH-03** | `Provider` | `ARCH-IDEMP` | Completed key `K1` | Resend `K1` with changed `amount`. | Returns `422 Unprocessable Entity` (`IDEMPOTENCY_PAYLOAD_MISMATCH`). | `apps/api/src/api.spec.ts` |
| **QA-ARCH-04** | `Provider` | `ARCH-IDEMP` | Transient provider error | Trigger unhandled `5xx` during `K_retry`, then retry `K_retry` with same payload. | `IN_PROGRESS` lock is deleted on `5xx`, allowing clean retry recovery. | `apps/api/src/api.spec.ts` |
| **QA-ARCH-05** | `eUTxO`, `PnL` | `ARCH-I2`, `E-R3` | `pending_txs` confirmed at slot `100` | Call `RollbackProjectorService.rollbackToSlot("devnet", 95, "hash_95")`. | Deletes `utxo_events`, pool snapshots, intents, P2P loans, farm vaults, staking positions, and PnL rows `> 95`, reverts `tx_100` to `SUBMITTED`, and resets checkpoint to slot `95`. | `apps/api/src/api.spec.ts`, [`rollback-projector.service.ts`](../apps/api/src/indexer/rollback-projector.service.ts) |

### Suite F — Web UI & CIP-30 Wallet Journeys (`apps/web`, `:5173` -> `:4000`)

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-UI-01** | `CIP-30 / CIP-8 Wallet Association`, `Provider` | `ARCH-*`, `SEC-*` | API on `:4000`, Web on `:5173` | Click **Connect Lace** (or **Connect Cardano Wallet** / disconnect back to Practice Mode via `ConfirmDialog`). | Connects Preprod CIP-30 wallet, triggers CIP-8 ownership signature, flags any Mainnet mismatch banner, or uses Practice Mode safely. | `apps/web/src/App.tsx`, `cip30.ts` (Manual / Playwright) |
| **QA-UI-02** | `Stop-Loss / Auto-Protect`, `DEX Aggregator`, `Slippage`, `Intent UTxO` | `A-C1`, `A-I5` | Seeded pools on API `:4000` | On **Actions** tab: select `Auto-Protect (Stop-Loss)`, pick preset/amount `25` ADA, tolerance `0.5%`, price `0.55`, click **Preview Route** -> submit -> click **Cancel** & confirm in `ConfirmDialog`. | Displays multi-DEX legs, min output & `0.20%` fee, warns if quote goes stale on edit, creates `OPEN` order, then cancels cleanly. | `apps/web/src/App.tsx`, `ConfirmDialog.tsx` (Manual / Playwright) |
| **QA-UI-03** | `Liquidity Pool`, `Swap Fee`, `Batcher Fee`, `TVL` | `P-*` | Seeded pools on API `:4000` | Open **Liquidity Pools** tab and resize viewport below `560px` container width. | Lists `Estuary`, `Minswap`, and `WingRiders` pools with formatted reserves, fees, batcher fee disclosure, and responsive card layout. | `apps/web/src/App.tsx`, `styles.css` (Manual / Playwright) |
| **QA-UI-04** | `Keeper / Solver`, `Cross-DEX Arbitrage`, `Health Factor`, `PnL` | `E-C1`, `E-C3`, `E-R6` | API `:4000` running | On **Automation** tab: click **Check & Fulfill Pending Orders**, inspect **LP-Collateral Liquidation Monitor (#3 -> #8)** & spreads, then toggle **Emergency Pause** via `ConfirmDialog`. | First tick reports orders + rebalances + LP-loan liquidations in status banner; Emergency Pause halts engine while preserving cancel/repay exits. | `apps/web/src/App.tsx` (Manual / Playwright) |
| **QA-UI-05** | `Collateral`, `Integrated Farming (Option B2)`, `Health Factor` | `L-I4`, `L-I5`, `S-I3` | Seeded farm vaults & demo loan on `:4000` | On **LP & P2P Loans (#3)** tab: choose `ADA / USDM LP` or `ADA / DJED LP` radio card, use presets, keep **Enroll in Integrated ESTUARY Farm (Option B2)** checked, request loan -> **Fund** (or **Cancel** via `ConfirmDialog`) -> **Claim ESTUARY** -> **Repay**. | Validates amounts inline; Fund starts accrual; Claim ESTUARY pays rewards without unlocking collateral; Cancel/Repay succeed cleanly. | `apps/web/src/App.tsx`, `loans.controller.ts` (Manual / Playwright) |
| **QA-UI-06** | `Liquid Staking (Ouroboros)`, `ESTUARY Incentive Token`, `Linear Vesting`, `Emergency Unstake` | `K-I4`, `S-I3` | Seeded vaults on `:4000` | On **Farms & Staking** tab: pick a vault from **ESTUARY Farm Vaults Overview**, delegate ADA pool (Layer 1), stake LP (Layer 2) -> **Claim** -> click **Emergency Unstake** & confirm in `ConfirmDialog`. | Vault table renders `Immediate` vs `14d Linear Vesting` & Option B2 eligibility; Claim harvests ESTUARY; Emergency Unstake exits cleanly after confirmation. | `apps/web/src/App.tsx`, `staking.controller.ts` (Manual / Playwright) |
| **QA-UI-07** | `Provider`, `CIP-30 / CIP-8 Wallet Association` | `SEC-*`, `ARCH-*` | API `:4000` running | Open **Wallet & Network** tab. | Displays blueprint status (`Ready`), active network mode (`Practice Mode` / `Preprod Testnet`), node reachability slot, settings state, and CIP-8 verified wallet table. | `apps/web/src/App.tsx` (Manual / Playwright) |

### Suite G — Phase 2 Active: Strategy `#3` LP-Token Collateral Lending & Integrated `ESTUARY` Farms

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-P2-01** | `Collateral`, `Datum` | `L-C1`, `S-I3` | Open `#3` loan (`Open` status); paused protocol | 1. Non-borrower attempts `Cancel`.<br>2. Borrower executes `Cancel` while paused (on-chain + `POST /api/v1/loans/:loanId/cancel`). | Non-owner rejected; borrower `Cancel` succeeds even when `pauseProtocol == true`. | `loan.ak` (`cancel_open_loan_when_paused`, `non_owner_cannot_cancel_open_loan`), `api.spec.ts` |
| **QA-P2-02** | `LP Token`, `Origination Fee`, `Protocol Treasury` | `L-C2`, `L-R1`, `L-R6` | Open `#3` `LpCollateral` loan (`60M` USDM, `50` bps fee); unpaused Settings | Lender submits `Fund` minting `+1 loan_thread` NFT and paying `300_000` USDM origination fee to `treasury`. | Continuing UTxO enters `Active`, locks collateral + thread NFT, sets `last_claimed_at_ms = tx_ub`, and sends principal + fee with `OutputReceiptDatum`. | `loan.ak` (`fund_lp_loan_success`), `off-chain/src/loans.ts` |
| **QA-P2-03** | `Collateral`, `Datum` | `L-I4`, `L-R1`, `S-I3` | Active loan (`deadline_ms = 2_000_000`); paused protocol | 1. Borrower repays at `tx_ub <= deadline_ms` while paused.<br>2. Repay attempted at `tx_ub > deadline_ms`. | In-window paused `Repay` succeeds and burns `-1 loan_thread`; past-deadline `Repay` fails. | `loan.ak` (`repay_when_paused_and_fails_after_deadline`, `repay_fails_after_deadline`) |
| **QA-P2-04** | `Liquidation & Liquidation Threshold` | `L-C4`, `L-R5` | Active loan past `deadline_ms` | Lender submits `Liquidate` at `tx_lb > deadline_ms`. | Burns `-1 loan_thread` and settles defaulted collateral to lender; rejects non-lender. | `loan.ak` (`liquidate_maturity_and_reject_non_lender`) |
| **QA-P2-05** | `Health Factor`, `Underwater Loan / Bad Debt`, `Liquidator`, `Reference Input (CIP-31)` | `L-I5`, `E-C3` | `50M` LP loan (`100M/100M` pool, `80%` threshold, `66M` debt) | 1. Execute `LiquidateUnderwater` with `Oracle = 1.00 USDM` (healthy `80M >= 66M`).<br>2. Execute `LiquidateUnderwater` with `Oracle = 0.40 USDM` (underwater `56M < 66M`). | Healthy attempt fails; underwater settlement burns `-1 loan_thread` and pays lender debt via `OutputReceiptDatum`. | `loan.ak` (`liquidate_underwater_lp_success`, `liquidate_underwater_fails_when_healthy`), `packages/shared/src/index.test.ts` |
| **QA-P2-06** | `Integrated Farming (Option B2)`, `ESTUARY Incentive Token` | `L-B2`, `K-I2` | Active `#3` LP loan with `farm_vault = Some(vault_nft)` | 1. Borrower claims via `ClaimFarmRewards` + `reward_treasury` `PayClaim`.<br>2. Call `POST /api/v1/loans/:loanId/claim-farm-rewards`. | `reward_treasury` pays `ESTUARY` directly to borrower without moving LP out of `loan_escrow` and advances `last_claimed_at_ms`. | `loan.ak` (`claim_loan_farm_rewards_option_b2_success`), `staking.ak` (`claim_from_active_lp_loan_option_b2_success`), `api.spec.ts` |
| **QA-P2-07** | `ESTUARY Incentive Token`, `Native Token` | `K-C1` | Seed UTxO spent in tx | Mint `ESTUARY` supply via one-shot `estuary_token` policy. | Exact `max_supply` minted iff `seed_utxo` is consumed in inputs. | `staking.ak` (`estuary_token_mint_success`) |
| **QA-P2-08** | `ESTUARY Incentive Token`, `Datum` | `K-I2`, `K-R3` | Standalone `staking_position` + `reward_treasury` (`vesting_duration_ms = 0`) | 1. Claim exact calculated `ESTUARY` reward (`10_000_000`) immediately.<br>2. Attempt to over-withdraw `10_000_001` from treasury. | Exact immediate claim succeeds; over-withdrawal fails `K-R3`. | `staking.ak` (`stake_and_claim_immediate_success`, `claim_over_withdrawal_fails`) |
| **QA-P2-09** | `Linear Vesting` | `K-C2`, `K-I3` | `reward_treasury` with `vesting_duration_ms = 604_800_000` (7d) | Execute `PayClaim` outputting to `linear_vesting` script with `VestingDatum`. | Enforces beneficiary, locker, asset total, `start_time`, `end_time`, and `recovery_time > end_time`. | `staking.ak` (`claim_routed_to_linear_vesting_success`), `off-chain/src/estuary.test.ts` |
| **QA-P2-10** | `Emergency Unstake`, `LP Token` | `K-I4`, `K-C3`, `S-I3` | Paused protocol (`pauseProtocol = true`), no `reward_treasury` input | Staker submits `EmergencyUnstake` (on-chain + `POST /api/v1/staking/:positionId/emergency-unstake`). | Succeeds without touching `reward_treasury`, burns `-1 stake_nft`, returns LP principal. | `staking.ak` (`emergency_unstake_when_paused_without_treasury`), `api.spec.ts` |

### Suite H — Phase 3 Active: Lace CIP-30/CIP-8 Readiness & Preprod Integration

| Test ID | Glossary Terms | Spec Clause | Preconditions | Step-by-Step Flow | Expected Result | Automation Layer |
|---|---|---|---|---|---|---|
| **QA-P3-01** | `CIP-30 / CIP-8 Wallet Association` | `SEC-*` | CIP-30 hex address & CBOR balance fixtures | Call `cip30HexToBech32` and `decodeCip30BalanceLovelace` on integer and multi-asset tuple CBOR. | Accurately decodes Bech32 Preprod address (`addr_test1...`), network ID `0`, key hash, and lovelace amount without float loss. | `packages/shared/src/index.test.ts` |
| **QA-P3-02** | `CIP-30 / CIP-8 Wallet Association`, `Provider` | `SEC-*`, `ARCH-*` | API `WalletsController` in offline mode | 1. Request challenge nonce.<br>2. Associate Preprod Lace wallet with CIP-8 signature.<br>3. Associate Mainnet (`networkId = 1`) wallet.<br>4. Dissociate wallet. | Step 2 marks `verified: true, networkMismatch: false`; Step 3 flags `networkMismatch: true, expectedNetworkId: 0`; Step 4 removes record cleanly. | `apps/api/src/api.spec.ts` |
| **QA-P3-03** | `Provider`, `Intent UTxO` | `ARCH-*`, `SEC-*` | `ESTUARY_OFFLINE_TEST=1`; full NestJS `AppModule` | 1. Boot `AppModule` + Swagger under `esbuild`/`tsx` and assert DI across all controllers/services.<br>2. Build demo fallback intent tx + submit via `TxController`. | All Phase 1–3 controllers inject cleanly without `UndefinedDependencyException`; offline tx transitions to `SUBMITTED` safely. | `apps/api/src/api.spec.ts` |

---

## 5. QA Execution & Automation Matrix

Run all verification suites from `/home/daniel/projects/Cardano-DevX-Hackathon/defi-app`:

| Suite / Layer | Command | Coverage |
|---|---|---|
| **On-Chain Aiken Unit & Property Tests** | `just -f on-chain/Justfile build && just -f on-chain/Justfile test` | `QA-S-03`..`04`, `QA-P-01`..`05`, `QA-A-03`..`07`, `QA-P2-01`..`10` (**31 Aiken checks**, 0 errors, 0 warnings across `intent_escrow`, `loan`, `pool`, `staking`) |
| **Shared Exact BigInt Math, CIP-30 & `#3/#8`** | `just build-shared && just test-shared` | `QA-P-02`, `QA-E-01`..`03`, `QA-P2-05`, `QA-P2-06`, `QA-P3-01` (**7 Node tests**) |
| **Off-Chain Blueprint, Settings & Phase 2 Datum Codec** | `just build-off-chain && just test-off-chain` | `QA-S-01`, `QA-P-01`, `QA-P-02`, `QA-P2-02`, `QA-P2-09` (**10 Vitest unit tests**, 11 validators / 22 handlers bundled) |
| **Backend API, Idempotency, Rollback, `#3/#8/Farm`, Phase 3** | `just build-api && just test-api` | `QA-E-02`, `QA-E-04`..`07`, `QA-ARCH-01`..`05`, `QA-P2-01`, `QA-P2-06`, `QA-P2-10`, `QA-P3-02`, `QA-P3-03` (**9 Vitest + PGlite tests**) |
| **Web UI Typecheck & Production Bundle** | `just build-web && just test-web` | `apps/web` TypeScript strict check + Vite production bundle |
| **Live Ephemeral Yaci DevKit Plutus v3 E2E** | `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` | `QA-S-01`, `QA-S-02`, `QA-S-04`, `QA-A-02`, `QA-A-06` (live devnet tx round-trips) |
| **Interactive Full-Stack QA (`:8080` + `:4000` + `:5173`)** | Run `just -f devnet/Justfile dev`, `just -f apps/api/Justfile dev`, `just -f apps/web/Justfile dev` | `QA-UI-01`..`07` & Swagger (`/api/docs`) verification |
