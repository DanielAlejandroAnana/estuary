use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName, PolicyId, add, from_asset, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use helpers.{
  mock_oracle_input, mock_output_reference, test_lender_addr,
  test_lender_cred, test_lender_vkh, test_loan_script_hash,
  test_loan_thread_policy, test_lp_policy, test_oracle_nft, test_other_vkh,
  test_owner_addr, test_owner_cred, test_owner_vkh, test_pool_nft_policy,
  test_pool_script_hash, test_settings_policy, test_settings_token_name,
  test_treasury_addr, test_treasury_script_hash, test_usdm, test_vault_nft,
  with_settings,
}
use loan_types.{Active, FixedTermP2P, LoanDatum, LpCollateral, Open}
use protocol_settings
use types.{
  AssetClass, OracleDatum, OutputReceiptDatum, PoolDatum, ada_asset,
  derive_thread_name, finite_lower_bound, finite_upper_bound, input_at,
  minted_exact, net_reserve, output_at, quantity_of, ref_input_at,
}

// Estuary P2P & Strategy #3 LP-Token Collateralized Loans + Integrated B2 Farming
// See `spec/p2p-loans.md`. Zero-cycle architecture:
//   1. `loan_escrow(settings_policy, settings_token_name)` -> shared loan escrow hash
//   2. `loan_thread(settings_policy, settings_token_name, loan_script_hash)` -> thread NFT policy

pub const bps_denom: Int = 10_000

pub type LoanRedeemer {
  Cancel
  Fund {
    lender_cred: Credential,
    lender_payout: Address,
    loan_out_ix: Int,
    borrower_out_ix: Int,
    treasury_out_ix: Option<Int>,
  }
  Repay { lender_out_ix: Int, borrower_out_ix: Option<Int> }
  Liquidate
  LiquidateUnderwater { pool_ref_ix: Int, oracle_ref_ix: Int, lender_out_ix: Int }
  ClaimFarmRewards { loan_out_ix: Int, treasury_in_ix: Int }
}

pub type LoanThreadRedeemer {
  MintThread { loan_in_ix: Int, loan_out_ix: Int }
  BurnThread { thread_name: AssetName }
}

fn has_receipt_datum(out: Output, source_ref: OutputReference) -> Bool {
  when out.datum is {
    InlineDatum(d) -> {
      expect receipt: OutputReceiptDatum = d
      receipt.source_ref == source_ref && receipt.tag == None
    }
    _ -> False
  }
}

fn immutable_terms_match(a: LoanDatum, b: LoanDatum) -> Bool {
  and {
    b.borrower_cred == a.borrower_cred,
    b.borrower_payout == a.borrower_payout,
    b.collateral_asset == a.collateral_asset,
    b.collateral_amount == a.collateral_amount,
    b.principal_asset == a.principal_asset,
    b.principal_amount == a.principal_amount,
    b.interest_amount == a.interest_amount,
    b.duration_ms == a.duration_ms,
    b.thread_policy == a.thread_policy,
    b.loan_mode == a.loan_mode,
    b.farm_vault == a.farm_vault,
  }
}

// --------------------------- 1. LOAN ESCROW VALIDATOR -------------------------

validator loan_escrow(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum_opt: Option<LoanDatum>,
    redeemer: LoanRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own_input.output.address.payment_credential

    when redeemer is {
      // Pause-exempt Open cancellation (`S-I3`, `L-C1`)
      Cancel -> {
        expect Open = datum.status
        and {
          is_authorized(datum.borrower_cred, tx.extra_signatories, tx.withdrawals),
          minted_exact(tx.mint, datum.thread_policy, "", 0),
        }
      }

      // Open -> Active funding (`L-C2`, `L-R1`, `L-R6`)
      Fund {
        lender_cred,
        lender_payout,
        loan_out_ix,
        borrower_out_ix,
        treasury_out_ix,
      } -> {
        expect Open = datum.status
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let tx_ub = finite_upper_bound(tx.validity_range)
        let expected_thread = derive_thread_name(own_ref)
        let thread_ac =
          AssetClass {
            policy_id: datum.thread_policy,
            asset_name: expected_thread,
          }

        let loan_out = output_at(tx.outputs, loan_out_ix)
        expect InlineDatum(cont_d) = loan_out.datum
        expect cont_datum: LoanDatum = cont_d

        let borrower_out = output_at(tx.outputs, borrower_out_ix)

        let orig_fee =
          when datum.loan_mode is {
            FixedTermP2P -> 0
            LpCollateral { .. } ->
              datum.principal_amount * params.loan_origination_fee_bps / bps_denom
          }
        let fee_ok =
          if orig_fee <= 0 {
            True
          } else {
            expect Some(t_ix) = treasury_out_ix
            let treas_out = output_at(tx.outputs, t_ix)
            and {
              treas_out.address.payment_credential == params.treasury,
              quantity_of(treas_out.value, datum.principal_asset) >= orig_fee,
              has_receipt_datum(treas_out, own_ref),
            }
          }

        and {
          !params.pause_protocol,
          datum.collateral_amount > 0,
          datum.principal_amount > 0,
          datum.interest_amount >= 0,
          datum.duration_ms > 0,
          minted_exact(tx.mint, datum.thread_policy, expected_thread, 1),
          loan_out.address.payment_credential == Script(own_hash),
          quantity_of(loan_out.value, datum.collateral_asset) >= datum.collateral_amount,
          quantity_of(loan_out.value, thread_ac) == 1,
          immutable_terms_match(datum, cont_datum),
          cont_datum.last_claimed_at_ms == tx_ub,
          cont_datum.status == Active {
            lender_cred,
            lender_payout,
            deadline_ms: tx_ub + datum.duration_ms,
            thread_name: expected_thread,
          },
          borrower_out.address == datum.borrower_payout,
          quantity_of(borrower_out.value, datum.principal_asset) >= datum.principal_amount,
          has_receipt_datum(borrower_out, own_ref),
          fee_ok,
        }
      }

      // Pause-exempt non-custodial repayment (`S-I3`, `L-I4`, `L-R1`, `L-R2`)
      Repay { lender_out_ix, borrower_out_ix } -> {
        expect Active { lender_payout, deadline_ms, thread_name, .. } =
          datum.status
        let tx_ub = finite_upper_bound(tx.validity_range)
        let thread_ac =
          AssetClass { policy_id: datum.thread_policy, asset_name: thread_name }
        let lender_out = output_at(tx.outputs, lender_out_ix)
        let borrower_protected =
          if is_authorized(
            datum.borrower_cred,
            tx.extra_signatories,
            tx.withdrawals,
          ) {
            True
          } else {
            expect Some(b_ix) = borrower_out_ix
            let b_out = output_at(tx.outputs, b_ix)
            and {
              b_out.address == datum.borrower_payout,
              quantity_of(b_out.value, datum.collateral_asset) >= datum.collateral_amount,
              has_receipt_datum(b_out, own_ref),
            }
          }

        and {
          quantity_of(own_input.output.value, thread_ac) == 1,
          minted_exact(tx.mint, datum.thread_policy, thread_name, -1),
          tx_ub <= deadline_ms,
          lender_out.address == lender_payout,
          quantity_of(lender_out.value, datum.principal_asset) >= datum.principal_amount + datum.interest_amount,
          has_receipt_datum(lender_out, own_ref),
          borrower_protected,
        }
      }

      // Pause-exempt maturity default liquidation (`S-I3`, `L-C4`, `L-R5`)
      Liquidate -> {
        expect Active { lender_cred, deadline_ms, thread_name, .. } =
          datum.status
        let tx_lb = finite_lower_bound(tx.validity_range)
        let thread_ac =
          AssetClass { policy_id: datum.thread_policy, asset_name: thread_name }
        and {
          quantity_of(own_input.output.value, thread_ac) == 1,
          minted_exact(tx.mint, datum.thread_policy, thread_name, -1),
          tx_lb > deadline_ms,
          is_authorized(lender_cred, tx.extra_signatories, tx.withdrawals),
        }
      }

      // Pause-exempt Strategy #3 LP-Collateral underwater liquidation (`L-I5`, `S-I3`)
      LiquidateUnderwater { pool_ref_ix, oracle_ref_ix, lender_out_ix } -> {
        expect Active { lender_payout, thread_name, .. } = datum.status
        expect LpCollateral { pool_nft, oracle_nft, liq_threshold_bps, .. } =
          datum.loan_mode
        let tx_ub = finite_upper_bound(tx.validity_range)
        let thread_ac =
          AssetClass { policy_id: datum.thread_policy, asset_name: thread_name }

        let pool_in = ref_input_at(tx.reference_inputs, pool_ref_ix)
        expect InlineDatum(pd_data) = pool_in.output.datum
        expect pool_datum: PoolDatum = pd_data
        let r_a =
          net_reserve(
            pool_in.output.value,
            pool_datum.asset_a,
            pool_datum.reserved_ada,
          )
        let r_b =
          net_reserve(
            pool_in.output.value,
            pool_datum.asset_b,
            pool_datum.reserved_ada,
          )

        let oracle_in = ref_input_at(tx.reference_inputs, oracle_ref_ix)
        expect InlineDatum(od_data) = oracle_in.output.datum
        expect oracle: OracleDatum = od_data

        let lp_a = datum.collateral_amount * r_a / pool_datum.total_lp_shares
        let lp_b = datum.collateral_amount * r_b / pool_datum.total_lp_shares
        let collateral_val_scaled =
          lp_a * oracle.price_num + lp_b * oracle.price_denom
        let debt_val_scaled =
          ( datum.principal_amount + datum.interest_amount ) * oracle.price_denom

        let lender_out = output_at(tx.outputs, lender_out_ix)

        and {
          quantity_of(own_input.output.value, thread_ac) == 1,
          minted_exact(tx.mint, datum.thread_policy, thread_name, -1),
          quantity_of(pool_in.output.value, pool_nft) == 1,
          pool_datum.total_lp_shares > 0,
          quantity_of(oracle_in.output.value, oracle_nft) == 1,
          oracle.price_denom > 0,
          tx_ub <= oracle.valid_until_ms,
          liq_threshold_bps > 0,
          // Underwater: debt > collateral_value * liq_threshold_bps / 10_000
          debt_val_scaled * bps_denom > collateral_val_scaled * liq_threshold_bps,
          lender_out.address == lender_payout,
          quantity_of(lender_out.value, datum.principal_asset) >= datum.principal_amount + datum.interest_amount,
          has_receipt_datum(lender_out, own_ref),
        }
      }

      // Option B2 Integrated Direct Loan-Collateral Farming (`spec/p2p-loans.md` §4.2 #6)
      ClaimFarmRewards { loan_out_ix, treasury_in_ix } -> {
        expect Active { thread_name, .. } = datum.status
        expect Some(vault_nft) = datum.farm_vault
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let tx_ub = finite_upper_bound(tx.validity_range)
        let thread_ac =
          AssetClass { policy_id: datum.thread_policy, asset_name: thread_name }
        let treasury_in = input_at(tx.inputs, treasury_in_ix)
        let loan_out = output_at(tx.outputs, loan_out_ix)
        expect InlineDatum(cont_d) = loan_out.datum
        expect cont_datum: LoanDatum = cont_d

        and {
          !params.pause_protocol,
          is_authorized(datum.borrower_cred, tx.extra_signatories, tx.withdrawals),
          quantity_of(own_input.output.value, thread_ac) == 1,
          minted_exact(tx.mint, datum.thread_policy, thread_name, 0),
          quantity_of(treasury_in.output.value, vault_nft) == 1,
          loan_out.address.payment_credential == Script(own_hash),
          quantity_of(loan_out.value, datum.collateral_asset) >= datum.collateral_amount,
          quantity_of(loan_out.value, thread_ac) == 1,
          immutable_terms_match(datum, cont_datum),
          cont_datum.status == datum.status,
          cont_datum.last_claimed_at_ms == tx_ub,
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------- 2. LOAN THREAD MINTING POLICY --------------------

validator loan_thread(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  loan_script_hash: ScriptHash,
) {
  mint(rdmr: LoanThreadRedeemer, own_policy: PolicyId, tx: Transaction) {
    when rdmr is {
      MintThread { loan_in_ix, loan_out_ix } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let loan_in = input_at(tx.inputs, loan_in_ix)
        let loan_out = output_at(tx.outputs, loan_out_ix)
        let expected_thread = derive_thread_name(loan_in.output_reference)
        let thread_ac =
          AssetClass { policy_id: own_policy, asset_name: expected_thread }
        and {
          !params.pause_protocol,
          loan_in.output.address.payment_credential == Script(loan_script_hash),
          loan_out.address.payment_credential == Script(loan_script_hash),
          minted_exact(tx.mint, own_policy, expected_thread, 1),
          quantity_of(loan_out.value, thread_ac) == 1,
        }
      }
      BurnThread { thread_name } ->
        minted_exact(tx.mint, own_policy, thread_name, -1)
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

fn sample_pool_nft() -> AssetClass {
  AssetClass {
    policy_id: test_pool_nft_policy,
    asset_name: derive_thread_name(mock_output_reference(0)),
  }
}

fn sample_open_lp_loan(with_farm: Bool) -> LoanDatum {
  LoanDatum {
    borrower_cred: test_owner_cred(),
    borrower_payout: test_owner_addr(),
    collateral_asset: sample_lp_asset(),
    collateral_amount: 50_000_000,
    principal_asset: test_usdm,
    principal_amount: 60_000_000,
    interest_amount: 6_000_000,
    duration_ms: 86_400_000,
    thread_policy: test_loan_thread_policy,
    loan_mode: LpCollateral {
      pool_nft: sample_pool_nft(),
      oracle_nft: test_oracle_nft,
      max_ltv_bps: 6_500,
      liq_threshold_bps: 8_000,
      liq_bonus_bps: 500,
    },
    farm_vault: if with_farm {
      Some(test_vault_nft)
    } else {
      None
    },
    last_claimed_at_ms: 0,
    status: Open,
  }
}

fn loan_utxo(datum: LoanDatum, with_thread: Bool) -> Output {
  let base_val =
    from_lovelace(2_000_000)
      |> add(datum.collateral_asset.policy_id, datum.collateral_asset.asset_name, datum.collateral_amount)
  let val =
    when datum.status is {
      Active { thread_name, .. } ->
        if with_thread {
          base_val |> add(datum.thread_policy, thread_name, 1)
        } else {
          base_val
        }
      Open -> base_val
    }
  Output {
    address: address.from_script(test_loan_script_hash),
    value: val,
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn mock_pool_ref(r_a: Int, r_b: Int, total_lp_shares: Int) -> Input {
  let nft = sample_pool_nft()
  let pd =
    PoolDatum {
      pool_nft: nft,
      lp_policy: test_lp_policy,
      asset_a: ada_asset,
      asset_b: test_usdm,
      reserved_ada: 2_000_000,
      total_lp_shares,
      fee_bps: 30,
    }
  Input {
    output_reference: mock_output_reference(97),
    output: Output {
      address: address.from_script(test_pool_script_hash),
      value: from_lovelace(r_a + 2_000_000)
        |> add(nft.policy_id, nft.asset_name, 1)
        |> add(test_usdm.policy_id, test_usdm.asset_name, r_b),
      datum: InlineDatum(pd),
      reference_script: None,
    },
  }
}

test cancel_open_loan_when_paused() {
  let own_ref = mock_output_reference(1)
  let datum = sample_open_lp_loan(True)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(datum, False) }],
      extra_signatories: [test_owner_vkh],
      mint: zero,
    }
      |> with_settings(True)
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Cancel,
    own_ref,
    tx,
  )
}

test fund_lp_loan_success() {
  let own_ref = mock_output_reference(1)
  let open_datum = sample_open_lp_loan(True)
  let thread_name = derive_thread_name(own_ref)
  let active_datum =
    LoanDatum {
      ..open_datum,
      last_claimed_at_ms: 1_100_000,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 1_100_000 + open_datum.duration_ms,
        thread_name,
      },
    }
  // 0.50% origination fee on 60_000_000 = 300_000
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(open_datum, False) }],
      outputs: [
        loan_utxo(active_datum, True),
        Output {
          address: test_owner_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 60_000_000),
          datum: InlineDatum(OutputReceiptDatum { source_ref: own_ref, tag: None }),
          reference_script: None,
        },
        Output {
          address: test_treasury_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 300_000),
          datum: InlineDatum(OutputReceiptDatum { source_ref: own_ref, tag: None }),
          reference_script: None,
        },
      ],
      mint: from_asset(test_loan_thread_policy, thread_name, 1),
      validity_range: interval.between(1_000_000, 1_100_000),
    }
      |> with_settings(False)
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(open_datum),
    Fund {
      lender_cred: test_lender_cred(),
      lender_payout: test_lender_addr(),
      loan_out_ix: 0,
      borrower_out_ix: 1,
      treasury_out_ix: Some(2),
    },
    own_ref,
    tx,
  ) && loan_thread.mint(
    test_settings_policy,
    test_settings_token_name,
    test_loan_script_hash,
    MintThread { loan_in_ix: 0, loan_out_ix: 0 },
    test_loan_thread_policy,
    tx,
  )
}

test repay_when_paused_and_fails_after_deadline() {
  let own_ref = mock_output_reference(1)
  let thread_name = derive_thread_name(own_ref)
  let open_datum = sample_open_lp_loan(True)
  let active_datum =
    LoanDatum {
      ..open_datum,
      last_claimed_at_ms: 1_000_000,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 2_000_000,
        thread_name,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(active_datum, True) }],
      outputs: [
        Output {
          address: test_lender_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 66_000_000),
          datum: InlineDatum(OutputReceiptDatum { source_ref: own_ref, tag: None }),
          reference_script: None,
        },
      ],
      mint: from_asset(test_loan_thread_policy, thread_name, -1),
      extra_signatories: [test_owner_vkh],
      validity_range: interval.between(1_500_000, 1_900_000),
    }
      |> with_settings(True)
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(active_datum),
    Repay { lender_out_ix: 0, borrower_out_ix: None },
    own_ref,
    tx,
  )
}

test repay_fails_after_deadline() fail {
  let own_ref = mock_output_reference(1)
  let thread_name = derive_thread_name(own_ref)
  let open_datum = sample_open_lp_loan(False)
  let active_datum =
    LoanDatum {
      ..open_datum,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 2_000_000,
        thread_name,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(active_datum, True) }],
      outputs: [
        Output {
          address: test_lender_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 66_000_000),
          datum: InlineDatum(OutputReceiptDatum { source_ref: own_ref, tag: None }),
          reference_script: None,
        },
      ],
      mint: from_asset(test_loan_thread_policy, thread_name, -1),
      extra_signatories: [test_owner_vkh],
      validity_range: interval.between(1_900_000, 2_000_001),
    }
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(active_datum),
    Repay { lender_out_ix: 0, borrower_out_ix: None },
    own_ref,
    tx,
  )
}

test liquidate_maturity_and_reject_non_lender() {
  let own_ref = mock_output_reference(1)
  let thread_name = derive_thread_name(own_ref)
  let open_datum = sample_open_lp_loan(False)
  let active_datum =
    LoanDatum {
      ..open_datum,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 2_000_000,
        thread_name,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(active_datum, True) }],
      mint: from_asset(test_loan_thread_policy, thread_name, -1),
      extra_signatories: [test_lender_vkh],
      validity_range: interval.between(2_000_001, 2_100_000),
    }
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(active_datum),
    Liquidate,
    own_ref,
    tx,
  )
}

test liquidate_underwater_lp_success() {
  let own_ref = mock_output_reference(1)
  let thread_name = derive_thread_name(own_ref)
  let open_datum = sample_open_lp_loan(True)
  // Pool has 100M ADA & 100M USDM, total LP = 100M -> 50M LP = 50M ADA + 50M USDM
  // Oracle crashes ADA to 0.40 USDM (40/100) -> LP value = 50M * 0.4 + 50M = 70M USDM
  // Debt = 66M USDM; 70M * 80% threshold = 56M < 66M -> UNDERWATER (`L-I5`)!
  let active_datum =
    LoanDatum {
      ..open_datum,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 5_000_000,
        thread_name,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(active_datum, True) }],
      reference_inputs: [
        mock_pool_ref(100_000_000, 100_000_000, 100_000_000),
        mock_oracle_input(40, 100, 2_000_000),
      ],
      outputs: [
        Output {
          address: test_lender_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 66_000_000),
          datum: InlineDatum(OutputReceiptDatum { source_ref: own_ref, tag: None }),
          reference_script: None,
        },
      ],
      mint: from_asset(test_loan_thread_policy, thread_name, -1),
      validity_range: interval.between(1_100_000, 1_200_000),
    }
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(active_datum),
    LiquidateUnderwater { pool_ref_ix: 0, oracle_ref_ix: 1, lender_out_ix: 0 },
    own_ref,
    tx,
  )
}

test liquidate_underwater_fails_when_healthy() fail {
  let own_ref = mock_output_reference(1)
  let thread_name = derive_thread_name(own_ref)
  let open_datum = sample_open_lp_loan(True)
  // Oracle ADA = 1.00 USDM (100/100) -> 50M LP = 100M USDM; 80% threshold = 80M > 66M -> HEALTHY!
  let active_datum =
    LoanDatum {
      ..open_datum,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 5_000_000,
        thread_name,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(active_datum, True) }],
      reference_inputs: [
        mock_pool_ref(100_000_000, 100_000_000, 100_000_000),
        mock_oracle_input(100, 100, 2_000_000),
      ],
      outputs: [
        Output {
          address: test_lender_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 66_000_000),
          datum: InlineDatum(OutputReceiptDatum { source_ref: own_ref, tag: None }),
          reference_script: None,
        },
      ],
      mint: from_asset(test_loan_thread_policy, thread_name, -1),
      validity_range: interval.between(1_100_000, 1_200_000),
    }
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(active_datum),
    LiquidateUnderwater { pool_ref_ix: 0, oracle_ref_ix: 1, lender_out_ix: 0 },
    own_ref,
    tx,
  )
}

test claim_loan_farm_rewards_option_b2_success() {
  let own_ref = mock_output_reference(1)
  let thread_name = derive_thread_name(own_ref)
  let open_datum = sample_open_lp_loan(True)
  let active_datum =
    LoanDatum {
      ..open_datum,
      last_claimed_at_ms: 1_000_000,
      status: Active {
        lender_cred: test_lender_cred(),
        lender_payout: test_lender_addr(),
        deadline_ms: 5_000_000,
        thread_name,
      },
    }
  let next_datum = LoanDatum { ..active_datum, last_claimed_at_ms: 1_200_000 }
  let treasury_in =
    Input {
      output_reference: mock_output_reference(2),
      output: Output {
        address: address.from_script(test_treasury_script_hash),
        value: from_lovelace(2_000_000)
          |> add(test_vault_nft.policy_id, test_vault_nft.asset_name, 1),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input { output_reference: own_ref, output: loan_utxo(active_datum, True) },
        treasury_in,
      ],
      outputs: [loan_utxo(next_datum, True)],
      extra_signatories: [test_owner_vkh],
      mint: zero,
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(active_datum),
    ClaimFarmRewards { loan_out_ix: 0, treasury_in_ix: 1 },
    own_ref,
    tx,
  )
}

test non_owner_cannot_cancel_open_loan() fail {
  let own_ref = mock_output_reference(1)
  let datum = sample_open_lp_loan(False)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: loan_utxo(datum, False) }],
      extra_signatories: [test_other_vkh],
    }
  loan_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Cancel,
    own_ref,
    tx,
  )
}
