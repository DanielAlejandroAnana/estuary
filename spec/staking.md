# Staking Specification (Native ADA + LP/Token Vault)

> Status: **Init Spec (Pending Review)**
> Target Phase: **Phase 2 (Yaci DevKit → Preprod MVP)**

## 1. Overview

Estuary provides two complementary staking mechanisms:

1. **Layer 1 — Native ADA Liquid Staking (Protocol-Native)**:
   - Completely non-custodial Cardano native delegation: the user delegates their wallet's stake key to a stake pool via a standard **delegation transaction certificate** signed in their CIP-30 wallet.
   - Zero smart-contract risk, zero lockup, and ADA remains freely spendable.
   - Off-chain MeshJS + NestJS `staking` module lists active stake pools, shows current delegation status/rewards, and builds delegation transactions.
2. **Layer 2 — LP / Token Staking Vault (Smart Contract)**:
   - Users lock Estuary LP tokens (or designated project tokens) into an Aiken **Staking Vault** to earn time-accrued token rewards from a funded **Reward Treasury UTxO**.
   - **Guaranteed Exit**: `EmergencyUnstake` is always permitted (even when `pause_protocol == True` or the reward treasury is depleted) so staked LP tokens can never be trapped.
   - **Optional `contracts-library` Composition**: Vaults may optionally route claimed rewards into `contracts-library`'s [`linear_vesting`](../../contracts-library/docs/vesting/spec.md) contract when a vault configures a vesting lockup schedule.

---

## 2. Actors & Assets

| Actor | Role |
|---|---|
| **Staker** | Stakes LP/project tokens (`Stake`), claims accrued rewards (`ClaimRewards`), or withdraws principal (`Unstake` / `EmergencyUnstake`). |
| **Vault Operator** | Initializes a Vault Config + Reward Treasury UTxO and tops up rewards. |
| **Protocol Admin** | Controls `EstuarySettings.pause_protocol` (blocks `Stake` / `ClaimRewards` when paused; never blocks `EmergencyUnstake`). |

**Assets**:
- **Stake Thread NFT**: `(stake_policy, stake_name)` — one-shot NFT minted per `StakePosition` UTxO on `Stake` (using seed `OutputReference`) and burned on `Unstake` / `EmergencyUnstake`, preventing duplicate or forged position datums.
- **Vault Treasury NFT**: `(vault_policy, vault_id)` — authenticates the Vault's `RewardTreasury` UTxO holding reward tokens and emission rate parameters.

---

## 3. Validators (Layer 2 — LP / Token Staking Vault)

### 3.1 `staking_position` & `reward_treasury` (Spending Validators + `stake_nft` Minting Policy)

**`StakePositionDatum` (Inline CIP-32)**:
```aiken
pub type StakePositionDatum {
  owner: Credential,
  vault_id: ByteArray,
  staked_asset: AssetClass,
  staked_amount: Int,
  last_claimed_at_ms: Int,
  thread_name: AssetName,
}
```

**`RewardTreasuryDatum` (Inline CIP-32)**:
```aiken
pub type RewardTreasuryDatum {
  vault_id: ByteArray,
  operator: Credential,
  staked_asset: AssetClass,
  reward_asset: AssetClass,
  /// Reward earned = (staked_amount * elapsed_ms * rate_num) / rate_denom
  rate_num: Int,
  rate_denom: Int,
  /// Optional linear vesting duration in ms (0 = immediate payout).
  vesting_duration_ms: Int,
}
```

**`StakeRedeemer`**:
- `ClaimRewards { position_out_ix: Int, treasury_out_ix: Int }`
- `Unstake { treasury_out_ix: Int }`
- `EmergencyUnstake`

### 3.2 Validation Rules

- **`Stake`** (via `stake_nft` minting policy):
  - Requires `EstuarySettings.pause_protocol == False`.
  - References `RewardTreasury` UTxO (via CIP-31) to verify `vault_id` and `staked_asset` match.
  - Requires finite validity range upper bound `tx_upper_bound`; sets `last_claimed_at_ms = tx_upper_bound` (prevents backdating accrual start).
  - Mints `+1` Stake Thread NFT locked inside the new `StakePosition` UTxO alongside `staked_amount > 0` of `staked_asset`.

- **`ClaimRewards { position_out_ix, treasury_out_ix }`**:
  - Requires `EstuarySettings.pause_protocol == False`.
  - Authorized by `owner`.
  - Requires finite `tx_lower_bound` and `tx_upper_bound`; `elapsed_ms = tx_lower_bound - last_claimed_at_ms` (conservative lower bound prevents claiming future un-elapsed time). Requires `elapsed_ms > 0`.
  - Computes `reward = (staked_amount * elapsed_ms * rate_num) / rate_denom` (floor division).
  - Spends `RewardTreasury` UTxO, outputs updated `RewardTreasury` at `outputs[treasury_out_ix]` with balance reduced by `<= reward` (and immutable config preserved).
  - Recreates `StakePosition` at `outputs[position_out_ix]` with `staked_amount` unchanged and `last_claimed_at_ms = tx_upper_bound`.
  - If `vesting_duration_ms > 0`, reward output goes to `contracts-library` `linear_vesting` for `owner`; otherwise paid directly to `owner`.

- **`Unstake { treasury_out_ix }`**:
  - Same reward settlement as `ClaimRewards`, **except** burns `-1` Stake Thread NFT and does not recreate `StakePosition`, releasing `staked_amount` back to `owner`.

- **`EmergencyUnstake`**:
  - **Pause-exempt** (`S-I3`) and **treasury-independent** (does NOT read or spend `RewardTreasury`, so an empty or contended treasury never locks principal).
  - Authorized by `owner`.
  - Burns `-1` Stake Thread NFT, releasing staked principal immediately (unclaimed rewards forfeited).

---

## 4. Traceable Clauses

### Invariants
- **`K-I1` (Principal Custody & Recovery)**: Staked assets remain in `staking_position` until the `owner` executes `Unstake` or `EmergencyUnstake`.
- **`K-I2` (Conservative Time Accrual)**: Accrual starts at `tx_upper_bound` on `Stake`/`ClaimRewards` and settles at `tx_lower_bound` (`elapsed_ms = tx_lower - prev_upper >= 0`), preventing time-window inflation.
- **`K-I3` (Treasury Config Immutability)**: Only `operator` may top up or close `RewardTreasury`; stakers can only deduct `<= computed_reward`.
- **`K-I4` (Zero Principal Lock-In)**: `EmergencyUnstake` succeeds regardless of `pause_protocol` or `RewardTreasury` balance.

### Completeness
- **`K-C1`**: User can delegate/re-delegate ADA natively via CIP-30 without locking funds.
- **`K-C2`**: Staker can `Stake`, `ClaimRewards`, and `Unstake` when unpaused and treasury is funded.
- **`K-C3`**: Staker can always `EmergencyUnstake` principal.

### Robustness / Threat Model
- **`K-R1` (Backdated Accrual)**: Attempting to set `last_claimed_at_ms < tx_upper_bound` on `Stake` or `ClaimRewards` fails.
- **`K-R2` (Unauthorized Claim / Unstake)**: Any transaction lacking `owner` authorization fails.
- **`K-R3` (Over-Withdrawal of Rewards)**: Deducting more than `(staked_amount * elapsed_ms * rate_num) / rate_denom` from `RewardTreasury` fails.
- **`K-R4` (Double Satisfaction)**: Each `StakePosition` carries a unique one-shot Stake Thread NFT (`stake_nft`), and `RewardTreasury` checks only one treasury withdrawal matching the spent `StakePosition` (or asserts single-position-per-claim in MVP to keep accounting simple and airtight).
- **`K-R5` (Treasury Contention)**: Multiple stakers claiming simultaneously share the single `RewardTreasury` UTxO; in MVP, `apps/api` handles optimistic UTxO refresh + `Idempotency-Key` retries, and `EmergencyUnstake` bypasses `RewardTreasury` completely.

---

## 5. Out of Scope (MVP)

- Dynamic per-second APR re-weighting across global TVL (MVP uses explicit `rate_num / rate_denom` per staked unit per ms to avoid global-state UTxO contention on every `Stake`).
- Slashing or validator-pool operation (native Cardano staking has no slashing).
