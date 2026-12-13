# Multi-DEX Routing, Monitoring & Liquidation Engine Specification (Strategy #8)

> Status: **Phase 1 Spec (Merged with 2 + 3 + 8 Stack)**
> Target Phase: **Phase 1 (Yaci DevKit → Demeter Preprod)**
> Paired Contracts: [`smart-actions.md`](smart-actions.md) (#2), [`pools-swaps.md`](pools-swaps.md), [`p2p-loans.md`](p2p-loans.md) (Phase 2 `#3`)

## 1. Overview

Estuary's **Execution Engine (`#8`)** is the off-chain routing, monitoring, solver, and liquidation service inside `apps/api/src/modules/engine/` (designed as an isolated NestJS module with clean DI ports so it can be split into a standalone worker process without changing domain code).

It powers three tightly coupled loops:
1. **Multi-DEX Liquidity & Route Optimizer**: Aggregates live pool reserves across **Estuary AMM pools** and pluggable external Cardano DEX adapters (**Minswap**, **WingRiders**, **SundaeSwap**, **Splash**), computing net-of-fee optimal routes (accounting for swap fees, price impact, and flat Cardano batcher fees).
2. **Smart Actions Solver (Powers `#2`)**: Continuously evaluates open `IntentEscrow` UTxOs against live oracle prices, lending rates, and multi-DEX routes; builds, dry-runs (`evalTx`), signs (with bounded solver hot wallet when acting as relayer/capital intermediary), and submits `Execute` transactions.
3. **Health Monitor, Liquidation & Cross-DEX Arbitrage Hunter (Powers `#8` + Phase 2 `#3`)**: Streams lending positions and DEX pool states to detect:
   - **Underwater / Matured Loans** (external lending protocols on Preprod/Mainnet, Estuary P2P loans past `deadline_ms`, and Phase 2 Estuary LP-Token Collateral Loans below liquidation threshold—unwrapping seized LP tokens on the deepest DEX route to prevent bad debt).
   - **Cross-DEX Price Discrepancies** (buy underpriced asset on DEX A, sell on DEX B when `net_profit > min_profit_lovelace + tx_fee + batcher_fees`).

---

## 2. Engine Architecture Diagram

```mermaid
flowchart TB
    subgraph Chain["Cardano Network (.env Seam)"]
        Yaci["Local: Yaci DevKit (Blockfrost-compat + Local Node)"]
        Demeter["Preprod: Demeter API (Blockfrost + Ogmios/Kupo)"]
    end

    subgraph Engine["Estuary Execution Engine (apps/api/src/modules/engine)"]
        Feed["Market & UTxO Feed (Pluggable ChainStreamPort)"]

        subgraph Adapters["Pluggable Protocol Adapters (DI Ports)"]
            EstPool["Estuary AMM Adapter"]
            ExtDex["External DEX Adapters (Minswap, WingRiders, SundaeSwap, Splash)"]
            ExtLend["Lending Adapters (Liqwid, Estuary P2P, Phase 2 LP-Lending)"]
            OracleAdp["Oracle Feed Adapter (Mock Devnet / Charli3 / Orcfax)"]
        end

        subgraph Core["Pure Domain Calculators (Zero NestJS/DB Imports)"]
            Router["Multi-DEX Route & Split Optimizer (BigInt Exact Math)"]
            TriggerEval["Intent Trigger & Health Factor Evaluator"]
            ArbDet["Cross-DEX Arb & Liquidation Profit Calculator"]
        end

        subgraph Exec["Safe Execution Pipeline"]
            Risk["Risk Guard & Circuit Breaker (Settings Pause + Kill Switch + Exposure Caps)"]
            TxSim["Tx Builder + Pre-Submit Simulator (evalTx / ExUnits Check)"]
            Signer["Bounded Hot-Wallet Signer (Sweep Excess to Cold Treasury)"]
        end
    end

    DB[("PostgreSQL + Drizzle\n(dex_pool_snapshots, smart_intents, execution_jobs, solver_pnl_ledger)")]

    Chain --> Feed
    Feed --> Adapters
    Adapters --> DB
    Adapters --> Router
    Adapters --> TriggerEval
    Adapters --> ArbDet
    Router --> Risk
    TriggerEval --> Risk
    ArbDet --> Risk
    Risk --> TxSim --> Signer --> Chain
    TxSim --> DB
```

---

## 3. Clean Architecture Ports & Environment Modes

| Port (`application/ports/`) | Local Devnet (Yaci DevKit) Adapter | Preprod / Mainnet (Demeter) Adapter |
|---|---|---|
| **`ChainStreamPort`** | Yaci Store polling + local node tx submission | Demeter Blockfrost + Ogmios (chain-sync / `evalTx` / submit) + Kupo (UTxO index) |
| **`DexAdapterPort`** | Estuary AMM pools (`pools-swaps.md`) + seeded synthetic secondary pools (to test cross-DEX routing & arb deterministically on Devnet!) | Estuary AMM + Minswap / WingRiders / SundaeSwap / Splash pool decoders & order builders |
| **`OracleAdapterPort`** | Local mock CIP-31 oracle UTxO controlled by devnet test harness | Charli3 / Orcfax CIP-31 reference input readers |
| **`LendingAdapterPort`** | Estuary P2P Loans + mock variable-rate lending market on Yaci DevKit | Estuary P2P / Phase 2 LP-Lending + Liqwid market reader/builder |
| **`SolverSignerPort`** | Ephemeral Yaci-funded hot wallet key | KMS / hardware-backed hot wallet with strict per-tx & daily spend caps + automated sweep to cold `EstuarySettings.treasury` |

> **Deterministic Devnet Testing**: Because external Cardano DEXs (Minswap/WingRiders/Liqwid) do not run inside an ephemeral local Yaci DevKit, Phase 1 seeds **two or more local Estuary AMM pools** (with intentional price skew / different fee tiers) and a **mock CIP-31 oracle UTxO** on Yaci DevKit. This lets the entire `#8` routing, cross-DEX arb, and `#2` stop-loss/collateral-swap execution pipeline run **real Plutus v3 integration tests end-to-end** on every `just test-integration`.

---

## 4. Core Engine Algorithms & Safety Rules

### 4.1 Multi-DEX Route Optimizer (`Router`)
- Uses exact `bigint` arithmetic (`ARCH-I1`) over each candidate pool's reserves `(R_a, R_b)`, `fee_bps`, and flat `batcher_fee_lovelace`.
- Evaluates direct single-pool routes and optional 2-pool split routes (Phase 1 supports direct best-pool selection + 2-way split across same pair; multi-hop `A -> ADA -> B` supported where intermediate ADA pool exists).
- Ranks routes strictly by **net output received after swap fee + batcher fee + estimated Cardano tx fee** (`net_out`), rejecting any route where `net_out < min_output_amount`.

### 4.2 Intent Solver Loop (`#2` Execution)
1. Subscribes to `Open` intents in `smart_intents` (projected by the slot-aware indexer).
2. Evaluates `trigger` (`Immediate`, `TimeAfter`, `PriceBelow`, `PriceAbove`) against the latest oracle UTxO snapshot and current ledger slot.
3. Computes optimal execution route via `Router` and verifies:
   - `net_recipient_out >= intent.min_output_amount`
   - `protocol_fee_out >= expected_fee`
   - `solver_compensation <= intent.max_solver_fee_lovelace` and covers `tx_fee + batcher_fees + min_solver_margin`.
4. Acquires a PostgreSQL advisory/row lease (`execution_jobs.status = 'CLAIMED'`) to prevent duplicate submissions across workers.
5. Builds the transaction via `off-chain/`, runs **pre-submit script evaluation (`evalTx`)**, and submits only on zero-error evaluation.

### 4.3 Liquidation & Cross-DEX Arbitrage Loop (`#8` Execution)
1. **Cross-DEX Arbitrage**: Compares marginal spot prices across pools for identical pairs `(asset_a, asset_b)`. Solves closed-form optimal trade size $\Delta x^*$ maximizing `net_return - (tx_fee + sum(batcher_fees))`. Triggers only when `expected_net_profit_lovelace >= config.min_arb_profit_lovelace`.
2. **Liquidation Hunting & LP Unwinding**:
   - Monitors active loans (`Health Factor < 1.0` for oracle-backed / Phase 2 LP-Token loans, or `now > deadline_ms` for matured P2P loans).
   - For **Phase 2 LP-Token Collateral (`#3`)**: atomically (or via tracked two-step settlement if external DEX requires batching) seizes defaulted LP tokens, calculates redemption `(out_a, out_b)` from the underlying DEX pool, swaps non-debt leg via `Router`, repays the lending pool, and routes the liquidation bonus split to the solver/treasury.
   - Enforces `max_slippage_bps` and checks DEX liquidity depth before seizing collateral so the solver never incurs bad debt.

### 4.4 Risk Guard, Circuit Breakers & Wallet Hygiene
- **Protocol Pause Respect**: Halts all `#2` intent executions and new `#8` arb submissions immediately when `protocol_settings_state.pause_protocol == true` (while still permitting `RefundExpired` cleanups and pause-exempt matured loan settlements if configured).
- **Operator Kill Switch**: Environment/DB flag (`engine_paused`) halts submissions without requiring an on-chain governance tx.
- **Hot Wallet Caps**:
  - `MAX_TX_CAPITAL_LOVELACE`: hard ceiling on solver capital risked in any single transaction.
  - `MAX_CONSECUTIVE_FAILURES`: trips circuit breaker after $N$ (default `5`) consecutive failed `evalTx` or on-chain rejections.
  - **Cold Treasury Sweep**: When solver hot-wallet profit exceeds `SWEEP_THRESHOLD_LOVELACE`, emits an alert or sweep tx transferring realized profit to the cold `EstuarySettings.treasury` address.

---

## 5. PostgreSQL Tables (Engine & Smart Actions Extensions)

Added to the core schema in [`architecture.md`](architecture.md) §6:

| Table | Purpose | Key Columns |
|---|---|---|
| `dex_pool_snapshots` | Normalized multi-DEX pool reserves for routing & arb scanning | `id`, `dex_name`, `pool_id`, `asset_a`, `asset_b`, `reserve_a` (`NUMERIC(38,0)`), `reserve_b` (`NUMERIC(38,0)`), `fee_bps`, `batcher_fee_lovelace` (`NUMERIC(38,0)`), `utxo_ref`, `slot` |
| `smart_intents` | Projected `IntentEscrow` UTxOs (`OPEN` / `EXECUTED` / `CANCELLED` / `EXPIRED`) | `intent_id` (PK), `utxo_ref`, `owner_cred`, `action_kind`, `input_asset`, `input_amount` (`NUMERIC(38,0)`), `target_asset`, `min_output_amount` (`NUMERIC(38,0)`), `trigger_json` (`JSONB`), `expires_at_ms`, `status`, `slot` |
| `execution_jobs` | Idempotent solver/liquidation/arb execution queue & lease log | `job_id` (PK), `job_type` (`INTENT` / `ARB` / `LIQUIDATION`), `target_ref`, `status` (`CLAIMED` / `SIMULATED` / `SUBMITTED` / `CONFIRMED` / `FAILED`), `tx_hash`, `expected_profit_lovelace` (`NUMERIC(38,0)`), `error_code`, `created_at` |
| `solver_pnl_ledger` | Realized PnL, fees paid, and treasury revenue accounting | `id`, `job_id`, `tx_hash`, `strategy` (`SMART_ACTION` / `ARB` / `LIQUIDATION`), `gross_revenue_lovelace` (`NUMERIC(38,0)`), `tx_and_batcher_fees_lovelace` (`NUMERIC(38,0)`), `net_pnl_lovelace` (`NUMERIC(38,0)`), `slot`, `confirmed_at` |

---

## 6. Traceable Clauses

### Invariants
- **`E-I1` (Exact Integer Routing Math)**: All reserve, quote, arbitrage size, and profit calculations use exact `bigint` / `NUMERIC(38,0)` arithmetic (`ARCH-I1`).
- **`E-I2` (Net-Profitability Gate)**: Arb and liquidation jobs MUST NOT submit unless `simulated_net_profit >= min_profit_lovelace` after accounting for Cardano tx fees and all DEX batcher fees.
- **`E-I3` (Pre-Submit Simulation Gate)**: Every engine-submitted transaction MUST pass local/Ogmios script evaluation (`evalTx`) before broadcast.
- **`E-I4` (Single-Flight Job Lease)**: At most one active `CLAIMED`/`SUBMITTED` `execution_jobs` record may target the same UTxO (`target_ref`) at any time.
- **`E-I5` (Hot-Wallet Isolation)**: User funds in `#2` intents never enter the solver hot wallet without on-chain `IntentEscrow` output enforcement (`A-I2`); hot wallet exposure is strictly bounded by `MAX_TX_CAPITAL_LOVELACE`.

### Completeness
- **`E-C1`**: Given two local Yaci DevKit pools with a profitable price discrepancy exceeding fees, the engine detects and executes the arbitrage and logs positive `net_pnl_lovelace` in `solver_pnl_ledger`.
- **`E-C2`**: Given an open `IntentEscrow` UTxO whose trigger holds and a feasible DEX route exists, the solver executes the intent within one polling/block cycle.
- **`E-C3`**: Given a defaulted/underwater loan with sufficient DEX liquidity, the liquidation loop settles the debt and unwraps collateral cleanly.

### Robustness / Threat Model
- **`E-R1` (UTxO Contention / Stale Snapshot)**: If a target pool or intent UTxO is spent by another participant before confirmation, `evalTx` or mempool submission fails safely, releases the job lease, and refreshes from the indexer without double-spending solver capital.
- **`E-R2` (Batcher Fee Erosion)**: Micro-arbs or small intents whose gross spread is smaller than flat batcher + tx fees are rejected before tx construction (`E-I2`).
- **`E-R3` (Chain Rollback Consistency)**: `dex_pool_snapshots`, `smart_intents`, and `solver_pnl_ledger` participate in the slot-atomic rollback projector (`ARCH-I2`) so orphaned executions are reverted cleanly.
- **`E-R4` (Runaway Failure Drain)**: Consecutive failures trip `MAX_CONSECUTIVE_FAILURES` circuit breaker, halting further submissions until operator inspection.
- **`E-R5` (Oracle Staleness)**: Engine refuses to trigger price-based intents or liquidations when oracle age exceeds configured freshness TTL.
- **`E-R6` (Paused Protocol Respect)**: Engine respects `EstuarySettings.pause_protocol == true` and operator kill switch before every submission.

---

## 7. Out of Scope (Phase 1)

- Private mempool / block-builder MEV auctions (Cardano uses public FIFO mempools).
- Multi-protocol B2B SaaS tenant isolation / SLA billing (can wrap `modules/engine` in Phase 4 once Estuary's own `#2 + #3 + #8` loop is proven).
