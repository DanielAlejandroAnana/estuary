use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId, add, from_asset, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use helpers.{
  mock_input, mock_output_reference, test_estuary_asset, test_estuary_policy,
  test_lender_addr, test_lender_cred, test_loan_script_hash,
  test_loan_thread_policy, test_lp_policy,
  test_operator_cred, test_oracle_nft, test_owner_addr,
  test_owner_cred, test_owner_vkh, test_pool_nft_policy, test_settings_policy,
  test_settings_token_name, test_stake_policy, test_stake_script_hash,
  test_treasury_script_hash, test_usdm, test_vault_nft,
  test_vesting_script_hash, with_settings,
}
use loan_types.{
  Active, LoanDatum, LpCollateral, RewardTreasuryDatum, StakePositionDatum,
}
use protocol_settings
use types.{
  AssetClass, derive_thread_name, finite_lower_bound, finite_upper_bound,
  input_at, minted_exact, output_at, quantity_of, ref_input_at,
}

// Estuary Layer 2 Integrated Farming & Staking Validators — see `spec/staking.md`.
// Zero-cycle dependency DAG:
//   - `estuary_token(seed_utxo, token_name, max_supply)`: one-shot ESTUARY incentive token
//   - `staking_position(settings_policy, settings_token_name)` -> Level 0
//   - `stake_nft(seed_utxo, settings_policy, settings_token_name, stake_script_hash)` -> Level 1
//   - `reward_treasury(settings_policy, settings_token_name, stake_script_hash, loan_script_hash)` -> Level 1
//     (Option B2: pays ESTUARY rewards to BOTH `staking_position` AND active `#3` LP-collateral `loan_escrow`!)

pub type StakeRedeemer {
  ClaimRewards { position_out_ix: Int, treasury_in_ix: Int }
  Unstake { treasury_in_ix: Int }
  EmergencyUnstake
}

pub type StakeNftRedeemer {
  MintStake { out_ix: Int, treasury_ref_ix: Int }
  BurnStake
}

pub type RewardTreasuryRedeemer {
  PayClaim { source_in_ix: Int, treasury_out_ix: Int, payout_out_ix: Int }
  OperatorTopUp { treasury_out_ix: Int }
  OperatorClose
}

// ----------------------- 1. ESTUARY INCENTIVE TOKEN ---------------------------

validator estuary_token(
  seed_utxo: OutputReference,
  token_name: AssetName,
  max_supply: Int,
) {
  mint(_rdmr: Data, own_policy: PolicyId, tx: Transaction) {
    expect Some(_) =
      list.find(tx.inputs, fn(inp) { inp.output_reference == seed_utxo })
    and {
      max_supply > 0,
      minted_exact(tx.mint, own_policy, token_name, max_supply),
    }
  }

  else(_) {
    fail
  }
}

// ----------------------- 2. STAKING POSITION VALIDATOR ------------------------

validator staking_position(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum_opt: Option<StakePositionDatum>,
    redeemer: StakeRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own_input.output.address.payment_credential
    let thread_ac =
      AssetClass { policy_id: datum.stake_policy, asset_name: datum.thread_name }
    expect quantity_of(own_input.output.value, thread_ac) == 1
    expect
      is_authorized(datum.owner, tx.extra_signatories, tx.withdrawals)

    when redeemer is {
      ClaimRewards { position_out_ix, treasury_in_ix } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let tx_ub = finite_upper_bound(tx.validity_range)
        let treasury_in = input_at(tx.inputs, treasury_in_ix)
        let pos_out = output_at(tx.outputs, position_out_ix)
        expect InlineDatum(cont_d) = pos_out.datum
        expect cont_datum: StakePositionDatum = cont_d

        and {
          !params.pause_protocol,
          minted_exact(tx.mint, datum.stake_policy, datum.thread_name, 0),
          quantity_of(treasury_in.output.value, datum.vault_nft) == 1,
          pos_out.address.payment_credential == Script(own_hash),
          quantity_of(pos_out.value, thread_ac) == 1,
          quantity_of(pos_out.value, datum.staked_asset) >= datum.staked_amount,
          cont_datum.owner == datum.owner,
          cont_datum.vault_nft == datum.vault_nft,
          cont_datum.staked_asset == datum.staked_asset,
          cont_datum.staked_amount == datum.staked_amount,
          cont_datum.stake_policy == datum.stake_policy,
          cont_datum.thread_name == datum.thread_name,
          cont_datum.last_claimed_at_ms == tx_ub,
        }
      }

      Unstake { treasury_in_ix } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let treasury_in = input_at(tx.inputs, treasury_in_ix)
        and {
          !params.pause_protocol,
          quantity_of(treasury_in.output.value, datum.vault_nft) == 1,
          minted_exact(tx.mint, datum.stake_policy, datum.thread_name, -1),
        }
      }

      // Pause-exempt (`S-I3`) & treasury-independent (`K-I4`)
      EmergencyUnstake ->
        minted_exact(tx.mint, datum.stake_policy, datum.thread_name, -1)
    }
  }

  else(_) {
    fail
  }
}

// ----------------------- 3. STAKE THREAD NFT POLICY ---------------------------

validator stake_nft(
  seed_utxo: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  stake_script_hash: ScriptHash,
) {
  mint(rdmr: StakeNftRedeemer, own_policy: PolicyId, tx: Transaction) {
    let thread_name = derive_thread_name(seed_utxo)
    when rdmr is {
      MintStake { out_ix, treasury_ref_ix } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let tx_ub = finite_upper_bound(tx.validity_range)
        expect Some(_) =
          list.find(tx.inputs, fn(inp) { inp.output_reference == seed_utxo })
        let treas_in = ref_input_at(tx.reference_inputs, treasury_ref_ix)
        expect InlineDatum(td_data) = treas_in.output.datum
        expect treas_datum: RewardTreasuryDatum = td_data

        let pos_out = output_at(tx.outputs, out_ix)
        expect InlineDatum(pd_data) = pos_out.datum
        expect pos_datum: StakePositionDatum = pd_data
        let thread_ac =
          AssetClass { policy_id: own_policy, asset_name: thread_name }

        and {
          !params.pause_protocol,
          minted_exact(tx.mint, own_policy, thread_name, 1),
          quantity_of(treas_in.output.value, treas_datum.vault_nft) == 1,
          pos_out.address.payment_credential == Script(stake_script_hash),
          quantity_of(pos_out.value, thread_ac) == 1,
          quantity_of(pos_out.value, pos_datum.staked_asset) >= pos_datum.staked_amount,
          pos_datum.vault_nft == treas_datum.vault_nft,
          pos_datum.staked_asset == treas_datum.staked_asset,
          pos_datum.staked_amount > 0,
          pos_datum.stake_policy == own_policy,
          pos_datum.thread_name == thread_name,
          pos_datum.last_claimed_at_ms == tx_ub,
        }
      }
      BurnStake -> minted_exact(tx.mint, own_policy, thread_name, -1)
    }
  }

  else(_) {
    fail
  }
}

// ----------------------- 4. INTEGRATED REWARD TREASURY (OPTION B2) ------------

validator reward_treasury(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  stake_script_hash: ScriptHash,
  loan_script_hash: ScriptHash,
) {
  spend(
    datum_opt: Option<RewardTreasuryDatum>,
    redeemer: RewardTreasuryRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own_input.output.address.payment_credential
    expect quantity_of(own_input.output.value, datum.vault_nft) == 1

    when redeemer is {
      PayClaim { source_in_ix, treasury_out_ix, payout_out_ix } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let tx_lb = finite_lower_bound(tx.validity_range)
        let tx_ub = finite_upper_bound(tx.validity_range)

        // Single-treasury-input guard (`K-R4`)
        let treasury_inputs =
          list.filter(
            tx.inputs,
            fn(inp) { inp.output.address.payment_credential == Script(own_hash) },
          )
        expect list.length(treasury_inputs) == 1

        // Dual-eligible source: standalone `staking_position` OR Option B2 `Active` `#3` LP loan
        let source_in = input_at(tx.inputs, source_in_ix)
        let (beneficiary, source_vault_nft, source_asset, staked_amount, last_claimed) =
          when source_in.output.address.payment_credential is {
            Script(h) ->
              if h == stake_script_hash {
                expect InlineDatum(sd_data) = source_in.output.datum
                expect sd: StakePositionDatum = sd_data
                (
                  sd.owner,
                  sd.vault_nft,
                  sd.staked_asset,
                  sd.staked_amount,
                  sd.last_claimed_at_ms,
                )
              } else if h == loan_script_hash {
                expect InlineDatum(ld_data) = source_in.output.datum
                expect ld: LoanDatum = ld_data
                expect Active { .. } = ld.status
                expect Some(fv) = ld.farm_vault
                (
                  ld.borrower_cred,
                  fv,
                  ld.collateral_asset,
                  ld.collateral_amount,
                  ld.last_claimed_at_ms,
                )
              } else {
                fail
              }
            _ -> fail
          }

        let elapsed_ms = tx_lb - last_claimed
        let reward =
          staked_amount * elapsed_ms * datum.rate_num / datum.rate_denom

        let treas_out = output_at(tx.outputs, treasury_out_ix)
        expect InlineDatum(cont_td_data) = treas_out.datum
        expect cont_td: RewardTreasuryDatum = cont_td_data

        let input_rewards = quantity_of(own_input.output.value, datum.reward_asset)
        let output_rewards = quantity_of(treas_out.value, datum.reward_asset)

        let payout_out = output_at(tx.outputs, payout_out_ix)
        let payout_ok =
          if datum.vesting_duration_ms == 0 {
            and {
              payout_out.address.payment_credential == beneficiary,
              quantity_of(payout_out.value, datum.reward_asset) >= reward,
            }
          } else {
            expect Some(v_hash) = datum.vesting_script_hash
            expect InlineDatum(vd_data) = payout_out.datum
            expect vd: VestingDatum = vd_data
            and {
              payout_out.address.payment_credential == Script(v_hash),
              quantity_of(payout_out.value, datum.reward_asset) >= reward,
              vd.beneficiary == beneficiary,
              vd.locker == datum.operator,
              vd.vesting == [
                VestedAsset {
                  policy: datum.reward_asset.policy_id,
                  name: datum.reward_asset.asset_name,
                  total: reward,
                },
              ],
              vd.start_time == tx_ub,
              vd.end_time == tx_ub + datum.vesting_duration_ms,
              vd.recovery_time > vd.end_time,
            }
          }

        and {
          !params.pause_protocol,
          source_vault_nft == datum.vault_nft,
          source_asset == datum.staked_asset,
          staked_amount > 0,
          datum.rate_num > 0,
          datum.rate_denom > 0,
          elapsed_ms > 0,
          reward > 0,
          is_authorized(beneficiary, tx.extra_signatories, tx.withdrawals),
          treas_out.address.payment_credential == Script(own_hash),
          quantity_of(treas_out.value, datum.vault_nft) == 1,
          cont_td == datum,
          input_rewards - output_rewards <= reward,
          output_rewards >= 0,
          payout_ok,
        }
      }

      OperatorTopUp { treasury_out_ix } -> {
        let treas_out = output_at(tx.outputs, treasury_out_ix)
        expect InlineDatum(cont_td_data) = treas_out.datum
        expect cont_td: RewardTreasuryDatum = cont_td_data
        and {
          is_authorized(datum.operator, tx.extra_signatories, tx.withdrawals),
          treas_out.address.payment_credential == Script(own_hash),
          quantity_of(treas_out.value, datum.vault_nft) == 1,
          cont_td == datum,
          quantity_of(treas_out.value, datum.reward_asset) >= quantity_of(
            own_input.output.value,
            datum.reward_asset,
          ),
        }
      }

      OperatorClose ->
        is_authorized(datum.operator, tx.extra_signatories, tx.withdrawals)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

fn sample_lp_asset() -> AssetClass {
  AssetClass { policy_id: test_lp_policy, asset_name: "ESTUARY_LP" }
}

fn sample_treasury_datum(vesting_duration_ms: Int) -> RewardTreasuryDatum {
  RewardTreasuryDatum {
    vault_nft: test_vault_nft,
    operator: test_operator_cred(),
    staked_asset: sample_lp_asset(),
    reward_asset: test_estuary_asset,
    rate_num: 1,
    rate_denom: 1_000_000,
    vesting_duration_ms,
    vesting_script_hash: if vesting_duration_ms > 0 {
      Some(test_vesting_script_hash)
    } else {
      None
    },
  }
}

fn treasury_utxo(reward_bal: Int, td: RewardTreasuryDatum) -> Output {
  Output {
    address: address.from_script(test_treasury_script_hash),
    value: from_lovelace(2_000_000)
      |> add(td.vault_nft.policy_id, td.vault_nft.asset_name, 1)
      |> add(td.reward_asset.policy_id, td.reward_asset.asset_name, reward_bal),
    datum: InlineDatum(td),
    reference_script: None,
  }
}

fn stake_utxo(sd: StakePositionDatum) -> Output {
  Output {
    address: address.from_script(test_stake_script_hash),
    value: from_lovelace(2_000_000)
      |> add(sd.stake_policy, sd.thread_name, 1)
      |> add(sd.staked_asset.policy_id, sd.staked_asset.asset_name, sd.staked_amount),
    datum: InlineDatum(sd),
    reference_script: None,
  }
}

test estuary_token_mint_success() {
  let seed = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(seed)],
      mint: from_asset(test_estuary_policy, "ESTUARY", 100_000_000_000),
    }
  estuary_token.mint(seed, "ESTUARY", 100_000_000_000, Void, test_estuary_policy, tx)
}

test stake_and_claim_immediate_success() {
  let pos_ref = mock_output_reference(1)
  let treas_ref = mock_output_reference(2)
  let thread_name = derive_thread_name(mock_output_reference(0))
  let sd =
    StakePositionDatum {
      owner: test_owner_cred(),
      vault_nft: test_vault_nft,
      staked_asset: sample_lp_asset(),
      staked_amount: 100_000_000,
      last_claimed_at_ms: 1_000_000,
      stake_policy: test_stake_policy,
      thread_name,
    }
  let td = sample_treasury_datum(0)
  // elapsed = 1_100_000 - 1_000_000 = 100_000 ms; reward = 100_000_000 * 100_000 / 1_000_000 = 10_000_000
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input { output_reference: pos_ref, output: stake_utxo(sd) },
        Input { output_reference: treas_ref, output: treasury_utxo(50_000_000, td) },
      ],
      outputs: [
        stake_utxo(StakePositionDatum { ..sd, last_claimed_at_ms: 1_200_000 }),
        treasury_utxo(40_000_000, td),
        Output {
          address: test_owner_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_estuary_asset.policy_id, test_estuary_asset.asset_name, 10_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      extra_signatories: [test_owner_vkh],
      mint: zero,
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  staking_position.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(sd),
    ClaimRewards { position_out_ix: 0, treasury_in_ix: 1 },
    pos_ref,
    tx,
  ) && reward_treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_stake_script_hash,
    test_loan_script_hash,
    Some(td),
    PayClaim { source_in_ix: 0, treasury_out_ix: 1, payout_out_ix: 2 },
    treas_ref,
    tx,
  )
}

test claim_routed_to_linear_vesting_success() {
  let pos_ref = mock_output_reference(1)
  let treas_ref = mock_output_reference(2)
  let thread_name = derive_thread_name(mock_output_reference(0))
  let sd =
    StakePositionDatum {
      owner: test_owner_cred(),
      vault_nft: test_vault_nft,
      staked_asset: sample_lp_asset(),
      staked_amount: 100_000_000,
      last_claimed_at_ms: 1_000_000,
      stake_policy: test_stake_policy,
      thread_name,
    }
  let td = sample_treasury_datum(604_800_000) // 7-day linear vesting
  let vd =
    VestingDatum {
      beneficiary: test_owner_cred(),
      locker: test_operator_cred(),
      vesting: [
        VestedAsset {
          policy: test_estuary_asset.policy_id,
          name: test_estuary_asset.asset_name,
          total: 10_000_000,
        },
      ],
      start_time: 1_200_000,
      end_time: 1_200_000 + 604_800_000,
      recovery_time: 1_200_000 + 604_800_000 + 86_400_000,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input { output_reference: pos_ref, output: stake_utxo(sd) },
        Input { output_reference: treas_ref, output: treasury_utxo(50_000_000, td) },
      ],
      outputs: [
        stake_utxo(StakePositionDatum { ..sd, last_claimed_at_ms: 1_200_000 }),
        treasury_utxo(40_000_000, td),
        Output {
          address: address.from_script(test_vesting_script_hash),
          value: from_lovelace(2_000_000)
            |> add(test_estuary_asset.policy_id, test_estuary_asset.asset_name, 10_000_000),
          datum: InlineDatum(vd),
          reference_script: None,
        },
      ],
      extra_signatories: [test_owner_vkh],
      mint: zero,
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  reward_treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_stake_script_hash,
    test_loan_script_hash,
    Some(td),
    PayClaim { source_in_ix: 0, treasury_out_ix: 1, payout_out_ix: 2 },
    treas_ref,
    tx,
  )
}

test claim_from_active_lp_loan_option_b2_success() {
  let loan_ref = mock_output_reference(1)
  let treas_ref = mock_output_reference(2)
  let thread_name = derive_thread_name(loan_ref)
  let ld =
    LoanDatum {
      borrower_cred: test_owner_cred(),
      borrower_payout: test_owner_addr(),
      collateral_asset: sample_lp_asset(),
      collateral_amount: 100_000_000,
      principal_asset: test_usdm,
      principal_amount: 60_000_000,
      interest_amount: 6_000_000,
      duration_ms: 86_400_000,
      thread_policy: test_loan_thread_policy,
      loan_mode: LpCollateral {
        pool_nft: AssetClass { policy_id: test_pool_nft_policy, asset_name: "P" },
        oracle_nft: test_oracle_nft,
        max_ltv_bps: 6_500,
        liq_threshold_bps: 8_000,
        liq_bonus_bps: 500,
      },
      farm_vault: Some(test_vault_nft),
      last_claimed_at_ms: 1_000_000,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 90_000_000,
        thread_name,
      },
    }
  let td = sample_treasury_datum(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: loan_ref,
          output: Output {
            address: address.from_script(test_loan_script_hash),
            value: from_lovelace(2_000_000)
              |> add(test_lp_policy, "ESTUARY_LP", 100_000_000)
              |> add(test_loan_thread_policy, thread_name, 1),
            datum: InlineDatum(ld),
            reference_script: None,
          },
        },
        Input { output_reference: treas_ref, output: treasury_utxo(50_000_000, td) },
      ],
      outputs: [
        treasury_utxo(40_000_000, td),
        Output {
          address: test_owner_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_estuary_asset.policy_id, test_estuary_asset.asset_name, 10_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      extra_signatories: [test_owner_vkh],
      mint: zero,
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  reward_treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_stake_script_hash,
    test_loan_script_hash,
    Some(td),
    PayClaim { source_in_ix: 0, treasury_out_ix: 0, payout_out_ix: 1 },
    treas_ref,
    tx,
  )
}

test claim_over_withdrawal_fails() fail {
  let pos_ref = mock_output_reference(1)
  let treas_ref = mock_output_reference(2)
  let thread_name = derive_thread_name(mock_output_reference(0))
  let sd =
    StakePositionDatum {
      owner: test_owner_cred(),
      vault_nft: test_vault_nft,
      staked_asset: sample_lp_asset(),
      staked_amount: 100_000_000,
      last_claimed_at_ms: 1_000_000,
      stake_policy: test_stake_policy,
      thread_name,
    }
  let td = sample_treasury_datum(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input { output_reference: pos_ref, output: stake_utxo(sd) },
        Input { output_reference: treas_ref, output: treasury_utxo(50_000_000, td) },
      ],
      outputs: [
        stake_utxo(StakePositionDatum { ..sd, last_claimed_at_ms: 1_200_000 }),
        // Over-withdrew 10_000_001 instead of <= 10_000_000 (`K-R3`)!
        treasury_utxo(39_999_999, td),
        Output {
          address: test_owner_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_estuary_asset.policy_id, test_estuary_asset.asset_name, 10_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      extra_signatories: [test_owner_vkh],
      mint: zero,
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  reward_treasury.spend(
    test_settings_policy,
    test_settings_token_name,
    test_stake_script_hash,
    test_loan_script_hash,
    Some(td),
    PayClaim { source_in_ix: 0, treasury_out_ix: 1, payout_out_ix: 2 },
    treas_ref,
    tx,
  )
}

test emergency_unstake_when_paused_without_treasury() {
  let pos_ref = mock_output_reference(1)
  let thread_name = derive_thread_name(mock_output_reference(0))
  let sd =
    StakePositionDatum {
      owner: test_owner_cred(),
      vault_nft: test_vault_nft,
      staked_asset: sample_lp_asset(),
      staked_amount: 100_000_000,
      last_claimed_at_ms: 1_000_000,
      stake_policy: test_stake_policy,
      thread_name,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: pos_ref, output: stake_utxo(sd) }],
      extra_signatories: [test_owner_vkh],
      mint: from_asset(test_stake_policy, thread_name, -1),
    }
      |> with_settings(True)
  staking_position.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(sd),
    EmergencyUnstake,
    pos_ref,
    tx,
  )
}
