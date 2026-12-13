use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/math
use cardano/address.{Script}
use cardano/assets.{
  AssetName, PolicyId, add, from_asset, from_lovelace, zero,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_lp_policy, test_owner_addr,
  test_pool_nft_policy, test_pool_script_hash, test_settings_policy,
  test_settings_token_name, test_usdm, with_settings,
}
use protocol_settings
use types.{
  AssetClass, ada_asset, asset_lt, derive_thread_name, has_only_pool_assets,
  is_ada, minted_exact, output_at, quantity_of,
}

// Estuary Constant-Product AMM (CP-AMM) Validators — see `spec/pools-swaps.md`.
// Zero-cycle architecture:
//   1. `pool_spend(settings_policy, settings_token_name)` -> shared pool script hash
//   2. `pool_nft(seed_utxo, settings_policy, settings_token_name, pool_script_hash)` -> unique Pool NFT policy
//   3. `lp_mint(pool_nft, pool_script_hash)` -> Pool LP token policy

pub const minimum_liquidity: Int = 1_000

pub const lp_token_name: AssetName = "ESTUARY_LP"

pub const bps_denom: Int = 10_000

pub type PoolDatum {
  pool_nft: AssetClass,
  lp_policy: PolicyId,
  asset_a: AssetClass,
  asset_b: AssetClass,
  /// Min-UTxO ADA reserved for ledger validity (excluded from R_a when asset_a == ADA).
  reserved_ada: Int,
  /// Total LP shares including permanently locked `minimum_liquidity = 1_000`.
  total_lp_shares: Int,
  /// Swap fee in basis points [1, 1000] (denom = 10_000).
  fee_bps: Int,
}

pub type SwapDirection {
  AToB
  BToA
}

pub type PoolRedeemer {
  Swap { direction: SwapDirection, min_out: Int, out_ix: Int }
  Deposit { min_lp: Int, out_ix: Int }
  Withdraw { min_a: Int, min_b: Int, out_ix: Int }
}

pub type PoolNftRedeemer {
  CreatePool { pool_out_ix: Int }
}

pub fn net_reserve(val: assets.Assets, asset: AssetClass, reserved_ada: Int) -> Int {
  let raw = quantity_of(val, asset)
  if is_ada(asset) {
    raw - reserved_ada
  } else {
    raw
  }
}

/// Pure constant-product invariant check without division (`P-I2`, `P-R4`):
/// `(r_in * 10_000 + delta_in * (10_000 - fee_bps)) * r_out_after >= r_in * r_out * 10_000`.
pub fn check_swap_k(
  r_in: Int,
  r_out: Int,
  r_in_after: Int,
  r_out_after: Int,
  fee_bps: Int,
  min_out: Int,
) -> Bool {
  let delta_in = r_in_after - r_in
  let delta_out = r_out - r_out_after
  let effective_in = delta_in * ( bps_denom - fee_bps )
  and {
    delta_in > 0,
    delta_out > 0,
    delta_out >= min_out,
    r_out_after > 0,
    ( r_in * bps_denom + effective_in ) * r_out_after >= r_in * r_out * bps_denom,
  }
}

/// Floor LP shares minted on deposit (`P-R4`).
pub fn calc_deposit_lp(
  r_a: Int,
  r_b: Int,
  delta_a: Int,
  delta_b: Int,
  total_lp: Int,
) -> Int {
  let lp_a = delta_a * total_lp / r_a
  let lp_b = delta_b * total_lp / r_b
  math.min(lp_a, lp_b)
}

// --------------------------- 1. POOL SPEND VALIDATOR --------------------------

validator pool_spend(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum_opt: Option<PoolDatum>,
    redeemer: PoolRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own_input.output.address.payment_credential

    let r_a = net_reserve(own_input.output.value, datum.asset_a, datum.reserved_ada)
    let r_b = net_reserve(own_input.output.value, datum.asset_b, datum.reserved_ada)
    let out_ix =
      when redeemer is {
        Swap { out_ix, .. } -> out_ix
        Deposit { out_ix, .. } -> out_ix
        Withdraw { out_ix, .. } -> out_ix
      }
    let cont_out = output_at(tx.outputs, out_ix)
    expect InlineDatum(cont_datum_data) = cont_out.datum
    expect cont_datum: PoolDatum = cont_datum_data

    let r_a_after = net_reserve(cont_out.value, datum.asset_a, datum.reserved_ada)
    let r_b_after = net_reserve(cont_out.value, datum.asset_b, datum.reserved_ada)

    // Common continuation invariants (`P-I1`, `P-I4`, `P-I5`, `P-R2`, `P-R5`)
    let common_ok =
      and {
        quantity_of(own_input.output.value, datum.pool_nft) == 1,
        cont_out.address.payment_credential == Script(own_hash),
        quantity_of(cont_out.value, datum.pool_nft) == 1,
        has_only_pool_assets(
          cont_out.value,
          datum.pool_nft,
          datum.asset_a,
          datum.asset_b,
        ),
        cont_datum.pool_nft == datum.pool_nft,
        cont_datum.lp_policy == datum.lp_policy,
        cont_datum.asset_a == datum.asset_a,
        cont_datum.asset_b == datum.asset_b,
        cont_datum.reserved_ada == datum.reserved_ada,
        cont_datum.fee_bps == datum.fee_bps,
        r_a > 0,
        r_b > 0,
        r_a_after > 0,
        r_b_after > 0,
        cont_datum.total_lp_shares >= minimum_liquidity,
      }

    expect common_ok

    when redeemer is {
      Swap { direction, min_out, .. } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let no_lp_mint = minted_exact(tx.mint, datum.lp_policy, lp_token_name, 0)
        let k_ok =
          when direction is {
            AToB ->
              check_swap_k(r_a, r_b, r_a_after, r_b_after, datum.fee_bps, min_out)
            BToA ->
              check_swap_k(r_b, r_a, r_b_after, r_a_after, datum.fee_bps, min_out)
          }
        and {
          !params.pause_protocol,
          no_lp_mint,
          k_ok,
          cont_datum.total_lp_shares == datum.total_lp_shares,
        }
      }

      Deposit { min_lp, .. } -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        let delta_a = r_a_after - r_a
        let delta_b = r_b_after - r_b
        let minted_lp =
          calc_deposit_lp(r_a, r_b, delta_a, delta_b, datum.total_lp_shares)
        and {
          !params.pause_protocol,
          delta_a > 0,
          delta_b > 0,
          minted_lp > 0,
          minted_lp >= min_lp,
          minted_exact(tx.mint, datum.lp_policy, lp_token_name, minted_lp),
          cont_datum.total_lp_shares == datum.total_lp_shares + minted_lp,
        }
      }

      // Pause-exempt (`S-I3`, `P-C3`): LPs can always exit with proportional reserves.
      Withdraw { min_a, min_b, .. } -> {
        expect [Pair(name, qty)] =
          tx.mint
            |> assets.tokens(datum.lp_policy)
            |> dict.to_pairs()
        let burned_lp = 0 - qty
        let max_out_a = burned_lp * r_a / datum.total_lp_shares
        let max_out_b = burned_lp * r_b / datum.total_lp_shares
        let actual_out_a = r_a - r_a_after
        let actual_out_b = r_b - r_b_after
        and {
          name == lp_token_name,
          burned_lp > 0,
          datum.total_lp_shares - burned_lp >= minimum_liquidity,
          actual_out_a >= 0,
          actual_out_b >= 0,
          actual_out_a <= max_out_a,
          actual_out_b <= max_out_b,
          actual_out_a >= min_a,
          actual_out_b >= min_b,
          cont_datum.total_lp_shares == datum.total_lp_shares - burned_lp,
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------- 2. POOL NFT MINTING POLICY -----------------------

validator pool_nft(
  seed_utxo: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  pool_script_hash: ScriptHash,
) {
  mint(rdmr: PoolNftRedeemer, own_policy: PolicyId, tx: Transaction) {
    let params = protocol_settings.read(tx, settings_policy, settings_token_name)
    let CreatePool { pool_out_ix } = rdmr
    let nft_name = derive_thread_name(seed_utxo)
    let pool_nft_ac = AssetClass { policy_id: own_policy, asset_name: nft_name }

    expect Some(_) =
      list.find(tx.inputs, fn(inp) { inp.output_reference == seed_utxo })
    let pool_out = output_at(tx.outputs, pool_out_ix)
    expect InlineDatum(datum_data) = pool_out.datum
    expect datum: PoolDatum = datum_data

    let r_a = net_reserve(pool_out.value, datum.asset_a, datum.reserved_ada)
    let r_b = net_reserve(pool_out.value, datum.asset_b, datum.reserved_ada)
    let init_lp_minted = datum.total_lp_shares - minimum_liquidity

    and {
      !params.pause_protocol,
      minted_exact(tx.mint, own_policy, nft_name, 1),
      pool_out.address.payment_credential == Script(pool_script_hash),
      quantity_of(pool_out.value, pool_nft_ac) == 1,
      has_only_pool_assets(pool_out.value, pool_nft_ac, datum.asset_a, datum.asset_b),
      datum.pool_nft == pool_nft_ac,
      asset_lt(datum.asset_a, datum.asset_b),
      datum.reserved_ada >= 0,
      datum.fee_bps >= 1,
      datum.fee_bps <= protocol_settings.max_swap_fee_bps,
      r_a > 0,
      r_b > 0,
      datum.total_lp_shares > minimum_liquidity,
      math.is_sqrt(r_a * r_b, datum.total_lp_shares),
      minted_exact(tx.mint, datum.lp_policy, lp_token_name, init_lp_minted),
    }
  }

  else(_) {
    fail
  }
}

// --------------------------- 3. LP TOKEN MINTING POLICY -----------------------

validator lp_mint(pool_nft_asset: AssetClass, pool_script_hash: ScriptHash) {
  mint(_rdmr: Data, own_policy: PolicyId, tx: Transaction) {
    // Either `CreatePool` (pool_nft minted +1 into pool_script_hash with lp_policy == own_policy)
    // OR `Deposit`/`Withdraw` (pool UTxO holding pool_nft at pool_script_hash is spent).
    let is_create =
      and {
        minted_exact(
          tx.mint,
          pool_nft_asset.policy_id,
          pool_nft_asset.asset_name,
          1,
        ),
        list.any(
          tx.outputs,
          fn(out) {
            when out.datum is {
              InlineDatum(d) ->
                if out.address.payment_credential == Script(pool_script_hash) && quantity_of(
                  out.value,
                  pool_nft_asset,
                ) == 1 {
                  expect pd: PoolDatum = d
                  pd.lp_policy == own_policy
                } else {
                  False
                }
              _ -> False
            }
          },
        ),
      }
    let is_pool_spend =
      list.any(
        tx.inputs,
        fn(inp) {
          inp.output.address.payment_credential == Script(pool_script_hash) && quantity_of(
            inp.output.value,
            pool_nft_asset,
          ) == 1
        },
      )
    is_create || is_pool_spend
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

fn sample_pool_nft() -> AssetClass {
  AssetClass {
    policy_id: test_pool_nft_policy,
    asset_name: derive_thread_name(mock_output_reference(0)),
  }
}

fn sample_pool_datum(total_lp_shares: Int) -> PoolDatum {
  PoolDatum {
    pool_nft: sample_pool_nft(),
    lp_policy: test_lp_policy,
    asset_a: ada_asset,
    asset_b: test_usdm,
    reserved_ada: 2_000_000,
    total_lp_shares,
    fee_bps: 30,
  }
}

fn pool_output(r_a: Int, r_b: Int, datum: PoolDatum) -> Output {
  Output {
    address: address.from_script(test_pool_script_hash),
    value: from_lovelace(r_a + datum.reserved_ada)
      |> add(datum.pool_nft.policy_id, datum.pool_nft.asset_name, 1)
      |> add(datum.asset_b.policy_id, datum.asset_b.asset_name, r_b),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

test create_pool_success() {
  let seed = mock_output_reference(0)
  let r_a = 100_000_000
  let r_b = 100_000_000
  let total_lp = 100_000_000
  let datum = sample_pool_datum(total_lp)
  let nft = sample_pool_nft()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(seed)],
      outputs: [pool_output(r_a, r_b, datum)],
      mint: from_asset(nft.policy_id, nft.asset_name, 1)
        |> add(test_lp_policy, lp_token_name, total_lp - minimum_liquidity),
    }
      |> with_settings(False)
  pool_nft.mint(
    seed,
    test_settings_policy,
    test_settings_token_name,
    test_pool_script_hash,
    CreatePool { pool_out_ix: 0 },
    test_pool_nft_policy,
    tx,
  ) && lp_mint.mint(nft, test_pool_script_hash, Void, test_lp_policy, tx)
}

test create_pool_fails_when_paused() fail {
  let seed = mock_output_reference(0)
  let total_lp = 100_000_000
  let datum = sample_pool_datum(total_lp)
  let nft = sample_pool_nft()
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(seed)],
      outputs: [pool_output(100_000_000, 100_000_000, datum)],
      mint: from_asset(nft.policy_id, nft.asset_name, 1)
        |> add(test_lp_policy, lp_token_name, total_lp - minimum_liquidity),
    }
      |> with_settings(True)
  pool_nft.mint(
    seed,
    test_settings_policy,
    test_settings_token_name,
    test_pool_script_hash,
    CreatePool { pool_out_ix: 0 },
    test_pool_nft_policy,
    tx,
  )
}

test swap_a_to_b_success() {
  let own_ref = mock_output_reference(1)
  let datum = sample_pool_datum(100_000_000)
  let r_a = 100_000_000
  let r_b = 100_000_000
  let delta_a = 10_000_000
  // Exact floor output: (10M * 9970 * 100M) / (100M * 10000 + 10M * 9970) = 9_066_108
  let delta_b = 9_066_108
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input { output_reference: own_ref, output: pool_output(r_a, r_b, datum) },
      ],
      outputs: [pool_output(r_a + delta_a, r_b - delta_b, datum)],
      mint: zero,
    }
      |> with_settings(False)
  pool_spend.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Swap { direction: AToB, min_out: 9_000_000, out_ix: 0 },
    own_ref,
    tx,
  )
}

test swap_fails_on_k_violation() fail {
  let own_ref = mock_output_reference(1)
  let datum = sample_pool_datum(100_000_000)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: own_ref,
          output: pool_output(100_000_000, 100_000_000, datum),
        },
      ],
      // Taking 1 extra token above exact k-bound must fail!
      outputs: [pool_output(110_000_000, 100_000_000 - 9_066_109, datum)],
      mint: zero,
    }
      |> with_settings(False)
  pool_spend.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Swap { direction: AToB, min_out: 9_000_000, out_ix: 0 },
    own_ref,
    tx,
  )
}

test swap_fails_when_paused() fail {
  let own_ref = mock_output_reference(1)
  let datum = sample_pool_datum(100_000_000)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: own_ref,
          output: pool_output(100_000_000, 100_000_000, datum),
        },
      ],
      outputs: [pool_output(110_000_000, 100_000_000 - 9_066_108, datum)],
      mint: zero,
    }
      |> with_settings(True)
  pool_spend.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Swap { direction: AToB, min_out: 9_000_000, out_ix: 0 },
    own_ref,
    tx,
  )
}

test deposit_success() {
  let own_ref = mock_output_reference(1)
  let datum = sample_pool_datum(100_000_000)
  let next_datum = sample_pool_datum(110_000_000)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: own_ref,
          output: pool_output(100_000_000, 100_000_000, datum),
        },
      ],
      outputs: [pool_output(110_000_000, 110_000_000, next_datum)],
      mint: from_asset(test_lp_policy, lp_token_name, 10_000_000),
    }
      |> with_settings(False)
  pool_spend.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Deposit { min_lp: 10_000_000, out_ix: 0 },
    own_ref,
    tx,
  ) && lp_mint.mint(
    sample_pool_nft(),
    test_pool_script_hash,
    Void,
    test_lp_policy,
    tx,
  )
}

test withdraw_allowed_even_when_paused() {
  let own_ref = mock_output_reference(1)
  let datum = sample_pool_datum(100_000_000)
  let next_datum = sample_pool_datum(90_000_000)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: own_ref,
          output: pool_output(100_000_000, 100_000_000, datum),
        },
      ],
      outputs: [
        pool_output(90_000_000, 90_000_000, next_datum),
        Output {
          address: test_owner_addr(),
          value: from_lovelace(10_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: from_asset(test_lp_policy, lp_token_name, -10_000_000),
    }
      |> with_settings(True)
  pool_spend.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Withdraw { min_a: 10_000_000, min_b: 10_000_000, out_ix: 0 },
    own_ref,
    tx,
  )
}

test withdraw_fails_below_minimum_liquidity() fail {
  let own_ref = mock_output_reference(1)
  let datum = sample_pool_datum(10_000)
  let next_datum = sample_pool_datum(500)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: own_ref,
          output: pool_output(10_000, 10_000, datum),
        },
      ],
      outputs: [pool_output(500, 500, next_datum)],
      mint: from_asset(test_lp_policy, lp_token_name, -9_500),
    }
  pool_spend.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum),
    Withdraw { min_a: 1, min_b: 1, out_ix: 0 },
    own_ref,
    tx,
  )
}

// Property test (`P-I2`, `P-R4`): across small, balanced, whale, and skewed pools,
// floor swap output ALWAYS preserves k, and +1 token ALWAYS violates k.
test property_swap_k_monotonicity() {
  let cases =
    [
      (100_000, 100_000, 1_000, 30),
      (100_000_000, 50_000_000, 10_000_000, 30),
      (5_000_000_000, 200_000_000, 1_234_567, 25),
      (1_000_000_000, 9_000_000_000, 500_000_000, 100),
      (10_000_000_000, 10_000_000_000, 999_999, 5),
    ]
  list.all(
    cases,
    fn(c) {
      let (r_in, r_out, delta_in, fee_bps) = c
      let effective_in = delta_in * ( bps_denom - fee_bps )
      let max_out = effective_in * r_out / ( r_in * bps_denom + effective_in )
      and {
        max_out > 0,
        max_out < r_out,
        check_swap_k(r_in, r_out, r_in + delta_in, r_out - max_out, fee_bps, 1),
        !check_swap_k(
          r_in,
          r_out,
          r_in + delta_in,
          r_out - ( max_out + 1 ),
          fee_bps,
          1,
        ),
      }
    },
  )
}
