import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ADA_ASSET,
  assetLt,
  calcDepositLpShares,
  calcFarmReward,
  calcLoanHealthFactorBps,
  calcLpCollateralValue,
  calcWithdrawAmounts,
  cip30HexToBech32,
  decodeCip30BalanceLovelace,
  detectCrossDexArbitrage,
  findBestMultiDexRoute,
  isqrt,
  quoteConstantProductSwap,
  type DexPoolSnapshot,
} from "./index.js";

describe("@estuary/shared exact BigInt DeFi math", () => {
  it("matches Aiken pool.ak swap floor output bit-for-bit", () => {
    const q = quoteConstantProductSwap(100_000_000n, 100_000_000n, 10_000_000n, 30n);
    assert.equal(q.amountOut, 9_066_108n);
    assert.equal(q.feeAmount, 30_000n);
  });

  it("computes deposit/withdraw shares and enforces MINIMUM_LIQUIDITY", () => {
    assert.equal(isqrt(100_000_000n * 100_000_000n), 100_000_000n);
    assert.equal(
      calcDepositLpShares(100_000_000n, 100_000_000n, 10_000_000n, 10_000_000n, 100_000_000n),
      10_000_000n,
    );
    assert.deepEqual(
      calcWithdrawAmounts(100_000_000n, 100_000_000n, 10_000_000n, 100_000_000n),
      { outA: 10_000_000n, outB: 10_000_000n },
    );
    assert.throws(() => calcWithdrawAmounts(10_000n, 10_000n, 9_500n, 10_000n));
  });

  it("orders ADA before any native token canonically", () => {
    assert.equal(assetLt(ADA_ASSET, { policyId: "aa".repeat(28), assetName: "5553444d" }), true);
  });

  it("finds split route outperforming single-pool route on large swaps", () => {
    const pools: DexPoolSnapshot[] = [
      {
        id: "1",
        dexName: "estuary",
        poolId: "pool-a",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: 500_000_000n,
        reserveB: 500_000_000n,
        feeBps: 30n,
        batcherFeeLovelace: 0n,
        utxoRef: "tx1#0",
        slot: 100,
      },
      {
        id: "2",
        dexName: "minswap",
        poolId: "pool-b",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: 500_000_000n,
        reserveB: 500_000_000n,
        feeBps: 30n,
        batcherFeeLovelace: 1_500_000n,
        utxoRef: "tx2#0",
        slot: 100,
      },
    ];
    const plan = findBestMultiDexRoute(pools, "lovelace", "usdm", 200_000_000n);
    if (!plan) throw new Error("expected route plan");
    assert.equal(plan.legs.length, 2);
    const single = quoteConstantProductSwap(500_000_000n, 500_000_000n, 200_000_000n, 30n);
    assert.ok(plan.grossAmountOut > single.amountOut);
  });

  it("detects profitable cross-DEX arbitrage and filters out fee-eroded micro arbs", () => {
    const pools: DexPoolSnapshot[] = [
      {
        id: "1",
        dexName: "estuary",
        poolId: "pool-cheap-usdm",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: 100_000_000n,
        reserveB: 200_000_000n, // 1 ADA = 2 USDM
        feeBps: 30n,
        batcherFeeLovelace: 0n,
        utxoRef: "tx1#0",
        slot: 100,
      },
      {
        id: "2",
        dexName: "estuary-2",
        poolId: "pool-expensive-usdm",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: 200_000_000n,
        reserveB: 100_000_000n, // 1 USDM = 2 ADA
        feeBps: 30n,
        batcherFeeLovelace: 0n,
        utxoRef: "tx2#0",
        slot: 100,
      },
    ];
    const arbs = detectCrossDexArbitrage(pools, "lovelace", "usdm", 50_000_000n, 1_000_000n);
    assert.equal(arbs.length, 1);
    assert.equal(arbs[0]!.buyPoolId, "pool-cheap-usdm");
    assert.equal(arbs[0]!.sellPoolId, "pool-expensive-usdm");
    assert.ok(arbs[0]!.netProfit > 1_000_000n);

    // Same pools with huge batcher fees should be filtered out (E-I2 / E-R2)
    const highFeePools = pools.map((p) => ({ ...p, batcherFeeLovelace: 100_000_000n }));
    const filtered = detectCrossDexArbitrage(
      highFeePools,
      "lovelace",
      "usdm",
      50_000_000n,
      1_000_000n,
    );
    assert.equal(filtered.length, 0);
  });

  it("decodes CIP-30 hex addresses to Bech32 and CBOR balances to lovelace", () => {
    const decoded = cip30HexToBech32(`60${"00".repeat(28)}`);
    assert.equal(decoded.bech32, "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t");
    assert.equal(decoded.networkId, 0);
    assert.equal(decoded.paymentKeyHash, "00".repeat(28));

    assert.equal(decodeCip30BalanceLovelace("1a00989680"), 10_000_000n);
    assert.equal(decodeCip30BalanceLovelace("821b00000002540be400a0"), 10_000_000_000n);
  });

  it("matches Aiken loan.ak LP collateral valuation, health factor, and staking.ak farm reward math", () => {
    const colVal = calcLpCollateralValue(50_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 40n, 100n);
    assert.equal(colVal, 7_000_000_000n);
    const hf = calcLoanHealthFactorBps(colVal, 66_000_000n * 100n, 8_000n);
    assert.ok(hf < 10_000n);

    const healthyCol = calcLpCollateralValue(50_000_000n, 100_000_000n, 100_000_000n, 100_000_000n, 100n, 100n);
    assert.ok(calcLoanHealthFactorBps(healthyCol, 66_000_000n * 100n, 8_000n) >= 10_000n);

    assert.equal(calcFarmReward(100_000_000n, 100_000n, 1n, 1_000_000n), 10_000_000n);
  });
});
