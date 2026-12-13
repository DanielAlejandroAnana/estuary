# Smart Actions & Intent Composer Specification (Strategy #2)

> Status: **Phase 1 Spec (Merged with 2 + 3 + 8 Stack)**
> Target Phase: **Phase 1 (Yaci DevKit → Demeter Preprod)**
> Paired Engine: [`execution-engine.md`](execution-engine.md) (Strategy #8)

## 1. Overview

Estuary's **Smart Actions Composer** turns fragile multi-transaction Cardano DeFi workflows (4–5 manual signatures across DEXs and lending protocols) into a **single non-custodial user signature** by locking an **Intent UTxO** on-chain.

Supported Phase 1 Smart Actions:
1. **Collateral Swap**: Swap one collateral asset for another (e.g., volatile `ADA` → stable `USDM`) while preserving or updating a debt position.
2. **Automated Stop-Loss / Auto-Repay**: Monitor an active loan's LTV / oracle price and automatically swap collateral to repay debt before hitting the lending protocol's liquidation threshold.
3. **One-Click Refinancing**: Shift debt between lending markets or rate structures (e.g., variable-rate pool → fixed-rate P2P loan) in a single composed execution flow.
4. **Composed Multi-DEX Swap Intent**: Execute a slippage-protected swap routed across the best available Cardano DEX liquidity (Estuary AMM + external adapters via `#8`).

> **Non-custodial guarantee**: Users never hand over private keys or unbounded spending authority. Each `IntentEscrow` UTxO encodes exact execution constraints (`min_output_amount`, `trigger_condition`, `expires_at_ms`, `max_solver_fee_lovelace`) enforced on-chain by Plutus v3, and the owner can **always `Cancel`** immediately—even if `EstuarySettings.pause_protocol == True` (`S-I3`).

---

## 2. State Machine

```mermaid
stateDiagram-v2
    [*] --> Open : CreateIntent (User locks input asset + Intent Thread NFT)
    Open --> Executed : Execute (Solver fulfills output >= min_out + trigger met; burns Thread NFT)
    Open --> Cancelled : Cancel (Owner reclaims input asset anytime; burns Thread NFT)
    Open --> Expired : RefundExpired (Anyone refunds input asset to owner after expires_at_ms; burns Thread NFT)
```

---

## 3. Actors & Assets

| Actor | Role |
|---|---|
| **User (Intent Owner)** | Signs one transaction (`CreateIntent`) locking input funds and execution rules, or signs `Cancel` at any time before execution. |
| **Solver / Keeper (`#8`)** | Watches open `IntentEscrow` UTxOs via [`execution-engine.md`](execution-engine.md), verifies trigger conditions and best multi-DEX route, constructs and submits the `Execute` transaction, and collects `solver_fee_lovelace` (capped by `max_solver_fee_lovelace`). Any competing off-chain solver may also execute if `solver_allowlist` is open. |
| **Oracle (Read-Only)** | Provides CIP-31 reference price feed UTxOs (e.g., Charli3/Orcfax on Preprod/Mainnet; mock oracle UTxO on Yaci DevKit) for conditional triggers (`PriceBelow` / `PriceAbove`). |
| **Protocol Treasury** | Receives `composer_fee_bps` (`0.1%–0.3%`, bounded by `EstuarySettings`) upon successful `Execute`. |

**Assets**:
- **Intent Thread NFT**: `(intent_policy, intent_name)` — one-shot NFT minted `+1` using `seed_utxo` on `CreateIntent`, stored inside the `IntentEscrow` UTxO, and burned `-1` on `Execute`, `Cancel`, or `RefundExpired`.
- **Locked Input Asset**: `(input_asset, input_amount)` locked in the `IntentEscrow` UTxO plus `reserved_ada` (min-UTxO ADA + `max_solver_fee_lovelace` budget).

---

## 4. Validators

### 4.1 `intent_escrow` (Spending Validator) & `intent_nft` (Minting Policy)

**Parameters**:
- `settings_policy: PolicyId`
- `settings_token_name: AssetName`
- `intent_policy: PolicyId`

**`IntentDatum` (Inline CIP-32)**:
```aiken
pub type ActionKind {
  CollateralSwap
  StopLossRepay
  Refinance
  ComposedSwap
}

pub type TriggerCondition {
  /// Executable immediately once routed profitably.
  Immediate
  /// Executable only when referenced oracle price <= trigger_price_num / trigger_price_denom.
  PriceBelow {
    oracle_nft: AssetClass,
    trigger_price_num: Int,
    trigger_price_denom: Int,
  }
  /// Executable only when referenced oracle price >= trigger_price_num / trigger_price_denom.
  PriceAbove {
    oracle_nft: AssetClass,
    trigger_price_num: Int,
    trigger_price_denom: Int,
  }
  /// Executable only once tx_lower_bound >= execute_after_ms.
  TimeAfter { execute_after_ms: Int }
}

pub type IntentDatum {
  owner_cred: Credential,
  /// Final recipient of the target asset (user wallet or target loan/vault script address).
  recipient: Address,
  /// Required inline datum hash/tag on recipient output (None for wallet, Some(tag) for loan repay/vault).
  recipient_datum_tag: Option<ByteArray>,
  action_kind: ActionKind,
  input_asset: AssetClass,
  input_amount: Int,
  target_asset: AssetClass,
  /// Minimum net output delivered to `recipient` after all DEX, batcher, and protocol fees.
  min_output_amount: Int,
  trigger: TriggerCondition,
  /// Maximum solver execution tip in Lovelace (paid from locked ADA budget; remainder returned to owner).
  max_solver_fee_lovelace: Int,
  /// Snapshot of composer fee in bps at creation (<= EstuarySettings.composer_fee_bps).
  protocol_fee_bps: Int,
  /// POSIX ms after which Execute is forbidden and RefundExpired is allowed.
  expires_at_ms: Int,
  thread_name: AssetName,
}
```

**`IntentRedeemer`**:
```aiken
pub type IntentRedeemer {
  Execute {
    recipient_out_ix: Int,
    treasury_out_ix: Option<Int>,
    oracle_ref_ix: Option<Int>,
  }
  Cancel
  RefundExpired { owner_out_ix: Int }
}
```

### 4.2 Validation Rules

Follows [`contracts-library/docs/ARCHITECTURE.md`](../../contracts-library/docs/ARCHITECTURE.md) §1.1 (local UTxO assertions only—never asserts global transaction shape so solvers can compose DEX swaps, lending repayments, and multiple intents in one transaction):

1. **`CreateIntent` (`intent_nft` minting policy)**:
   - Requires `EstuarySettings` CIP-31 reference input with `pause_protocol == False`.
   - Consumes `seed_utxo` to mint **exactly `+1`** `thread_name` under `intent_policy`.
   - Output at `intent_escrow` holds `+1` `thread_name`, `input_amount > 0`, `min_output_amount > 0`, `protocol_fee_bps <= settings.composer_fee_bps`, `max_solver_fee_lovelace >= 0`, and `expires_at_ms > tx_upper_bound`.

2. **`Execute { recipient_out_ix, treasury_out_ix, oracle_ref_ix }`**:
   - Requires `EstuarySettings` reference input with `pause_protocol == False`.
   - Requires finite `tx_upper_bound <= expires_at_ms`.
   - Burns **exactly `-1` `thread_name`** under `intent_policy`.
   - **Trigger Check**:
     - `Immediate`: passes unconditionally.
     - `TimeAfter { execute_after_ms }`: requires `tx_lower_bound >= execute_after_ms`.
     - `PriceBelow` / `PriceAbove`: requires `reference_inputs[oracle_ref_ix]` carries pinned `oracle_nft`, oracle datum is fresh (`tx_upper_bound <= oracle.valid_until_ms`), and cross-multiplied price inequality holds without division (`oracle.price_num * trigger_price_denom <= trigger_price_num * oracle.price_denom` for `PriceBelow`, symmetric for `PriceAbove`).
   - **Recipient Delivery & Double-Satisfaction Guard**:
     - `outputs[recipient_out_ix]` goes to `recipient`, contains at least `(target_asset, min_output_amount)`, and attaches inline datum tagged with `own_input_ref` (and `recipient_datum_tag` if `Some`), ensuring one output can never satisfy two intents in the same transaction.
   - **Protocol Fee Check**:
     - Computes `expected_fee = (min_output_amount * protocol_fee_bps) / 10_000` (floor division).
     - If `expected_fee > 0`, requires `outputs[treasury_out_ix]` pays at least `(target_asset, expected_fee)` to `settings.treasury` tagged with `own_input_ref`.

3. **`Cancel`**:
   - **Pause-exempt** (`S-I3`).
   - Authorized by `owner_cred`.
   - Burns **exactly `-1` `thread_name`** under `intent_policy`.

4. **`RefundExpired { owner_out_ix }`**:
   - **Pause-exempt** (`S-I3`) and permissionless (allows keepers or the owner to clean up expired UTxOs).
   - Requires `tx_lower_bound > expires_at_ms`.
   - Burns **exactly `-1` `thread_name`** under `intent_policy`.
   - `outputs[owner_out_ix]` returns the full locked `(input_asset, input_amount)` + unused Lovelace budget (minus tx fee cap if executed by keeper) to `owner_cred` tagged with `own_input_ref`.

---

## 5. End-to-End Flow

```mermaid
sequenceDiagram
    participant U as User Wallet (CIP-30)
    participant API as Estuary API (intents module)
    participant Chain as Cardano (Yaci / Demeter Preprod)
    participant Engine as Execution Engine (#8 Solver)

    U->>API: GET /api/v1/intents/quote (action, input, target, slippage)
    API->>Engine: Query best multi-DEX route + fee estimate
    Engine-->>U: Route preview, expectedOut, minOut, protocolFee, solverFeeCap
    U->>API: POST /api/v1/intents/tx/build (Idempotency-Key)
    API-->>U: { txHash, unsignedCbor, expiresAtSlot }
    U->>U: Single CIP-30 signTx(unsignedCbor)
    U->>API: POST /api/v1/tx/submit (Idempotency-Key)
    API->>Chain: Submit CreateIntent tx (locks IntentEscrow UTxO)
    Chain-->>Engine: Indexer streams Open Intent + Oracle/Pool updates
    Engine->>Engine: Verify trigger met + simulate composed tx (evalTx)
    Engine->>Chain: Submit Execute tx (DEX swap / loan repay -> recipient + treasury)
    Chain-->>U: Indexer projects EXECUTED status via SSE
```

---

## 6. Traceable Clauses

### Invariants
- **`A-I1` (Intent Thread Uniqueness)**: Every open `IntentEscrow` UTxO carries a unique one-shot `intent_nft` burned upon `Execute`, `Cancel`, or `RefundExpired`.
- **`A-I2` (Slippage Floor)**: `Execute` cannot succeed unless `recipient` receives at least `min_output_amount` of `target_asset`.
- **`A-I3` (Trigger Integrity)**: Conditional intents (`PriceBelow`, `PriceAbove`, `TimeAfter`) can never execute before their on-chain condition holds.
- **`A-I4` (Disjoint Expiry Window)**: `Execute` (`tx_upper <= expires_at_ms`) and `RefundExpired` (`tx_lower > expires_at_ms`) are mutually exclusive.
- **`A-I5` (Unconditional Owner Exit)**: `Cancel` succeeds at any time (even when `pause_protocol == True`), so user funds are never trapped (`S-I3`).

### Completeness
- **`A-C1`**: Any user can create an intent when unpaused and cancel it before execution.
- **`A-C2`**: Any solver can execute a valid intent once its trigger is met and `min_output_amount` + protocol fee are delivered.
- **`A-C3`**: Anyone can trigger `RefundExpired` strictly after `expires_at_ms` to return funds to the owner.

### Robustness / Threat Model
- **`A-R1` (Double Satisfaction)**: Both `recipient` and `treasury` outputs require inline datum binding `own_input_ref`, preventing one output from satisfying multiple intents in a batched transaction.
- **`A-R2` (Spoofed Oracle Injection)**: Conditional price triggers pin the exact `oracle_nft` inside `IntentDatum` and enforce `tx_upper_bound <= oracle.valid_until_ms` to reject stale or forged price feeds.
- **`A-R3` (Solver Fee Extraction)**: Solver cannot extract more than `input_amount` + `max_solver_fee_lovelace` because `min_output_amount` and `expected_fee` are verified strictly on-chain.
- **`A-R4` (Premature Execution / Front-Running)**: Price and time triggers are verified against deterministic on-chain oracle datums and ledger validity intervals—not off-chain solver claims.
- **`A-R5` (Expired Intent Replay)**: `Execute` requires `tx_upper_bound <= expires_at_ms` and burns the one-shot `intent_nft`.
- **`A-R6` (Paused Creation/Execution)**: `CreateIntent` and `Execute` fail when `EstuarySettings.pause_protocol == True`, while `Cancel` and `RefundExpired` stay open.
- **`A-R7` (Batcher Fee Drag)**: Multi-intent solver batching (`#8`) aggregates compatible intents into shared transactions where possible, and `quote` explicitly deducts estimated Cardano tx + batcher fees from `expectedOut` so users never lock uneconomical micro-intents.

---

## 7. Out of Scope (Phase 1)

- Recursive / multi-epoch DCA schedules (Phase 1 intents are single-shot; recurring intents can be added in Phase 4 via continuation datums).
- Cross-chain bridge intents.
- LP-Token Collateral Lending intents targeting Estuary's own `#3` pools (activated in Phase 2 when `#3` launches; Phase 1 supports Estuary AMM + external lending/DEX adapters).
