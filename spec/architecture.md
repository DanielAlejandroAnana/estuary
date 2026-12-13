# Estuary System Architecture Specification

> Repository: `https://github.com/DanielAlejandroAnana/estuary`
> Status: **Phase 1 Spec (Merged with 2 + 3 + 8 Vertically Integrated Stack)**

## 1. Executive Summary & Goals

**Estuary** is a non-custodial, vertically integrated Cardano DeFi stack combining three mutually reinforcing layers (**Strategies #2 + #3 + #8**) on top of base AMM Liquidity Pools, P2P Loans, and Dual-Layer Staking:
- **Strategy #8 — Multi-DEX Routing, Monitoring & Liquidation Engine ([`execution-engine.md`](execution-engine.md))**: In-house off-chain routing, solver, arbitrage, and liquidation engine spanning Estuary AMM pools and external Cardano DEXs/lending markets.
- **Strategy #2 — One-Click Smart Actions & Intent Composer ([`smart-actions.md`](smart-actions.md))**: Single-signature on-chain `IntentEscrow` for collateral swaps, automated stop-loss/auto-repay, refinancing, and composed multi-DEX swaps powered by `#8`.
- **Strategy #3 — LP-Token Collateral Lending ([`p2p-loans.md`](p2p-loans.md))**: Unlocks idle capital inside Cardano DEX LP tokens as borrowable collateral, protected against bad debt by `#8`'s automated DEX LP-unwrap liquidation and `#2`'s stop-loss composer.
- **Core Primitives**: Base CP-AMM **Liquidity Pools & Swaps** ([`pools-swaps.md`](pools-swaps.md)), **P2P Loans**, and **Staking** (Native ADA liquid delegation + LP/Token Staking Vaults in [`staking.md`](staking.md)).

- **Minimum Goal**: A deployed, working end-to-end application on **Cardano Preprod** powered by **Demeter API** (`CARDANO_NETWORK=preprod`), sequenced **Phase 1 (`#8` + `#2` + Base AMM/Settings) → Phase 2 (`#3` LP-Token Lending + P2P Loans + Staking)** and preceded by full verification on a local **Yaci DevKit** devnet.
- **Architectural Style**: A **Clean Modular Monolith** with strict vertical domain boundaries, **CQRS**, **Dependency Injection (DI)**, and **Idempotency**—designed to scale horizontally (e.g., splitting out the Chain Indexer and `#8` Execution Engine workers) and support future **Desktop (Tauri)** and **Mobile (Expo / React Native)** clients via shared TypeScript contracts and OpenAPI.

---

## 2. Locked-In Technology Stack (Consumption Matrix)

| Layer | Choice | Key Packages / Tools | Rationale |
|---|---|---|---|
| **On-chain** | **Aiken** (Plutus v3) | `aiken v1.1.24`, `aiken-lang/stdlib v4.0.0`, `input-output-hk/contracts-library-aiken` | Native language of `contracts-library`; compiles to CIP-57 `blueprint/plutus.json`. |
| **Off-chain Tx Builders** | **TypeScript + MeshJS** | `@meshsdk/core`, `@contracts-library/meshjs` | Official v1 off-chain SDK of `contracts-library`; consumes `blueprint/plutus.json` and exports pure tx-building primitives. |
| **Backend API & Indexer** | **NestJS** (Node.js 22+ TS) | `@nestjs/core`, `@nestjs/cqrs`, `@nestjs/swagger`, `zod` | Native constructor DI, built-in Command/Query/Event buses, modular isolation, interceptor-based Idempotency, and OpenAPI 3.1 generation for multi-client SDKs. |
| **Database & ORM** | **PostgreSQL + Drizzle ORM** | `drizzle-orm`, `postgres` / `pg`, `drizzle-kit` | ACID transactions for slot-atomic block ingestion and chain rollbacks; `JSONB` for raw Plutus datums & multi-asset maps; `NUMERIC(38,0)` for exact Lovelace/token quantities. |
| **Frontend (Web)** | **React + Vite + TypeScript** | Tailwind CSS, TanStack Query, CIP-30 Wallet Adapter | Minimal, fast, responsive UI. Non-custodial signing via browser wallets (Lace, Eternl, Vespr, or headless test wallet in E2E). |
| **Local Devnet** | **Yaci DevKit** | `@bloxbean/yaci-devkit@0.12` | Instant local node, Yaci Store Blockfrost-compatible indexer, and test faucet. |
| **Preprod Infra** | **Demeter** | Blockfrost-compatible API (and optional Ogmios/Kupo) via `DEMETER_API_KEY` | Zero-ops hosted Preprod connectivity wired via the `.env` seam. |

---

## 3. Monorepo & Clean Modular Monolith Layout

Preserves all `cardano-init` **Golden Rules**:
1. `blueprint/plutus.json` is the strict on-chain → off-chain contract (never import Aiken files into TS).
2. `.env` is the network/provider seam (`INDEXER_URL` set = local devnet; blank = Demeter `DEMETER_API_KEY`).
3. Every component exposes `build`, `test`, and `clean` in its `Justfile`.

```text
estuary/
├── Justfile                         # Top-level orchestration (build, test, clean)
├── .env                             # Shared network & endpoint seam (devnet <-> preprod)
├── spec/                            # Human-readable protocol & architecture specs
├── blueprint/
│   └── plutus.json                  # Compiled CIP-57 Plutus blueprint (build artifact)
├── on-chain/                        # Aiken validators + unit/fuzz tests
│   ├── aiken.toml
│   ├── lib/                         # Shared helpers, Settings reader, Oracle reader, AMM math, Intent/Loan/Stake types
│   └── validators/                  # pool.ak, lp_mint.ak, intent_escrow.ak, intent_nft.ak, loan.ak, loan_receipt.ak, staking.ak
├── off-chain/                       # Pure MeshJS tx builders + blueprint loader + @contracts-library/meshjs
│   ├── src/
│   │   ├── settings/                # ProtocolSettings wrappers
│   │   ├── pools/                   # CreatePool, Deposit, Withdraw, Swap tx builders
│   │   ├── intents/                 # Strategy #2 CreateIntent, Execute, Cancel, RefundExpired builders
│   │   ├── loans/                   # P2P & Strategy #3 LP-Collateral Loan builders
│   │   └── staking/                 # Native delegation cert + LP Vault Stake/Claim/Unstake builders
├── devnet/                          # Yaci DevKit lifecycle & smoke tests
├── packages/
│   └── shared/                      # Shared Zod schemas, DTO types, numeric string helpers, API client types
└── apps/
    ├── api/                         # NestJS Modular Monolith (Clean Arch + CQRS + DI + Idempotency)
    │   └── src/
    │       ├── core/                # Config, DrizzleModule, CQRS, IdempotencyInterceptor, Ports, Errors
    │       ├── indexer/             # Slot-aware Chain Sync & Rollback Projector (Blockfrost/Yaci/Kupo port)
    │       └── modules/
    │           ├── settings/        # domain/ -> application/{commands,queries,ports}/ -> infrastructure/ -> presentation/
    │           ├── pools/           # Liquidity pool projections & deposit/withdraw/create tx commands
    │           ├── swaps/           # Quote calculation (AMM math) & swap tx commands
    │           ├── intents/         # Strategy #2 Smart Actions quotes, IntentEscrow projections & build/cancel commands
    │           ├── engine/          # Strategy #8 Multi-DEX Router, Intent Solver, Loan Monitor & Liq/Arb Worker
    │           ├── loans/           # P2P & Phase 2 LP-Token Lending projections & lifecycle commands
    │           ├── staking/         # ADA pool list/delegation + LP Vault projections & commands
    │           └── tx/              # Signed CBOR relay, pending tx tracking, and SSE status stream
    └── web/                         # Minimal Responsive Web UI (React + Vite + Tailwind + CIP-30)
```

### System Architecture Diagram

```mermaid
flowchart TB
    subgraph Clients["Clients (Non-Custodial Signers)"]
        Web["Minimal Responsive Web UI (React + Vite + CIP-30)"]
        Future["Future Mobile (Expo) / Desktop (Tauri)"]
    end

    subgraph Monolith["Estuary NestJS Modular Monolith (apps/api)"]
        GW["REST + OpenAPI 3.1 + SSE Controllers"]
        Idemp["IdempotencyInterceptor (Idempotency-Key + SHA-256 Hash)"]

        subgraph CQRS["@nestjs/cqrs"]
            CmdBus["CommandBus (Build Unsigned Tx CBOR / Relay Signed Tx)"]
            QryBus["QueryBus (Quotes, Pools, Loans, Stakes, Tx Status)"]
        end

        subgraph Modules["Clean Architecture Domain Modules (DI Ports & Adapters)"]
            ModSettings["Settings"]
            ModPools["Pools & Swaps"]
            ModIntents["Smart Actions (#2 Composer)"]
            ModEngine["Execution Engine (#8 Router / Solver / Liq)"]
            ModLoans["P2P & LP Loans (#3)"]
            ModStaking["Staking"]
            ModTx["Tx Relay"]
        end

        Indexer["Slot-Aware Chain Indexer & Rollback Projector"]
    end

    subgraph Shared["Contract & SDK Seam"]
        OffChain["off-chain/ (@meshsdk/core + @contracts-library/meshjs)"]
        BP["blueprint/plutus.json (CIP-57)"]
    end

    DB[("PostgreSQL + Drizzle ORM\n(Read Models, JSONB Datums, Idempotency Keys, Pending Txs, Slot Log)")]

    subgraph Chain["Cardano Network (.env Seam)"]
        Yaci["Local: Yaci DevKit (Yaci Store + Node)"]
        Demeter["Preprod: Demeter API (Blockfrost / Ogmios+Kupo)"]
    end

    Web --> GW
    Future -.-> GW
    GW --> Idemp --> CmdBus
    GW --> QryBus
    CmdBus --> Modules
    QryBus --> Modules
    Modules --> OffChain
    OffChain --> BP
    Modules --> DB
    Indexer --> DB
    Indexer --> Chain
    OffChain --> Chain
    Web -- "Sign via CIP-30" --> Web
    Web -- "Submit Signed CBOR (or wallet submit)" --> GW
```

### Clean Architecture Layer Rules per Module

Every domain module under `apps/api/src/modules/<name>/` enforces inward-only dependencies:
1. **`domain/`**: Pure TypeScript entities, value objects (`AssetId`, `BigIntAmount`, `SlippageBps`), and domain invariants. **Zero NestJS, Drizzle, or HTTP imports.**
2. **`application/`**: CQRS `Commands`, `Queries`, `Handlers`, and `Ports` (abstract classes / InjectionTokens for repositories and `off-chain/` tx builders).
3. **`infrastructure/`**: Drizzle PostgreSQL repository implementations and MeshJS `off-chain/` adapter implementations bound via NestJS DI providers.
4. **`presentation/`**: REST controllers (`@Controller`), Swagger decorators, request validation pipes, and SSE endpoints.

---

## 4. CQRS & Non-Custodial Transaction Lifecycle

Cardano's eUTxO model maps cleanly to **CQRS**:

- **Command Side (Write / Build)**:
  1. Client sends `POST /api/v1/<module>/tx/build` with `Idempotency-Key` header, wallet `changeAddress` / `usedAddresses`, and domain parameters.
  2. NestJS `CommandBus` invokes the module's handler, checks protocol state (e.g., `pause_protocol` from `Settings` projection), selects UTxOs via `ChainProviderPort`, and delegates to `off-chain/` MeshJS builders.
  3. Backend persists a `pending_txs` row (`tx_hash`, `module`, `action`, `wallet_address`, `expires_at_slot`, `status = 'BUILT'`) and returns `{ txHash, unsignedCbor, feeLovelace, expiresAtSlot }`.
  4. **Private keys never leave the user's device.** The client signs via CIP-30 (`wallet.signTx(unsignedCbor, true)`).
  5. Client submits via `POST /api/v1/tx/submit` (preferred: transitions `pending_txs` to `'SUBMITTED'` and broadcasts via Yaci/Demeter) or directly via `wallet.submitTx`.
- **Query Side (Read / Projections)**:
  - All `GET` endpoints query PostgreSQL read tables via `QueryBus` (pool reserves, APY/quotes, open/active P2P loans, staking positions, tx status).
  - The `Indexer` polls/streams blocks from the active Cardano provider, decodes inline CIP-32 datums, emits internal NestJS domain events (`@nestjs/cqrs` `EventBus`), updates read models, and promotes matching `pending_txs` to `'CONFIRMED'`.

---

## 5. Idempotency Specification (`ARCH-IDEMP`)

All state-mutating HTTP endpoints (`POST /api/v1/*/tx/build`, `POST /api/v1/tx/submit`) require an **`Idempotency-Key`** header (opaque string, 1–128 ASCII chars, e.g., UUIDv4).

### Enforcement Pipeline (`IdempotencyInterceptor`)

1. **Key Scope**: Uniquely keyed by `(idempotency_key, route, wallet_address)` in PostgreSQL table `idempotency_keys`, paired with `request_hash = sha256(canonicalJson(body))`.
2. **State Machine**:
   - **Row absent**: Insert `(key, route, wallet_address, request_hash, status = 'IN_PROGRESS', expires_at)` inside a short DB transaction. Execute handler:
     - On `2xx` (or deterministic `4xx` domain rejection): update row to `status = 'COMPLETED'`, storing `response_status` and `response_body`.
     - On unexpected `5xx` / transient provider timeout: delete the `IN_PROGRESS` row so the client can safely retry with the same `Idempotency-Key`.
   - **Row exists with `status = 'IN_PROGRESS'`**: Return `409 Conflict` (`code: "IDEMPOTENCY_IN_PROGRESS"`) with `Retry-After: 2`.
   - **Row exists with `request_hash != current_hash`**: Return `422 Unprocessable Entity` (`code: "IDEMPOTENCY_PAYLOAD_MISMATCH"`).
   - **Row exists with `status = 'COMPLETED'` and matching `request_hash`**: Return stored `response_status` and `response_body` with HTTP header `Idempotency-Replayed: true`.
3. **TTL & UTxO Staleness**:
   - Build keys expire after **24 hours**; submit keys expire after **7 days** (purged by scheduled cleanup).
   - If a replayed `tx/build` response's `expiresAtSlot` is already in the past, include `stale: true` metadata so the client knows to request a fresh key/build if not yet signed.

---

## 6. PostgreSQL + Drizzle Data Model & Rollback Strategy

### Core Tables

| Table | Purpose | Key Columns |
|---|---|---|
| `indexer_checkpoints` | Tracks highest indexed slot & block hash | `network`, `slot` (`BIGINT`), `block_hash`, `block_height`, `updated_at` |
| `utxo_events` | Append-only slot-tagged ledger audit log for deterministic rollbacks | `id`, `slot`, `block_hash`, `tx_hash`, `event_type`, `payload` (`JSONB`) |
| `idempotency_keys` | HTTP command idempotency store | `idempotency_key`, `route`, `wallet_address`, `request_hash`, `status`, `response_status`, `response_body` (`JSONB`), `expires_at` |
| `pending_txs` | Optimistic client tx lifecycle (`BUILT` → `SUBMITTED` → `CONFIRMED` / `EXPIRED`) | `tx_hash` (PK), `module`, `action`, `wallet_address`, `status`, `expires_at_slot`, `metadata` (`JSONB`), `created_at` |
| `protocol_settings_state` | Current & pending `EstuarySettings` snapshot | `utxo_ref`, `pause_protocol`, `default_swap_fee_bps`, `protocol_fee_share_bps`, `composer_fee_bps`, `loan_origination_fee_bps`, `treasury_cred`, `next_settings` (`JSONB`), `next_apply_ms`, `slot` |
| `pools` | Active AMM pool projections | `pool_id` (NFT unit, PK), `asset_a`, `asset_b`, `reserve_a` (`NUMERIC(38,0)`), `reserve_b` (`NUMERIC(38,0)`), `total_lp_shares` (`NUMERIC(38,0)`), `fee_bps`, `utxo_ref`, `slot` |
| `swap_events` | Historical swaps for charts & volume analytics | `id`, `pool_id`, `tx_hash`, `direction`, `amount_in` (`NUMERIC(38,0)`), `amount_out` (`NUMERIC(38,0)`), `fee_amount` (`NUMERIC(38,0)`), `slot`, `timestamp` |
| `dex_pool_snapshots` | Normalized multi-DEX pool reserves (`#8` Router & Arb scanner) | `id`, `dex_name`, `pool_id`, `asset_a`, `asset_b`, `reserve_a` (`NUMERIC(38,0)`), `reserve_b` (`NUMERIC(38,0)`), `fee_bps`, `batcher_fee_lovelace` (`NUMERIC(38,0)`), `utxo_ref`, `slot` |
| `smart_intents` | Strategy `#2` `IntentEscrow` UTxO projections (`OPEN`/`EXECUTED`/`CANCELLED`/`EXPIRED`) | `intent_id` (PK), `utxo_ref`, `owner_cred`, `action_kind`, `input_asset`, `input_amount` (`NUMERIC(38,0)`), `target_asset`, `min_output_amount` (`NUMERIC(38,0)`), `trigger_json` (`JSONB`), `expires_at_ms`, `status`, `slot` |
| `execution_jobs` | Strategy `#8` idempotent solver/arb/liquidation lease queue | `job_id` (PK), `job_type`, `target_ref`, `status`, `tx_hash`, `expected_profit_lovelace` (`NUMERIC(38,0)`), `error_code`, `created_at` |
| `solver_pnl_ledger` | Strategy `#8` & `#2` realized fee/arb/liquidation PnL accounting | `id`, `job_id`, `tx_hash`, `strategy`, `gross_revenue_lovelace` (`NUMERIC(38,0)`), `tx_and_batcher_fees_lovelace` (`NUMERIC(38,0)`), `net_pnl_lovelace` (`NUMERIC(38,0)`), `slot`, `confirmed_at` |
| `wallet_associations` | CIP-30 / Lace wallet ownership associations (`Phase 3`) | `bech32_address` (PK), `raw_hex_address`, `payment_key_hash`, `wallet_name`, `network_id`, `balance_lovelace` (`NUMERIC(38,0)`), `verified`, `last_nonce`, `signature_cbor`, `connected_at`, `updated_at` |
| `p2p_loans` | Open, Active, Repaid, Cancelled, Liquidated P2P & LP-Collateral (`#3`) loans + Option B2 farm enrollment | `loan_id` (PK), `utxo_ref`, `loan_mode`, `status`, `borrower_cred`, `lender_cred`, `collateral_asset`, `collateral_amount` (`NUMERIC(38,0)`), `principal_asset`, `principal_amount` (`NUMERIC(38,0)`), `interest_amount` (`NUMERIC(38,0)`), `duration_ms`, `deadline_ms`, `farm_vault_id`, `last_claimed_at_ms`, `raw_datum` (`JSONB`), `slot` |
| `farm_vaults` | `ESTUARY` incentive token farm vaults (immediate or `linear_vesting`) | `vault_id` (PK), `vault_nft`, `staked_asset`, `reward_asset`, `reward_balance` (`NUMERIC(38,0)`), `rate_num`, `rate_denom`, `vesting_duration_ms`, `utxo_ref`, `slot` |
| `staking_positions` | Standalone LP/Token Staking Vault positions & native ADA delegation cache | `position_id` (PK), `vault_id`, `owner_cred`, `staked_asset`, `staked_amount` (`NUMERIC(38,0)`), `staked_at_ms`, `last_claimed_at_ms`, `utxo_ref`, `status`, `slot` |

### Precision & Rollback Invariants

- **`ARCH-I1` (Exact Integer Arithmetic)**: Token and Lovelace quantities MUST be stored as `NUMERIC(38,0)` in PostgreSQL, manipulated as `bigint` in TypeScript, and serialized as decimal strings in JSON DTOs—never IEEE-754 `number`.
- **`ARCH-I2` (Atomic Block Ingestion & Rollbacks)**: Each block projection runs inside one PostgreSQL transaction (`BEGIN ... COMMIT`). On chain rollback to `rollback_slot`:
  1. Delete `utxo_events` with `slot > rollback_slot`.
  2. Recompute or restore affected entities from `utxo_events` at `<= rollback_slot` (or snapshot checkpoints kept for the last `k = 2160` slots / Devnet depth) and update `indexer_checkpoints.slot = rollback_slot`.
  3. Revert any `pending_txs` confirmed at `slot > rollback_slot` back to `'SUBMITTED'`.

---

## 7. Protocol Validation & Testing Pyramid

| Tier | Tooling | What It Proves | Gate |
|---|---|---|---|
| **1. Specs** | `spec/*.md` | State machines, value conservation, pause rules, threat models (`*-I*`, `*-C*`, `*-R*`). | Before validator code |
| **2. On-chain Unit & Fuzz** | `aiken check` + `aiken/fuzz` | Happy paths, adversarial exploit attempts (double satisfaction, wrong datum, paused protocol), and randomized math invariants ($k' \ge k$, rounding). | Every PR / `just test` |
| **3. Backend Unit & DB Contract** | `vitest` + NestJS `Test` + `PGlite` / Postgres | CQRS handlers with DI mock ports, quote math, `IdempotencyInterceptor` conflict/replay states, rollback projector. | Every PR / `just test` |
| **4. Devnet Integration** | `Yaci DevKit` (`just test-integration`) | Real Plutus v3 script execution, `Settings` reference input gating, min-ADA, collateral, slot progression, and Indexer → PostgreSQL projections. | Every PR / pre-merge |
| **5. End-to-End Browser** | `Playwright` + headless CIP-30 wallet | Full user journeys: connect wallet funded by Yaci faucet → build tx (`Idempotency-Key`) → sign → submit → verify UI updates from DB projections. | Before Preprod deploy |
| **6. Formal Verification (Stretch)** | `Lean 4` + `Lean-Blaster` / `Z3` | Machine-checked `Completeness`, `Soundness`, and `Robustness` proofs over compiled UPLC (`#import_uplc`) for 1 core theorem (e.g., AMM `k`-invariant or Loan repayment soundness). | Post-Preprod stretch |

---

## 8. Phased Delivery Roadmap (Local Devnet → Demeter Preprod)

### Phase 0 — Spec Consolidation & Monorepo Foundation
- Review and finalize `spec/*.md`.
- Align repository naming to `estuary` (matching `https://github.com/DanielAlejandroAnana/estuary`), add `packages/shared`, `apps/api` (NestJS + CQRS + DI + Idempotency + Drizzle/PostgreSQL), and `apps/web` (React + Vite + Tailwind + CIP-30), and keep `just build` / `just test` green.

### Phase 1 — Strategy `#8` + Strategy `#2` + Base AMM/Settings on Yaci DevKit (Low TVL, Immediate Utility & Revenue)
- **On-chain (`on-chain/`)**:
  - Wire `@contracts-library/meshjs` `EstuarySettings` (`protocol-settings.md`, including `composer_fee_bps`).
  - Implement base CP-AMM Pool + Pool NFT + LP Minting validators (`pools-swaps.md`, also providing deterministic multi-pool liquidity on local Yaci DevKit).
  - Implement **`intent_escrow` + `intent_nft`** validators (`smart-actions.md`: `CollateralSwap`, `StopLossRepay`, `Refinance`, `ComposedSwap`, CIP-31 oracle trigger check, `Cancel` / `RefundExpired` pause-exempt exits) with `aiken check` unit + `aiken/fuzz` suites.
- **Off-chain (`off-chain/`)**: MeshJS builders for `Settings`, `Pools/Swaps`, and `Smart Actions` intents + mock CIP-31 oracle harness for Yaci DevKit.
- **Backend (`apps/api/`)**: Implement `settings`, `pools`, `swaps`, `intents` (`#2`), **`engine` (`#8` Multi-DEX Router, Intent Solver, Loan Monitor, Cross-DEX Arb/Liquidation worker with `evalTx` gate & risk caps)**, `tx`, and `indexer` modules with PostgreSQL projections and `IdempotencyInterceptor`.
- **Frontend (`apps/web/`) & E2E**: Minimal responsive UI for **One-Click Smart Actions Composer** (Collateral Swap, Stop-Loss, Refinance, Best-Route Swap), Pools, and Solver Activity/PnL view + Playwright E2E suite on Yaci DevKit (testing multi-pool routing, arb execution, and conditional stop-loss execution end-to-end).

### Phase 2 (Active) — Strategy `#3` (LP-Token Collateral Lending) + Integrated B2 Farming (`ESTUARY`) + Staking
- **On-chain (`on-chain/`)**:
  - `loan_escrow` + `loan_thread` (`p2p-loans.md`) for fixed-term P2P loans and **LP-Token Collateral Lending (`#3`)** with dual CIP-31 pool + oracle valuation, `LiquidateUnderwater`, and Option B2 `ClaimFarmRewards`.
  - `estuary_token`, `staking_position`, `stake_nft`, and `reward_treasury` (`staking.md`) supporting standalone LP farming, Option B2 direct loan-collateral farming, pause-exempt `EmergencyUnstake`, and optional `contracts-library` `linear_vesting` reward schedules.
- **Off-chain / Backend / UI**: Add `loans.ts` / `staking.ts` builders, NestJS `loans` and `staking` modules, `#8` Execution Engine LP-collateral health monitor & liquidation unwinder, `farm_vaults` + `p2p_loans` + `staking_positions` PostgreSQL projections, and responsive UI tabs.

### Phase 3 (Active) — Wallet Association, Hardening & Demeter Preprod Deployment
- **Lace CIP-30 Wallet Association**: Challenge-response CIP-8 `signData` ownership verification, Bech32/balance decoding in `@estuary/shared`, `wallet_associations` persistence, Preprod `networkId === 0` mismatch guard banner, and Lace-first Web UI controls + Preprod readiness dashboard.
- **Chain Provider Seam (`ChainProviderService`)**: Live Yaci DevKit / Demeter Preprod probe (`GET /api/v1/network/status`) and signed CBOR tx relay (`POST /api/v1/tx/submit`).
- **Preprod Readiness & Deployment**:
  - Run `just -f off-chain/Justfile preprod-check` and verify/rotate `DEMETER_API_KEY` in `off-chain/.env.local` for **Cardano Preprod** (earlier probe returned `401 Unauthorized`).
  - Clear `INDEXER_URL` in `.env` (keep `CARDANO_NETWORK=preprod`) so the `.env` seam selects Demeter automatically.
  - Deploy `EstuarySettings` (`just -f off-chain/Justfile settings-init`), launch `apps/api` + PostgreSQL + `apps/web`, and test live Preprod wallet signing & submission with **Lace**.

### Phase 4 — Post-MVP Extensions
- **P2P Distributed Limit-Order Swaps**: Sovereign addresses + beacon-token discovery + `prev_input` guard per [`contracts-library/docs/order-book-distributed-swaps/exploration.md`](../../contracts-library/docs/order-book-distributed-swaps/exploration.md).
- **AMM Batcher Layer**: Optional order-queue + off-chain batcher if Preprod/Mainnet concurrency demands it.
- **Multi-Client Apps**: Expo (mobile) & Tauri (desktop) consuming `packages/shared` + OpenAPI client.
- **Formal Proofs**: Lean 4 + Lean-Blaster proofs tracing directly to `spec/` clause IDs.
