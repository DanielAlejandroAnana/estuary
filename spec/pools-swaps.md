# Liquidity Pools & Swaps Specification

> Status: **Init Spec (Pending Review)**
> Target Phase: **Phase 1 (Yaci DevKit → Preprod MVP)**

## 1. Overview

Estuary implements a non-custodial **Constant-Product Automated Market Maker (CP-AMM)** on Cardano Plutus v3:
- **MVP (Phase 1)**: Direct-to-pool UTxO execution with one-shot **Pool NFTs**, native **LP Tokens**, exact integer $x \cdot y \ge k$ math, and CIP-31 `EstuarySettings` pause checks.
- **Phase 4 Extension**: Optional **Order + Batcher** layer (for high-concurrency pairs) and **P2P Distributed Limit-Order Swaps** (sovereign addresses + beacon discovery + `prev_input` guard per [`contracts-library/docs/order-book-distributed-swaps/exploration.md`](../../contracts-library/docs/order-book-distributed-swaps/exploration.md)).

---

## 2. Actors

| Actor | Role |
|---|---|
| **Pool Creator** | Creates a new trading pair pool, deposits initial liquidity $(a_0, b_0)$, mints the unique Pool NFT and initial LP shares. |
| **Liquidity Provider (LP)** | Deposits paired reserves to mint proportional LP tokens, or burns LP tokens to withdraw proportional reserves (even when paused). |
| **Swapper** | Trades `Asset A ↔ Asset B` against pool reserves with explicit `min_out` slippage protection. |
| **Protocol Admin** | Controls `EstuarySettings.pause_protocol` (see [`protocol-settings.md`](protocol-settings.md)). |

---

## 3. Assets & Canonical Pair Ordering

To prevent duplicate asset math ambiguity, every pool orders its two assets canonically (`asset_a < asset_b` lexicographically by `(policy_id, asset_name)`, where native ADA is `("", "")`):

- **Pool NFT**: `(pool_nft_policy, pool_nft_name)` — minted `+1` exactly once per pool using a one-shot `seed_utxo` (`sha2_256` or deterministic token name from `seed_utxo`). Guarantees unique pool identity and thread continuity.
- **LP Token**: `(lp_policy, lp_asset_name)` — minted/burned by the pool's LP minting policy in lockstep with the pool spending validator.
- **Pool Reserves**:
  - `R_a`: net reserve of `asset_a` in the pool UTxO (if `asset_a` is ADA, `R_a = lovelace - min_pool_ada`, where `min_pool_ada` is tracked in `PoolDatum` so min-UTxO ADA is never confused with tradeable ADA reserves).
  - `R_b`: reserve of `asset_b` in the pool UTxO.

---

## 4. Validators

### 4.1 `pool_spend` (Spending Validator)

**Parameters**:
- `settings_policy: PolicyId`
- `settings_token_name: AssetName`
- `lp_policy: PolicyId`

**`PoolDatum` (Inline CIP-32)**:
```aiken
pub type AssetClass {
  policy_id: PolicyId,
  asset_name: AssetName,
}

pub type PoolDatum {
  pool_nft: AssetClass,
  asset_a: AssetClass,
  asset_b: AssetClass,
  /// Tracks min-UTxO ADA reserved for ledger validity (0 if neither asset is ADA,
  /// or fixed e.g. 2_000_000 lovelace excluded from R_a when asset_a == ADA).
  reserved_ada: Int,
  /// Total circulating LP shares (includes permanently locked MINIMUM_LIQUIDITY = 1_000).
  total_lp_shares: Int,
  /// Swap fee in basis points (1..1000, denom = 10_000).
  fee_bps: Int,
}
```

**`PoolRedeemer`**:
```aiken
pub type SwapDirection {
  AToB
  BToA
}

pub type PoolRedeemer {
  Swap { direction: SwapDirection, min_out: Int, out_ix: Int }
  Deposit { min_lp: Int, out_ix: Int }
  Withdraw { min_a: Int, min_b: Int, out_ix: Int }
}
```

### 4.2 Exact Integer Math & Validation Rules

Let `R_a, R_b` be input reserves and `R_a', R_b'` be output reserves at `outputs[out_ix]`:
- **Common Continuation Rules (all redeemers)**:
  1. `outputs[out_ix]` goes back to the **exact same script address** (payment credential = own script hash) carrying the **exact same `pool_nft` (`+1`)** and no extra foreign tokens.
  2. `outputs[out_ix]` inline datum preserves `pool_nft`, `asset_a`, `asset_b`, `reserved_ada`, and `fee_bps` unchanged.
  3. **No global shape assertions**: validator checks only own input, `outputs[out_ix]`, required mints under `lp_policy`, and the `EstuarySettings` reference input when required (`ARCHITECTURE.md` §1.1).

- **Rule 1 — `Swap { direction, min_out, out_ix }`**:
  - Requires `EstuarySettings` reference input with `pause_protocol == False`.
  - Requires `lp_policy` mint == `0` (no LP mint/burn during swap).
  - For `AToB`:
    - `delta_a = R_a' - R_a > 0`, `delta_b = R_b - R_b' >= min_out > 0`.
    - `effective_in = delta_a * (10_000 - fee_bps)`
    - **Constant-product inequality (no division)**:
      `(R_a * 10_000 + effective_in) * R_b' >= R_a * R_b * 10_000`
  - Symmetric for `BToA`.
  - `total_lp_shares` unchanged.

- **Rule 2 — `Deposit { min_lp, out_ix }`**:
  - Requires `EstuarySettings` reference input with `pause_protocol == False`.
  - `delta_a = R_a' - R_a > 0`, `delta_b = R_b' - R_b > 0`.
  - `L = total_lp_shares > 0`.
  - `minted_lp = min((delta_a * L) / R_a, (delta_b * L) / R_b)` (floor integer division, favoring existing LPs).
  - Requires `minted_lp >= min_lp > 0`.
  - Requires `lp_policy` mints **exactly `+minted_lp`** and output datum `total_lp_shares' == L + minted_lp`.

- **Rule 3 — `Withdraw { min_a, min_b, out_ix }`**:
  - **Pause-exempt**: allowed even if `pause_protocol == True` (`S-I3`).
  - `burned_lp > 0` burned under `lp_policy` (`mint == -burned_lp`).
  - `L = total_lp_shares`; requires `L - burned_lp >= MINIMUM_LIQUIDITY` (`1_000`) so pool reserves cannot be drained to zero / re-inflated.
  - `out_a = (burned_lp * R_a) / L`, `out_b = (burned_lp * R_b) / L` (floor division, favoring pool).
  - Requires `R_a - R_a' <= out_a` and `R_b - R_b' <= out_b`, plus `R_a - R_a' >= min_a` and `R_b - R_b' >= min_b`.
  - Output datum `total_lp_shares' == L - burned_lp`.

### 4.3 `pool_factory` / `pool_nft` & `lp_mint` (Minting Policies)

- **`pool_nft(seed_utxo)`**: Mints `+1` Pool NFT iff `seed_utxo` is spent in inputs, `EstuarySettings.pause_protocol == False`, output at `pool_spend` holds the Pool NFT, `asset_a < asset_b`, `R_a > 0`, `R_b > 0`, `isqrt(R_a * R_b) > MINIMUM_LIQUIDITY (1_000)`, `total_lp_shares == isqrt(R_a * R_b)`, and initial LP minted equals `total_lp_shares - 1_000`.
- **`lp_mint(pool_nft)`**: Mints/burns LP tokens iff the corresponding Pool UTxO carrying `pool_nft` is spent in the same transaction (delegates validation to `pool_spend`, or verified on pool creation).

---

## 5. Transactions

```mermaid
sequenceDiagram
    participant U as User Wallet (CIP-30)
    participant API as Estuary API (CQRS + Idempotency)
    participant DB as PostgreSQL (Pools Projection)
    participant Chain as Cardano (Yaci / Demeter Preprod)

    U->>API: GET /api/v1/pools & /swaps/quote
    API->>DB: Query reserves & compute exact integer quote
    DB-->>U: Quote (expectedOut, minOut, priceImpact, utxoRef)
    U->>API: POST /api/v1/swaps/tx/build (Idempotency-Key)
    API->>Chain: Fetch fresh Pool UTxO + User UTxOs
    API-->>U: { txHash, unsignedCbor, expiresAtSlot }
    U->>U: CIP-30 signTx(unsignedCbor)
    U->>API: POST /api/v1/tx/submit (Idempotency-Key)
    API->>Chain: Submit signed tx
    Chain-->>API: Indexer projects new Pool UTxO & swap_events
```

---

## 6. Traceable Clauses

### Invariants
- **`P-I1` (Pool Identity)**: Each pool has a globally unique `pool_nft` that never leaves the `pool_spend` address.
- **`P-I2` (Constant Product Monotonicity)**: Every `Swap` satisfies $(R_a' \cdot R_b') \ge R_a \cdot R_b$ with fee retained in the pool reserves.
- **`P-I3` (LP Share Conservation)**: `total_lp_shares == 1_000 + circulating_lp_supply` holds across Create, Deposit, and Withdraw.
- **`P-I4` (Minimum Liquidity Floor)**: `total_lp_shares >= 1_000`, `R_a > 0`, and `R_b > 0` always hold; a pool can never be drained to 0 reserves.
- **`P-I5` (Reserved ADA Protection)**: `reserved_ada` is never treated as swappable/withdrawable reserve.

### Completeness
- **`P-C1`**: Pool creator can initialize any canonical pair `(asset_a < asset_b)` with $a_0 \cdot b_0 > 10^6$ when unpaused.
- **`P-C2`**: Swapper can swap `AToB` or `BToA` when unpaused and `delta_out >= min_out`.
- **`P-C3`**: LP can deposit proportionally when unpaused and withdraw proportionally even when paused.

### Robustness / Threat Model
- **`P-R1` (Double Satisfaction)**: Pool UTxO continuity binds `outputs[out_ix]` with unique `pool_nft`; only one pool input per `pool_nft` exists (`P-I1`), and `lp_mint` checks the unique `pool_nft` input.
- **`P-R2` (Datum Hijacking / Parameter Tampering)**: `pool_nft`, `asset_a`, `asset_b`, `reserved_ada`, `fee_bps` are asserted immutable on every spend.
- **`P-R3` (First-Depositor Share Inflation Attack)**: Permanently locking `MINIMUM_LIQUIDITY = 1_000` on pool creation prevents manipulating share price via tiny initial liquidity + donation.
- **`P-R4` (Rounding Exploitation)**: Integer division floors LP minted on `Deposit` and floors assets returned on `Withdraw`; `Swap` checks un-divided inequality `(R_a * 10_000 + effective_in) * R_b' >= R_a * R_b * 10_000`.
- **`P-R5` (Token Smuggling / Value Pollution)**: Output UTxO value is checked to contain only `pool_nft`, `asset_a`, `asset_b`, and `reserved_ada`.
- **`P-R6` (Paused Entry Rejection)**: `CreatePool`, `Swap`, and `Deposit` fail if `EstuarySettings.pause_protocol == True`.
- **`P-R7` (Contention Mitigation — Off-chain)**: Direct-to-pool UTxO contention under concurrent swaps is handled in `apps/api` via optimistic UTxO refresh + `Idempotency-Key` safe rebuilds in MVP, with an Order+Batcher layer scoped for Phase 4 if traffic warrants.

---

## 7. Out of Scope (MVP)

- Multi-hop routing across pools (single-pool direct swap in Phase 1; multi-hop router in Phase 4).
- Concentrated liquidity (Uniswap v3 ticks).
- Batcher queue & P2P Distributed Limit Orders (Phase 4 extension).
