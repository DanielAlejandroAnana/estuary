use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use types.{AssetClass}

// Shared Phase 2 datum definitions for `loan.ak` (`#3`) and `staking.ak` (Option B2 Farm),
// keeping the validator dependency graph strictly acyclic.

pub type LoanMode {
  FixedTermP2P
  LpCollateral {
    pool_nft: AssetClass,
    oracle_nft: AssetClass,
    max_ltv_bps: Int,
    liq_threshold_bps: Int,
    liq_bonus_bps: Int,
  }
}

pub type LoanStatus {
  Open
  Active {
    lender_cred: Credential,
    lender_payout: Address,
    deadline_ms: Int,
    thread_name: AssetName,
  }
}

pub type LoanDatum {
  borrower_cred: Credential,
  borrower_payout: Address,
  collateral_asset: AssetClass,
  collateral_amount: Int,
  principal_asset: AssetClass,
  principal_amount: Int,
  interest_amount: Int,
  duration_ms: Int,
  thread_policy: PolicyId,
  loan_mode: LoanMode,
  /// Option B2: optional RewardTreasury vault NFT for earning ESTUARY farm rewards while borrowed.
  farm_vault: Option<AssetClass>,
  last_claimed_at_ms: Int,
  status: LoanStatus,
}

pub type StakePositionDatum {
  owner: Credential,
  vault_nft: AssetClass,
  staked_asset: AssetClass,
  staked_amount: Int,
  last_claimed_at_ms: Int,
  stake_policy: PolicyId,
  thread_name: AssetName,
}

pub type RewardTreasuryDatum {
  vault_nft: AssetClass,
  operator: Credential,
  staked_asset: AssetClass,
  reward_asset: AssetClass,
  /// Reward = (staked_amount * elapsed_ms * rate_num) / rate_denom
  rate_num: Int,
  rate_denom: Int,
  /// 0 = immediate payout (default); > 0 routes to contracts-library `linear_vesting`.
  vesting_duration_ms: Int,
  vesting_script_hash: Option<ScriptHash>,
}
