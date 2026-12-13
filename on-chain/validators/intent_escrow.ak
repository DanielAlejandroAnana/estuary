use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName, PolicyId, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization.{is_authorized}
use helpers.{
  mock_input, mock_oracle_input, mock_output_reference, test_escrow_script_hash,
  test_intent_policy, test_oracle_nft, test_other_vkh, test_owner_addr,
  test_owner_cred, test_owner_vkh, test_settings_policy,
  test_settings_token_name, test_treasury_addr, test_usdm, with_settings,
}
use protocol_settings
use types.{
  AssetClass, OracleDatum, OutputReceiptDatum, ada_asset, derive_thread_name,
  finite_lower_bound, finite_upper_bound, minted_exact, output_at, quantity_of,
  ref_input_at,
}

// Estuary Strategy #2 Smart Actions & Intent Composer — see `spec/smart-actions.md`.
// Zero-cycle architecture:
//   1. `intent_escrow(settings_policy, settings_token_name)` -> shared escrow script hash
//   2. `intent_nft(seed_utxo, settings_policy, settings_token_name, escrow_script_hash)` -> one-shot Intent Thread NFT

pub const bps_denom: Int = 10_000

pub type ActionKind {
  CollateralSwap
  StopLossRepay
  Refinance
  ComposedSwap
}

pub type TriggerCondition {
  Immediate
  PriceBelow {
    oracle_nft: AssetClass,
    trigger_price_num: Int,
    trigger_price_denom: Int,
  }
  PriceAbove {
    oracle_nft: AssetClass,
    trigger_price_num: Int,
    trigger_price_denom: Int,
  }
  TimeAfter { execute_after_ms: Int }
}

pub type IntentDatum {
  owner_cred: Credential,
  recipient: Address,
  recipient_datum_tag: Option<ByteArray>,
  action_kind: ActionKind,
  input_asset: AssetClass,
  input_amount: Int,
  target_asset: AssetClass,
  min_output_amount: Int,
  trigger: TriggerCondition,
  max_solver_fee_lovelace: Int,
  protocol_fee_bps: Int,
  expires_at_ms: Int,
  intent_policy: PolicyId,
  thread_name: AssetName,
}

pub type IntentRedeemer {
  Execute {
    recipient_out_ix: Int,
    treasury_out_ix: Option<Int>,
    oracle_ref_ix: Option<Int>,
  }
  Cancel
  RefundExpired { owner_out_ix: Int }
}

pub type IntentNftRedeemer {
  MintIntent { out_ix: Int }
  BurnIntent
}

fn check_trigger(
  trigger: TriggerCondition,
  oracle_ref_ix: Option<Int>,
  tx: Transaction,
  tx_ub: Int,
) -> Bool {
  when trigger is {
    Immediate -> True
    TimeAfter { execute_after_ms } ->
      finite_lower_bound(tx.validity_range) >= execute_after_ms
    PriceBelow { oracle_nft, trigger_price_num, trigger_price_denom } -> {
      expect Some(ix) = oracle_ref_ix
      let oracle_in = ref_input_at(tx.reference_inputs, ix)
      expect InlineDatum(od) = oracle_in.output.datum
      expect oracle: OracleDatum = od
      and {
        quantity_of(oracle_in.output.value, oracle_nft) == 1,
        oracle.price_denom > 0,
        trigger_price_denom > 0,
        tx_ub <= oracle.valid_until_ms,
        oracle.price_num * trigger_price_denom <= trigger_price_num * oracle.price_denom,
      }
    }
    PriceAbove { oracle_nft, trigger_price_num, trigger_price_denom } -> {
      expect Some(ix) = oracle_ref_ix
      let oracle_in = ref_input_at(tx.reference_inputs, ix)
      expect InlineDatum(od) = oracle_in.output.datum
      expect oracle: OracleDatum = od
      and {
        quantity_of(oracle_in.output.value, oracle_nft) == 1,
        oracle.price_denom > 0,
        trigger_price_denom > 0,
        tx_ub <= oracle.valid_until_ms,
        oracle.price_num * trigger_price_denom >= trigger_price_num * oracle.price_denom,
      }
    }
  }
}

fn has_receipt_datum(
  out: Output,
  source_ref: OutputReference,
  expected_tag: Option<ByteArray>,
) -> Bool {
  when out.datum is {
    InlineDatum(d) -> {
      expect receipt: OutputReceiptDatum = d
      receipt.source_ref == source_ref && receipt.tag == expected_tag
    }
    _ -> False
  }
}

// --------------------------- 1. INTENT ESCROW VALIDATOR -----------------------

validator intent_escrow(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum_opt: Option<IntentDatum>,
    redeemer: IntentRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    let thread_ac =
      AssetClass { policy_id: datum.intent_policy, asset_name: datum.thread_name }
    let has_thread = quantity_of(own_input.output.value, thread_ac) == 1
    let thread_burned =
      minted_exact(tx.mint, datum.intent_policy, datum.thread_name, -1)

    expect has_thread && thread_burned

    when redeemer is {
      Execute { recipient_out_ix, treasury_out_ix, oracle_ref_ix } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let tx_ub = finite_upper_bound(tx.validity_range)
        let trigger_ok = check_trigger(datum.trigger, oracle_ref_ix, tx, tx_ub)

        // Recipient delivery + double-satisfaction guard (`A-I2`, `A-R1`)
        let rec_out = output_at(tx.outputs, recipient_out_ix)
        let rec_ok =
          and {
            rec_out.address == datum.recipient,
            quantity_of(rec_out.value, datum.target_asset) >= datum.min_output_amount,
            has_receipt_datum(rec_out, own_ref, datum.recipient_datum_tag),
          }

        // Protocol fee delivery (`A-R3`)
        let expected_fee =
          datum.min_output_amount * datum.protocol_fee_bps / bps_denom
        let fee_ok =
          if expected_fee <= 0 {
            True
          } else {
            expect Some(t_ix) = treasury_out_ix
            let treas_out = output_at(tx.outputs, t_ix)
            and {
              treas_out.address.payment_credential == params.treasury,
              quantity_of(treas_out.value, datum.target_asset) >= expected_fee,
              has_receipt_datum(treas_out, own_ref, None),
            }
          }

        and {
          !params.pause_protocol,
          tx_ub <= datum.expires_at_ms,
          trigger_ok,
          rec_ok,
          fee_ok,
        }
      }

      // Pause-exempt owner cancellation (`S-I3`, `A-I5`)
      Cancel ->
        is_authorized(datum.owner_cred, tx.extra_signatories, tx.withdrawals)

      // Pause-exempt permissionless refund after expiry (`S-I3`, `A-I4`, `A-C3`)
      RefundExpired { owner_out_ix } -> {
        let tx_lb = finite_lower_bound(tx.validity_range)
        let owner_out = output_at(tx.outputs, owner_out_ix)
        and {
          tx_lb > datum.expires_at_ms,
          owner_out.address.payment_credential == datum.owner_cred,
          quantity_of(owner_out.value, datum.input_asset) >= datum.input_amount,
          has_receipt_datum(owner_out, own_ref, None),
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------- 2. INTENT NFT MINTING POLICY ---------------------

validator intent_nft(
  seed_utxo: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  escrow_script_hash: ScriptHash,
) {
  mint(rdmr: IntentNftRedeemer, own_policy: PolicyId, tx: Transaction) {
    let thread_name = derive_thread_name(seed_utxo)
    when rdmr is {
      MintIntent { out_ix } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let tx_ub = finite_upper_bound(tx.validity_range)
        expect Some(_) =
          list.find(tx.inputs, fn(inp) { inp.output_reference == seed_utxo })
        let escrow_out = output_at(tx.outputs, out_ix)
        expect InlineDatum(d) = escrow_out.datum
        expect datum: IntentDatum = d
        let thread_ac =
          AssetClass { policy_id: own_policy, asset_name: thread_name }
        and {
          !params.pause_protocol,
          minted_exact(tx.mint, own_policy, thread_name, 1),
          escrow_out.address.payment_credential == Script(escrow_script_hash),
          quantity_of(escrow_out.value, thread_ac) == 1,
          quantity_of(escrow_out.value, datum.input_asset) >= datum.input_amount,
          datum.intent_policy == own_policy,
          datum.thread_name == thread_name,
          datum.input_amount > 0,
          datum.min_output_amount > 0,
          datum.max_solver_fee_lovelace >= 0,
          datum.protocol_fee_bps >= 0,
          datum.protocol_fee_bps <= params.composer_fee_bps,
          datum.expires_at_ms > tx_ub,
        }
      }
      BurnIntent -> minted_exact(tx.mint, own_policy, thread_name, -1)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

fn sample_intent_datum(trigger: TriggerCondition) -> IntentDatum {
  let seed = mock_output_reference(0)
  IntentDatum {
    owner_cred: test_owner_cred(),
    recipient: test_owner_addr(),
    recipient_datum_tag: None,
    action_kind: StopLossRepay,
    input_asset: ada_asset,
    input_amount: 100_000_000,
    target_asset: test_usdm,
    min_output_amount: 50_000_000,
    trigger,
    max_solver_fee_lovelace: 2_000_000,
    protocol_fee_bps: 20,
    expires_at_ms: 2_000_000,
    intent_policy: test_intent_policy,
    thread_name: derive_thread_name(seed),
  }
}

fn intent_utxo(datum: IntentDatum) -> Output {
  Output {
    address: address.from_script(test_escrow_script_hash),
    value: from_lovelace(datum.input_amount + 2_000_000)
      |> add(datum.intent_policy, datum.thread_name, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

test create_intent_success() {
  let seed = mock_output_reference(0)
  let datum = sample_intent_datum(Immediate)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(seed)],
      outputs: [intent_utxo(datum)],
      mint: from_asset(datum.intent_policy, datum.thread_name, 1),
      validity_range: interval.between(1_000_000, 1_100_000),
    }
      |> with_settings(False)
  intent_nft.mint(
    seed,
    test_settings_policy,
    test_settings_token_name,
    test_escrow_script_hash,
    MintIntent { out_ix: 0 },
    test_intent_policy,
    tx,
  )
}

test execute_stoploss_with_fresh_oracle_success() {
  let own_ref = mock_output_reference(1)
  let trigger =
    PriceBelow {
      oracle_nft: test_oracle_nft,
      trigger_price_num: 55,
      trigger_price_denom: 100,
    }
  let datum = sample_intent_datum(trigger)
  // Oracle price = 0.50 <= 0.55, valid until 1_500_000 >= tx_ub (1_200_000)
  let oracle_in = mock_oracle_input(50, 100, 1_500_000)
  let expected_fee = 50_000_000 * 20 / 10_000
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: intent_utxo(datum) }],
      reference_inputs: [oracle_in],
      outputs: [
        Output {
          address: test_owner_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 50_000_000),
          datum: InlineDatum(
            OutputReceiptDatum { source_ref: own_ref, tag: None },
          ),
          reference_script: None,
        },
        Output {
          address: test_treasury_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, expected_fee),
          datum: InlineDatum(
            OutputReceiptDatum { source_ref: own_ref, tag: None },
          ),
          reference_script: None,
        },
      ],
      mint: from_asset(datum.intent_policy, datum.thread_name, -1),
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  // Notice with_settings prepends Settings at index 0, so oracle_in is at index 1.
  intent_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Execute {
      recipient_out_ix: 0,
      treasury_out_ix: Some(1),
      oracle_ref_ix: Some(1),
    },
    own_ref,
    tx,
  )
}

test execute_stoploss_fails_when_price_above_trigger() fail {
  let own_ref = mock_output_reference(1)
  let trigger =
    PriceBelow {
      oracle_nft: test_oracle_nft,
      trigger_price_num: 55,
      trigger_price_denom: 100,
    }
  let datum = sample_intent_datum(trigger)
  // Oracle price = 0.60 > 0.55 -> MUST FAIL (`A-I3`, `A-R4`)
  let oracle_in = mock_oracle_input(60, 100, 1_500_000)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: intent_utxo(datum) }],
      reference_inputs: [oracle_in],
      outputs: [
        Output {
          address: test_owner_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 50_000_000),
          datum: InlineDatum(
            OutputReceiptDatum { source_ref: own_ref, tag: None },
          ),
          reference_script: None,
        },
        Output {
          address: test_treasury_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 100_000),
          datum: InlineDatum(
            OutputReceiptDatum { source_ref: own_ref, tag: None },
          ),
          reference_script: None,
        },
      ],
      mint: from_asset(datum.intent_policy, datum.thread_name, -1),
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  intent_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Execute {
      recipient_out_ix: 0,
      treasury_out_ix: Some(1),
      oracle_ref_ix: Some(1),
    },
    own_ref,
    tx,
  )
}

test execute_fails_on_stale_oracle() fail {
  let own_ref = mock_output_reference(1)
  let trigger =
    PriceBelow {
      oracle_nft: test_oracle_nft,
      trigger_price_num: 55,
      trigger_price_denom: 100,
    }
  let datum = sample_intent_datum(trigger)
  // Oracle expired at 1_150_000 < tx_ub 1_200_000 -> MUST FAIL (`A-R2`)
  let oracle_in = mock_oracle_input(50, 100, 1_150_000)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: intent_utxo(datum) }],
      reference_inputs: [oracle_in],
      outputs: [
        Output {
          address: test_owner_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 50_000_000),
          datum: InlineDatum(
            OutputReceiptDatum { source_ref: own_ref, tag: None },
          ),
          reference_script: None,
        },
        Output {
          address: test_treasury_addr(),
          value: from_lovelace(2_000_000)
            |> add(test_usdm.policy_id, test_usdm.asset_name, 100_000),
          datum: InlineDatum(
            OutputReceiptDatum { source_ref: own_ref, tag: None },
          ),
          reference_script: None,
        },
      ],
      mint: from_asset(datum.intent_policy, datum.thread_name, -1),
      validity_range: interval.between(1_100_000, 1_200_000),
    }
      |> with_settings(False)
  intent_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Execute {
      recipient_out_ix: 0,
      treasury_out_ix: Some(1),
      oracle_ref_ix: Some(1),
    },
    own_ref,
    tx,
  )
}

test cancel_allowed_even_when_paused() {
  let own_ref = mock_output_reference(1)
  let datum = sample_intent_datum(Immediate)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: intent_utxo(datum) }],
      mint: from_asset(datum.intent_policy, datum.thread_name, -1),
      extra_signatories: [test_owner_vkh],
    }
      |> with_settings(True)
  intent_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Cancel,
    own_ref,
    tx,
  )
}

test cancel_fails_for_non_owner() fail {
  let own_ref = mock_output_reference(1)
  let datum = sample_intent_datum(Immediate)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: intent_utxo(datum) }],
      mint: from_asset(datum.intent_policy, datum.thread_name, -1),
      extra_signatories: [test_other_vkh],
    }
  intent_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Cancel,
    own_ref,
    tx,
  )
}

test refund_expired_permissionless_when_paused() {
  let own_ref = mock_output_reference(1)
  let datum = sample_intent_datum(Immediate)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: intent_utxo(datum) }],
      outputs: [
        Output {
          address: test_owner_addr(),
          value: from_lovelace(datum.input_amount),
          datum: InlineDatum(
            OutputReceiptDatum { source_ref: own_ref, tag: None },
          ),
          reference_script: None,
        },
      ],
      mint: from_asset(datum.intent_policy, datum.thread_name, -1),
      validity_range: interval.between(2_000_001, 2_100_000),
    }
      |> with_settings(True)
  intent_escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    RefundExpired { owner_out_ix: 0 },
    own_ref,
    tx,
  )
}
