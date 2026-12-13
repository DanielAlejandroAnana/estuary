use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{Finite, Interval, IntervalBound}
use aiken/primitive/bytearray
use cardano/assets.{
  AssetName, Assets, PolicyId, ada_asset_name, ada_policy_id, flatten,
  lovelace_of, quantity_of as assets_quantity_of,
}
use cardano/transaction.{Input, Output, OutputReference}

/// Canonical asset identifier (PolicyId + AssetName).
/// Native ADA is AssetClass { policy_id: "", asset_name: "" }.
pub type AssetClass {
  policy_id: PolicyId,
  asset_name: AssetName,
}

/// CP-AMM Pool Datum shared between `pool.ak` and `loan.ak` (`#3` LP valuation).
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

pub fn net_reserve(val: Assets, asset: AssetClass, reserved_ada: Int) -> Int {
  let raw = quantity_of(val, asset)
  if is_ada(asset) {
    raw - reserved_ada
  } else {
    raw
  }
}

/// Read-only CIP-31 oracle price feed datum (`price = price_num / price_denom`).
pub type OracleDatum {
  price_num: Int,
  price_denom: Int,
  valid_until_ms: Int,
}

/// Inline datum tag attached to recipient/treasury outputs to prevent
/// double-satisfaction across batched transactions (`A-R1`, `L-R1`).
pub type OutputReceiptDatum {
  source_ref: OutputReference,
  tag: Option<ByteArray>,
}

pub const ada_asset: AssetClass =
  AssetClass { policy_id: ada_policy_id, asset_name: ada_asset_name }

pub fn is_ada(asset: AssetClass) -> Bool {
  asset.policy_id == ada_policy_id && asset.asset_name == ada_asset_name
}

/// Strict lexicographic canonical ordering for AMM pool pairs (`asset_a < asset_b`).
pub fn asset_lt(a: AssetClass, b: AssetClass) -> Bool {
  when bytearray.compare(a.policy_id, b.policy_id) is {
    Less -> True
    Greater -> False
    Equal -> bytearray.compare(a.asset_name, b.asset_name) == Less
  }
}

/// Quantity of `asset` held inside `val` (handles ADA and native tokens uniformly).
pub fn quantity_of(val: Assets, asset: AssetClass) -> Int {
  if is_ada(asset) {
    lovelace_of(val)
  } else {
    assets_quantity_of(val, asset.policy_id, asset.asset_name)
  }
}

/// Derive a deterministic 32-byte unique thread NFT name from a one-shot seed UTxO.
pub fn derive_thread_name(seed: OutputReference) -> AssetName {
  blake2b_256(cbor.serialise(seed))
}

/// Require a finite transaction validity lower bound and return its POSIX ms value.
pub fn finite_lower_bound(range: Interval) -> Int {
  expect IntervalBound { bound_type: Finite(lb), .. } = range.lower_bound
  lb
}

/// Require a finite transaction validity upper bound and return its POSIX ms value.
pub fn finite_upper_bound(range: Interval) -> Int {
  expect IntervalBound { bound_type: Finite(ub), .. } = range.upper_bound
  ub
}

/// Indexed lookup in `tx.outputs`. Halts if `ix` is out of bounds.
pub fn output_at(outputs: List<Output>, ix: Int) -> Output {
  expect Some(out) = list.at(outputs, ix)
  out
}

/// Indexed lookup in `tx.reference_inputs`. Halts if `ix` is out of bounds.
pub fn ref_input_at(ref_inputs: List<Input>, ix: Int) -> Input {
  expect Some(inp) = list.at(ref_inputs, ix)
  inp
}

/// Indexed lookup in `tx.inputs`. Halts if `ix` is out of bounds.
pub fn input_at(inputs: List<Input>, ix: Int) -> Input {
  expect Some(inp) = list.at(inputs, ix)
  inp
}

/// Verify that `mint` under `policy_id` contains ONLY `(token_name, expected_qty)`
/// (or nothing if `expected_qty == 0`).
pub fn minted_exact(
  mint: Assets,
  policy_id: PolicyId,
  token_name: AssetName,
  expected_qty: Int,
) -> Bool {
  let pairs =
    mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
  if expected_qty == 0 {
    pairs == []
  } else {
    when pairs is {
      [Pair(name, qty)] -> name == token_name && qty == expected_qty
      _ -> False
    }
  }
}

/// Ensure a Pool UTxO carries ONLY ADA, `pool_nft`, `asset_a`, and `asset_b`
/// (prevents foreign token smuggling / dust pollution, `P-R5`).
pub fn has_only_pool_assets(
  val: Assets,
  pool_nft: AssetClass,
  asset_a: AssetClass,
  asset_b: AssetClass,
) -> Bool {
  list.all(
    flatten(val),
    fn(triple) {
      let (pid, name, _qty) = triple
      let ac = AssetClass { policy_id: pid, asset_name: name }
      is_ada(ac) || ac == pool_nft || ac == asset_a || ac == asset_b
    },
  )
}
