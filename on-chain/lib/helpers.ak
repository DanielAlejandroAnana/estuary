use cardano/address.{Address, Credential, VerificationKey}
use cardano/assets.{AssetName, PolicyId, add, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use protocol_settings.{EstuaryParams, ProtocolSettings}
use types.{AssetClass, OracleDatum}

pub const test_settings_policy: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

pub const test_settings_token_name: AssetName = "settings"

pub const test_pool_nft_policy: PolicyId =
  #"22222222222222222222222222222222222222222222222222222222"

pub const test_lp_policy: PolicyId =
  #"33333333333333333333333333333333333333333333333333333333"

pub const test_pool_script_hash: PolicyId =
  #"44444444444444444444444444444444444444444444444444444444"

pub const test_intent_policy: PolicyId =
  #"55555555555555555555555555555555555555555555555555555555"

pub const test_escrow_script_hash: PolicyId =
  #"66666666666666666666666666666666666666666666666666666666"

pub const test_token_policy: PolicyId =
  #"77777777777777777777777777777777777777777777777777777777"

pub const test_oracle_policy: PolicyId =
  #"88888888888888888888888888888888888888888888888888888888"

pub const test_loan_script_hash: PolicyId =
  #"99999999999999999999999999999999999999999999999999999999"

pub const test_loan_thread_policy: PolicyId =
  #"12121212121212121212121212121212121212121212121212121212"

pub const test_stake_script_hash: PolicyId =
  #"13131313131313131313131313131313131313131313131313131313"

pub const test_stake_policy: PolicyId =
  #"14141414141414141414141414141414141414141414141414141414"

pub const test_treasury_script_hash: PolicyId =
  #"15151515151515151515151515151515151515151515151515151515"

pub const test_vesting_script_hash: PolicyId =
  #"16161616161616161616161616161616161616161616161616161616"

pub const test_estuary_policy: PolicyId =
  #"17171717171717171717171717171717171717171717171717171717"

pub const test_vault_nft_policy: PolicyId =
  #"18181818181818181818181818181818181818181818181818181818"

pub const test_lender_vkh =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const test_operator_vkh =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

pub fn test_lender_cred() -> Credential {
  VerificationKey(test_lender_vkh)
}

pub fn test_lender_addr() -> Address {
  address.from_verification_key(test_lender_vkh)
}

pub fn test_operator_cred() -> Credential {
  VerificationKey(test_operator_vkh)
}

pub fn test_operator_addr() -> Address {
  address.from_verification_key(test_operator_vkh)
}

pub const test_estuary_asset: AssetClass =
  AssetClass { policy_id: test_estuary_policy, asset_name: "ESTUARY" }

pub const test_vault_nft: AssetClass =
  AssetClass { policy_id: test_vault_nft_policy, asset_name: "VAULT_1" }

pub const test_owner_vkh =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const test_treasury_vkh =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

pub const test_other_vkh =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const test_usdm: AssetClass =
  AssetClass { policy_id: test_token_policy, asset_name: "USDM" }

pub const test_oracle_nft: AssetClass =
  AssetClass { policy_id: test_oracle_policy, asset_name: "ADA_USD" }

pub fn test_treasury_cred() -> Credential {
  VerificationKey(test_treasury_vkh)
}

pub fn test_owner_cred() -> Credential {
  VerificationKey(test_owner_vkh)
}

pub fn test_owner_addr() -> Address {
  address.from_verification_key(test_owner_vkh)
}

pub fn test_treasury_addr() -> Address {
  address.from_verification_key(test_treasury_vkh)
}

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn mock_input(output_reference: OutputReference) -> Input {
  Input {
    output_reference,
    output: Output {
      address: address.from_verification_key(test_owner_vkh),
      value: zero,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

pub fn default_estuary_params(pause_protocol: Bool) -> EstuaryParams {
  EstuaryParams {
    pause_protocol,
    default_swap_fee_bps: 30,
    protocol_fee_share_bps: 0,
    composer_fee_bps: 20,
    loan_origination_fee_bps: 50,
    treasury: test_treasury_cred(),
  }
}

pub fn mock_settings_input(pause_protocol: Bool) -> Input {
  let current: Data =
    ProtocolSettings { params: default_estuary_params(pause_protocol) }
  Input {
    output_reference: mock_output_reference(99),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

pub fn mock_oracle_input(
  price_num: Int,
  price_denom: Int,
  valid_until_ms: Int,
) -> Input {
  Input {
    output_reference: mock_output_reference(98),
    output: Output {
      address: address.from_script(test_oracle_policy),
      value: from_lovelace(2_000_000)
        |> add(test_oracle_nft.policy_id, test_oracle_nft.asset_name, 1),
      datum: InlineDatum(OracleDatum { price_num, price_denom, valid_until_ms }),
      reference_script: None,
    },
  }
}

pub fn with_settings(tx: Transaction, pause_protocol: Bool) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: [mock_settings_input(pause_protocol), ..tx.reference_inputs],
  }
}
