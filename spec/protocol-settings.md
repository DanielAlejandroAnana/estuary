# Protocol Settings Specification (`EstuarySettings`)

> Leverages [`input-output-hk/contracts-library`](../../contracts-library/docs/settings/spec.md) (`settings_typed` + `@contracts-library/meshjs`).
> Status: **Phase 1 Spec (Merged with 2 + 3 + 8 Stack)**

## 1. Overview

Estuary uses an instance of `contracts-library`'s **`settings_typed`** validator as its single on-chain source of truth for global protocol parameters and emergency pause state. All Estuary validators read this UTxO as a **CIP-31 Reference Input** (never spending it during user operations, so there is zero UTxO contention).

---

## 2. Actors

| Actor | Credential | Role |
|---|---|---|
| **Proposer** | `propose_auth: Credential` | Proposes updates to `EstuarySettings` (`next` + `next_apply`). Cannot apply changes or modify `current` directly. |
| **Applier** | `apply_auth: Credential` | Launches the Settings instance, applies a pending proposal once `now >= next_apply`, and can close/burn the instance. (Can be a multisig or DAO script `Credential`.) |
| **Consumer** | Any protocol tx | Reads `current` from the Settings UTxO via CIP-31 reference input. |

---

## 3. Assets & Validator

- **Settings NFT**: `(settings_policy, settings_token_name)` — a one-shot thread NFT minted by spending `seed_utxo`. Exactly one Settings UTxO can ever exist for this policy.
- **Validator**: `settings_typed` from `contracts-library` (precompiled in `@contracts-library/meshjs`, not duplicated in `blueprint/plutus.json`).
  - `validate_datum` enforces `Constr(0, [_])`.
  - Estuary consumes `current` as:

```aiken
pub type EstuarySettings {
  /// Emergency pause switch for risk-increasing / entry actions.
  pause_protocol: Bool,
  /// Default AMM swap fee in basis points (e.g. 30 = 0.30%). Bounded [0, 1000].
  default_swap_fee_bps: Int,
  /// Share of swap fee (if any) routed to protocol treasury, in bps of fee [0, 5000].
  protocol_fee_share_bps: Int,
  /// Max fee in bps charged on Strategy #2 Smart Action intents (e.g. 10..30 = 0.10%..0.30%). Bounded [0, 100].
  composer_fee_bps: Int,
  /// Max origination fee in bps for Phase 2 Strategy #3 LP-Token Lending (e.g. 25..100 = 0.25%..1.00%). Bounded [0, 200].
  loan_origination_fee_bps: Int,
  /// Treasury credential (PubKey or Script) for protocol fee routing.
  treasury: Credential,
}
```

*(Note: `SettingsDatum { current: EstuarySettings, next: Option<EstuarySettings>, next_apply: Option<Int> }` wraps `EstuarySettings` inside `settings_typed`.)*

---

## 4. Pause Policy Matrix (No Trapped User Funds)

When `pause_protocol == True`, **new risk-taking or entry actions stop**, while **exit, repayment, and default-settlement actions remain permanently open** so user funds are never locked by an admin pause:

| Module | Action | Allowed when `pause_protocol == True`? | Rationale |
|---|---|---|---|
| **Pools & Swaps** | `CreatePool` | Blocked (off-chain + mint policy) | Prevents launching new pools during incident |
| **Pools & Swaps** | `Swap` | **Blocked** | Stops trading/arbitrage during anomaly |
| **Pools & Swaps** | `Deposit` | **Blocked** | Stops new LP entry during anomaly |
| **Pools & Swaps** | `Withdraw` | **Always Allowed** | LPs must always be able to exit with their reserves |
| **Smart Actions (`#2`)** | `CreateIntent` / `Execute` | **Blocked** | Halts new intent locks and solver executions during incident |
| **Smart Actions (`#2`)** | `Cancel` / `RefundExpired` | **Always Allowed** | Intent owners can always reclaim locked funds immediately or after expiry |
| **P2P / LP Loans (`#3`)** | `Request` / `Cancel` | `Cancel` **Always Allowed** | Borrowers can always reclaim un-funded collateral |
| **P2P / LP Loans (`#3`)** | `Fund` / `Borrow` | **Blocked** | Stops new active loans during pause |
| **P2P / LP Loans (`#3`)** | `Repay` | **Always Allowed** | Borrowers must never be forced into default by a pause |
| **P2P / LP Loans (`#3`)** | `Liquidate` | **Always Allowed** (if past deadline or underwater) | Lenders/solvers must be able to settle defaults and prevent bad debt |
| **Staking** | `Stake` / `ClaimRewards` | **Blocked** | Halts new reward emissions/deposits during incident |
| **Staking** | `EmergencyUnstake` | **Always Allowed** | Stakers can always recover staked principal (forfeiting accrued rewards if paused) |

---

## 5. Transactions

| Action | Inputs | Reference Inputs | Mint | Outputs | Validity Range |
|---|---|---|---|---|---|
| **Launch** | `seed_utxo` + funding | — | `+1` Settings NFT | Settings UTxO (`current: EstuarySettings`, `next: None`, `next_apply: None`) | — |
| **Propose** | Settings UTxO | — | — | Settings UTxO (`current` unchanged, `next: Some(new)`, `next_apply: Some(ub + apply_delay)`) | Upper bound set |
| **Apply** | Settings UTxO | — | — | Settings UTxO (`current: old.next`, `next: None`, `next_apply: None`) | Lower bound `>= next_apply` |
| **Close** | Settings UTxO | — | `-1` Settings NFT | Funds returned to `apply_auth` | — |

---

## 6. Traceable Clauses

### Invariants
- **`S-I1` (Singleton Settings UTxO)**: At most one UTxO carries `(settings_policy, settings_token_name)`, enforced by one-shot `seed_utxo`.
- **`S-I2` (Timelock Governance)**: `current` changes only via `Apply`, and only after `apply_delay` ms have elapsed since `Propose`.
- **`S-I3` (Exit Liveness)**: Setting `pause_protocol = True` MUST NOT block `Withdraw` (Pools), `Cancel`/`RefundExpired` (Smart Actions), `Cancel`/`Repay`/`Liquidate` (Loans), or `EmergencyUnstake` (Staking).
- **`S-I4` (Fee Bounds)**: Off-chain builders and consumer validators reject/bound `default_swap_fee_bps` (`0..1000`), `protocol_fee_share_bps` (`0..5000`), `composer_fee_bps` (`0..100`), and `loan_origination_fee_bps` (`0..200`).

### Completeness
- **`S-C1`**: Authorized `propose_auth` can propose valid `EstuarySettings`.
- **`S-C2`**: Authorized `apply_auth` can apply a pending proposal once `tx_lower_bound >= next_apply`.
- **`S-C3`**: Any consumer transaction referencing the Settings UTxO passes the settings check when `pause_protocol == False`.

### Robustness / Threat Model
- **`S-R1` (Unauthorized Mutation)**: Non-`propose_auth` cannot propose; non-`apply_auth` (including `propose_auth`) cannot apply or close.
- **`S-R2` (Early Apply)**: `Apply` before `next_apply` is rejected on-chain.
- **`S-R3` (Fake Settings Injection)**: All Estuary validators pin `(settings_policy, settings_token_name)` as compile-time script parameters—never from datum or redeemer—preventing spoofed Settings UTxOs.
- **`S-R4` (Missing Reference Input)**: Actions gated by `pause_protocol == False` fail if the authentic Settings UTxO is absent from `reference_inputs`.

---

## 7. Out of Scope (v1)

- On-chain governance voting (can be plugged in later without changing Estuary validators by setting `propose_auth` / `apply_auth` to a DAO or multisig `Credential`).
- Per-pool dynamic fee governance overrides inside `EstuarySettings` (pools record `fee_bps` at creation or read `default_swap_fee_bps` from Settings).
