# Staking Specification (Native ADA + LP/Token Vault)

> Status: **Phase 2 Spec (Integrated B2 Loan-Collateral Farming + `ESTUARY` Incentive Token)**
> Target Phase: **Phase 2 (Yaci DevKit → Demeter Preprod)**

## 1. Overview

Estuary provides two complementary staking mechanisms:

1. **Layer 1 — Native ADA Liquid Staking (Protocol-Native)**:
   - Completely non-custodial Cardano native delegation: the user delegates their wallet's stake key to a stake pool via a standard **delegation transaction certificate** signed in their CIP-30 wallet.
   - Zero smart-contract risk, zero lockup, and ADA remains freely spendable.
   - Off-chain MeshJS + NestJS `staking` module lists active stake pools, shows current delegation status/rewards, and builds delegation transactions.
2. **Layer 2 — Integrated LP / Token Farming & Staking Vault (`ESTUARY` Incentive Token)**:
   - One-shot fixed-supply **`estuary_token`** minting policy issues the `ESTUARY` incentive token to fund farm vaults.
   - **Standalone Farm**: LPs lock `ESTUARY_LP` (or designated project tokens) into `staking_position` to earn time-accrued `ESTUARY` rewards from a `RewardTreasury` UTxO.
   - **Integrated Option B2 (Direct Loan-Collateral Farming)**: Borrowers who lock `ESTUARY_LP` as collateral in `#3` `loan_escrow` ([`p2p-loans.md`](p2p-loans.md)) earn the **exact same `ESTUARY` farm rewards** directly from `reward_treasury` via `ClaimFarmRewards`—eliminating TVL cannibalization between Farming and Borrowing without receipt tokens or extra liquidation hops.
   - **Guaranteed Exit**: `EmergencyUnstake` is always permitted (even when `pause_protocol == True` or the reward treasury is depleted) so staked LP tokens can never be trapped.
   - **Configurable `contracts-library` `linear_vesting`**: Payout is **immediate by default** (`vesting_duration_ms == 0`), or routed into `contracts-library`'s [`linear_vesting`](../../contracts-library/docs/vesting/spec.md) when `vesting_duration_ms > 0`.

---

## 2. Actors & Assets

| Actor | Role |
|---|---|
| **Staker** | Stakes LP/project tokens (`Stake`), claims accrued rewards (`ClaimRewards`), or withdraws principal (`Unstake` / `EmergencyUnstake`). |
| **Vault Operator** | Initializes a Vault Config + Reward Treasury UTxO and tops up rewards. |
| **Protocol Admin** | Controls `EstuarySettings.pause_protocol` (blocks `Stake` / `ClaimRewards` when paused; never blocks `EmergencyUnstake`). |

**Assets**:
- **`ESTUARY` Incentive Token**: `(estuary_policy, "ESTUARY")` — minted once up to `max_supply` via the one-shot `estuary_token(seed_utxo, token_name, max_supply)` policy.
- **Stake Thread NFT**: `(stake_policy, stake_name)` — one-shot NFT minted per `StakePosition` UTxO on `Stake` (using seed `OutputReference`) and burned on `Unstake` / `EmergencyUnstake`, preventing duplicate or forged position datums.
- **Vault Treasury NFT**: `vault_nft: AssetClass` — authenticates the Vault's `RewardTreasury` UTxO holding `ESTUARY` reward tokens and emission rate parameters.

---

## 3. Validators (Layer 2 — Integrated LP / Token Farming Vault)

### 3.1 `estuary_token`, `staking_position`, `stake_nft` & `reward_treasury`

Zero-cycle dependency DAG:
- `staking_position(settings_policy, settings_token_name)` & `estuary_token(seed_utxo, token_name, max_supply)` depend only on `EstuarySettings`.
- `stake_nft(seed_utxo, settings_policy, settings_token_name, stake_script_hash)` depends on `staking_position`.
- `reward_treasury(settings_policy, settings_token_name, stake_script_hash, loan_script_hash)` accepts `PayClaim` from **either** a `staking_position` UTxO **or** an `Active` `#3` LP-collateral `loan_escrow` UTxO (Option B2).

**`StakePositionDatum` (Inline CIP-32)**:
```aiken
pub type StakePositionDatum {
  owner: Credential,
  vault_nft: AssetClass,
  staked_asset: AssetClass,
  staked_amount: Int,
  last_claimed_at_ms: Int,
  stake_policy: PolicyId,
  thread_name: AssetName,
}
```

**`RewardTreasuryDatum` (Inline CIP-32)**:
```aiken
pub type RewardTreasuryDatum {
  vault_nft: AssetClass,
  operator: Credential,
  staked_asset: AssetClass,
  reward_asset: AssetClass,
  /// Reward earned = (staked_amount * elapsed_ms * rate_num) / rate_denom
  rate_num: Int,
  rate_denom: Int,
  /// 0 = immediate payout (default); > 0 routes into contracts-library linear_vesting.
  vesting_duration_ms: Int,
  vesting_script_hash: Option<ScriptHash>,
}
```

**`StakeRedeemer` & `RewardTreasuryRedeemer`**:
- `StakeRedeemer`: `ClaimRewards { position_out_ix: Int, treasury_in_ix: Int }`, `Unstake { treasury_in_ix: Int }`, `EmergencyUnstake`
- `RewardTreasuryRedeemer`: `PayClaim { source_in_ix: Int, treasury_out_ix: Int, payout_out_ix: Int }`, `OperatorTopUp { treasury_out_ix: Int }`, `OperatorClose`

### 3.2 Validation Rules

- **`Stake`** (via `stake_nft` minting policy):
  - Requires `EstuarySettings.pause_protocol == False`.
  - References `RewardTreasury` UTxO (via CIP-31) to verify `vault_nft` and `staked_asset` match.
  - Requires finite validity range upper bound `tx_upper_bound`; sets `last_claimed_at_ms = tx_upper_bound` (prevents backdating accrual start).
  - Mints `+1` Stake Thread NFT locked inside the new `StakePosition` UTxO alongside `staked_amount > 0` of `staked_asset`.

- **`PayClaim` + `ClaimRewards` / `ClaimFarmRewards` (Option B2 Dual-Eligible)**:
  - Requires `EstuarySettings.pause_protocol == False`.
  - `reward_treasury` enforces single-treasury-input per tx (`K-R4`) and reads `inputs[source_in_ix]`:
    - If `Script(stake_script_hash)`: decodes `StakePositionDatum` (`beneficiary = owner`, `staked_amount`, `last_claimed_at_ms`).
    - If `Script(loan_script_hash)`: decodes `LoanDatum` (`status == Active`, `farm_vault == Some(treasury.vault_nft)`, `staked_asset == collateral_asset`, `beneficiary = borrower_cred`, `staked_amount = collateral_amount`, `last_claimed_at_ms`).
  - Authorized by `beneficiary`.
  - Requires finite `tx_lower_bound` and `tx_upper_bound`; `elapsed_ms = tx_lower_bound - last_claimed_at_ms > 0` (`K-I2`).
  - Computes `reward = (staked_amount * elapsed_ms * rate_num) / rate_denom` (floor division).
  - Outputs updated `RewardTreasury` at `outputs[treasury_out_ix]` with balance reduced by `<= reward` and immutable config preserved.
  - Continuing `StakePosition` (or `LoanDatum`) updates `last_claimed_at_ms = tx_upper_bound`.
  - If `vesting_duration_ms == 0`, pays `>= reward` directly to `beneficiary`; if `vesting_duration_ms > 0`, pays `>= reward` to `Script(vesting_script_hash)` with inline `VestingDatum` (`contracts-library` `linear_vesting`).

- **`Unstake { treasury_in_ix }`**:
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
