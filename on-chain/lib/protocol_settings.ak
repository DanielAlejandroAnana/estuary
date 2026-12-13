use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// Reads the Estuary Settings UTxO deployed via `@contracts-library/meshjs`
// (`settings_typed`, which enforces `Constr(0, [_])` on `datum.current`).
// Wrapping `EstuaryParams` inside the single-field `ProtocolSettings` record
// produces `Constr(0, [EstuaryParams])` so it satisfies `settings_typed`
// while carrying all Estuary protocol parameters.

pub const max_swap_fee_bps: Int = 1_000

pub const max_protocol_fee_share_bps: Int = 5_000

pub const max_composer_fee_bps: Int = 100

pub const max_loan_origination_fee_bps: Int = 200

pub type EstuaryParams {
  /// Emergency pause switch for risk-increasing / entry actions.
  pause_protocol: Bool,
  /// Default AMM swap fee in basis points [0, 1000] (e.g. 30 = 0.30%).
  default_swap_fee_bps: Int,
  /// Share of swap fee routed to treasury in bps of fee [0, 5000].
  protocol_fee_share_bps: Int,
  /// Max Strategy #2 Smart Actions fee in bps [0, 100] (e.g. 20 = 0.20%).
  composer_fee_bps: Int,
  /// Max Phase 2 Strategy #3 LP-Token Loan origination fee in bps [0, 200].
  loan_origination_fee_bps: Int,
  /// Protocol treasury credential (PubKey or Script).
  treasury: Credential,
}

/// Single-field wrapper matching `settings_typed`'s `Constr(0, [_])` check.
pub type ProtocolSettings {
  params: EstuaryParams,
}

/// Validate `S-I4` parameter bounds.
pub fn params_in_bounds(p: EstuaryParams) -> Bool {
  and {
    p.default_swap_fee_bps >= 0,
    p.default_swap_fee_bps <= max_swap_fee_bps,
    p.protocol_fee_share_bps >= 0,
    p.protocol_fee_share_bps <= max_protocol_fee_share_bps,
    p.composer_fee_bps >= 0,
    p.composer_fee_bps <= max_composer_fee_bps,
    p.loan_origination_fee_bps >= 0,
    p.loan_origination_fee_bps <= max_loan_origination_fee_bps,
  }
}

/// Read and bounds-check `EstuaryParams` from the transaction's Settings
/// CIP-31 reference input. Fails if missing, malformed, or out of bounds.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> EstuaryParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ProtocolSettings { params } = datum.current
  expect params_in_bounds(params)
  params
}
