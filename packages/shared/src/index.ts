// @estuary/shared — Exact BigInt DeFi Math, Canonical Assets & API DTOs (`ARCH-I1`)

export const BPS_DENOM = 10_000n;
export const MINIMUM_LIQUIDITY = 1_000n;
export const LP_TOKEN_NAME_UTF8 = "ESTUARY_LP";
export const LP_TOKEN_NAME_HEX = "455354554152595f4c50";

export type AssetClass = {
  policyId: string;
  assetName: string; // hex-encoded
};

export const ADA_ASSET: AssetClass = { policyId: "", assetName: "" };

export function isAda(asset: AssetClass): boolean {
  return asset.policyId === "" && asset.assetName === "";
}

export function assetToUnit(asset: AssetClass): string {
  return isAda(asset) ? "lovelace" : `${asset.policyId}${asset.assetName}`;
}

export function unitToAsset(unit: string): AssetClass {
  if (unit === "lovelace" || unit === "") return ADA_ASSET;
  if (unit.length < 56) throw new Error(`Invalid native asset unit: ${unit}`);
  return { policyId: unit.slice(0, 56), assetName: unit.slice(56) };
}

function compareHexBytes(aHex: string, bHex: string): number {
  const a = aHex.toLowerCase();
  const b = bHex.toLowerCase();
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 2) {
    const ba = parseInt(a.slice(i, i + 2), 16);
    const bb = parseInt(b.slice(i, i + 2), 16);
    if (ba !== bb) return ba - bb;
  }
  return a.length - b.length;
}

/** Lexicographic byte ordering matching Aiken `types.asset_lt` (browser + Node safe). */
export function assetLt(a: AssetClass, b: AssetClass): boolean {
  const cmpPolicy = compareHexBytes(a.policyId, b.policyId);
  if (cmpPolicy !== 0) return cmpPolicy < 0;
  return compareHexBytes(a.assetName, b.assetName) < 0;
}

export function canonicalPair(a: AssetClass, b: AssetClass): [AssetClass, AssetClass] {
  if (a.policyId === b.policyId && a.assetName === b.assetName) {
    throw new Error("Pool pair assets must be distinct");
  }
  return assetLt(a, b) ? [a, b] : [b, a];
}

/** Strict exact decimal-string -> bigint parser (`ARCH-I1`). */
export function parseBigIntString(value: string, fieldName = "amount"): bigint {
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`${fieldName} must be an integer decimal string, got "${value}"`);
  }
  return BigInt(value);
}

/** Integer square root `floor(sqrt(n))` matching Aiken `math.is_sqrt`. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of negative integer");
  if (n < 2n) return n;
  let x0 = n;
  let x1 = (x0 + 1n) >> 1n;
  while (x1 < x0) {
    x0 = x1;
    x1 = (x0 + n / x0) >> 1n;
  }
  return x0;
}

// ------------------------- CP-AMM EXACT MATH (`pools-swaps.md`) -------------------------

export type SwapQuoteResult = {
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  priceImpactBps: number;
};

/** Exact CP-AMM swap quote matching `pool.ak` (`P-I2`, `P-R4`). */
export function quoteConstantProductSwap(
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
  feeBps: bigint,
): SwapQuoteResult {
  if (reserveIn <= 0n || reserveOut <= 0n) throw new Error("Reserves must be positive");
  if (amountIn <= 0n) throw new Error("amountIn must be positive");
  if (feeBps < 0n || feeBps > 1_000n) throw new Error("feeBps out of bounds [0, 1000]");

  const effectiveIn = amountIn * (BPS_DENOM - feeBps);
  const numerator = effectiveIn * reserveOut;
  const denominator = reserveIn * BPS_DENOM + effectiveIn;
  const amountOut = numerator / denominator;
  const feeAmount = (amountIn * feeBps) / BPS_DENOM;

  // Spot output without impact/fee for price impact bps estimation
  const idealOut = (amountIn * reserveOut) / reserveIn;
  const impactBps =
    idealOut > 0n && idealOut >= amountOut
      ? Number(((idealOut - amountOut) * BPS_DENOM) / idealOut)
      : 0;

  return { amountIn, amountOut, feeAmount, priceImpactBps: impactBps };
}

export function calcDepositLpShares(
  reserveA: bigint,
  reserveB: bigint,
  deltaA: bigint,
  deltaB: bigint,
  totalLpShares: bigint,
): bigint {
  if (reserveA <= 0n || reserveB <= 0n || totalLpShares <= 0n) {
    throw new Error("Pool state must be positive");
  }
  const lpA = (deltaA * totalLpShares) / reserveA;
  const lpB = (deltaB * totalLpShares) / reserveB;
  return lpA < lpB ? lpA : lpB;
}

export function calcWithdrawAmounts(
  reserveA: bigint,
  reserveB: bigint,
  burnedLp: bigint,
  totalLpShares: bigint,
): { outA: bigint; outB: bigint } {
  if (burnedLp <= 0n || totalLpShares - burnedLp < MINIMUM_LIQUIDITY) {
    throw new Error("Withdraw violates MINIMUM_LIQUIDITY floor");
  }
  return {
    outA: (burnedLp * reserveA) / totalLpShares,
    outB: (burnedLp * reserveB) / totalLpShares,
  };
}

// ------------------ STRATEGY #8 MULTI-DEX ROUTER & ARB MATH (`execution-engine.md`) ------------------

export type DexPoolSnapshot = {
  id: string;
  dexName: string; // "estuary" | "minswap" | "wingriders" | "sundaeswap" | "splash"
  poolId: string;
  assetA: string; // unit ("lovelace" or policy+hex)
  assetB: string;
  reserveA: bigint;
  reserveB: bigint;
  feeBps: bigint;
  batcherFeeLovelace: bigint;
  utxoRef: string;
  slot: number;
};

export type RouteLeg = {
  poolId: string;
  dexName: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  batcherFeeLovelace: bigint;
};

export type RoutePlan = {
  inputAsset: string;
  outputAsset: string;
  totalAmountIn: bigint;
  grossAmountOut: bigint;
  totalBatcherFeeLovelace: bigint;
  estimatedTxFeeLovelace: bigint;
  /** Output net of batcher/tx fees when outputAsset == "lovelace", else grossAmountOut. */
  netSortableScore: bigint;
  legs: RouteLeg[];
};

export const DEFAULT_ESTIMATED_TX_FEE_LOVELACE = 350_000n;

function poolReservesForDirection(
  pool: DexPoolSnapshot,
  inputAsset: string,
  outputAsset: string,
): { rIn: bigint; rOut: bigint } | null {
  if (pool.assetA === inputAsset && pool.assetB === outputAsset) {
    return { rIn: pool.reserveA, rOut: pool.reserveB };
  }
  if (pool.assetB === inputAsset && pool.assetA === outputAsset) {
    return { rIn: pool.reserveB, rOut: pool.reserveA };
  }
  return null;
}

/**
 * Multi-DEX Route Optimizer (`E-I1`, `E-R2`):
 * Evaluates all direct single-pool routes and 2-pool split routes (10%..90% grid),
 * deducting flat batcher fees + tx fee when comparing net execution value.
 */
export function findBestMultiDexRoute(
  pools: DexPoolSnapshot[],
  inputAsset: string,
  outputAsset: string,
  amountIn: bigint,
  estimatedTxFeeLovelace = DEFAULT_ESTIMATED_TX_FEE_LOVELACE,
): RoutePlan | null {
  if (amountIn <= 0n) return null;

  const candidates = pools
    .map((pool) => ({ pool, dir: poolReservesForDirection(pool, inputAsset, outputAsset) }))
    .filter(
      (c): c is { pool: DexPoolSnapshot; dir: { rIn: bigint; rOut: bigint } } =>
        c.dir !== null && c.dir.rIn > 0n && c.dir.rOut > 0n,
    );

  if (candidates.length === 0) return null;

  let best: RoutePlan | null = null;

  const consider = (plan: RoutePlan) => {
    if (plan.grossAmountOut <= 0n) return;
    if (best === null || plan.netSortableScore > best.netSortableScore) {
      best = plan;
    }
  };

  // 1. Single-pool direct routes
  for (const { pool, dir } of candidates) {
    const q = quoteConstantProductSwap(dir.rIn, dir.rOut, amountIn, pool.feeBps);
    const totalFees = pool.batcherFeeLovelace + estimatedTxFeeLovelace;
    const score = outputAsset === "lovelace" ? q.amountOut - totalFees : q.amountOut;
    consider({
      inputAsset,
      outputAsset,
      totalAmountIn: amountIn,
      grossAmountOut: q.amountOut,
      totalBatcherFeeLovelace: pool.batcherFeeLovelace,
      estimatedTxFeeLovelace,
      netSortableScore: score,
      legs: [
        {
          poolId: pool.poolId,
          dexName: pool.dexName,
          amountIn,
          amountOut: q.amountOut,
          feeAmount: q.feeAmount,
          batcherFeeLovelace: pool.batcherFeeLovelace,
        },
      ],
    });
  }

  // 2. Two-pool split routes (10%..90% in 10% increments)
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      for (let pct = 10n; pct <= 90n; pct += 10n) {
        const inA = (amountIn * pct) / 100n;
        const inB = amountIn - inA;
        if (inA <= 0n || inB <= 0n) continue;
        const qA = quoteConstantProductSwap(a.dir.rIn, a.dir.rOut, inA, a.pool.feeBps);
        const qB = quoteConstantProductSwap(b.dir.rIn, b.dir.rOut, inB, b.pool.feeBps);
        const grossOut = qA.amountOut + qB.amountOut;
        const batcherSum = a.pool.batcherFeeLovelace + b.pool.batcherFeeLovelace;
        const score =
          outputAsset === "lovelace"
            ? grossOut - (batcherSum + estimatedTxFeeLovelace)
            : grossOut;
        consider({
          inputAsset,
          outputAsset,
          totalAmountIn: amountIn,
          grossAmountOut: grossOut,
          totalBatcherFeeLovelace: batcherSum,
          estimatedTxFeeLovelace,
          netSortableScore: score,
          legs: [
            {
              poolId: a.pool.poolId,
              dexName: a.pool.dexName,
              amountIn: inA,
              amountOut: qA.amountOut,
              feeAmount: qA.feeAmount,
              batcherFeeLovelace: a.pool.batcherFeeLovelace,
            },
            {
              poolId: b.pool.poolId,
              dexName: b.pool.dexName,
              amountIn: inB,
              amountOut: qB.amountOut,
              feeAmount: qB.feeAmount,
              batcherFeeLovelace: b.pool.batcherFeeLovelace,
            },
          ],
        });
      }
    }
  }

  return best;
}

export type ArbOpportunity = {
  baseAsset: string;
  quoteAsset: string;
  buyPoolId: string;
  buyDex: string;
  sellPoolId: string;
  sellDex: string;
  optimalAmountIn: bigint;
  intermediateQuoteOut: bigint;
  finalBaseOut: bigint;
  grossProfit: bigint;
  totalFeesLovelace: bigint;
  netProfit: bigint;
};

/**
 * Cross-DEX Arbitrage Detector (`E-I1`, `E-I2`, `E-R2`):
 * Evaluates all ordered pairs `(poolBuy, poolSell)` for a `(baseAsset, quoteAsset)` pair
 * using ternary search over exact bigint CP-AMM outputs to find optimal `delta_in`
 * maximizing `finalBaseOut - delta_in - fees`.
 */
export function detectCrossDexArbitrage(
  pools: DexPoolSnapshot[],
  baseAsset: string,
  quoteAsset: string,
  maxCapitalBase: bigint,
  minNetProfit: bigint,
  estimatedTxFeeLovelace = DEFAULT_ESTIMATED_TX_FEE_LOVELACE,
): ArbOpportunity[] {
  const matched = pools
    .map((pool) => ({ pool, dir: poolReservesForDirection(pool, baseAsset, quoteAsset) }))
    .filter(
      (c): c is { pool: DexPoolSnapshot; dir: { rIn: bigint; rOut: bigint } } =>
        c.dir !== null && c.dir.rIn > 0n && c.dir.rOut > 0n,
    );

  const results: ArbOpportunity[] = [];

  for (const buy of matched) {
    for (const sell of matched) {
      if (buy.pool.poolId === sell.pool.poolId) continue;

      const evalCycle = (amtIn: bigint) => {
        if (amtIn <= 0n) return { mid: 0n, out: 0n, gross: -1n };
        const leg1 = quoteConstantProductSwap(buy.dir.rIn, buy.dir.rOut, amtIn, buy.pool.feeBps);
        if (leg1.amountOut <= 0n) return { mid: 0n, out: 0n, gross: -1n };
        const leg2 = quoteConstantProductSwap(
          sell.dir.rOut,
          sell.dir.rIn,
          leg1.amountOut,
          sell.pool.feeBps,
        );
        return { mid: leg1.amountOut, out: leg2.amountOut, gross: leg2.amountOut - amtIn };
      };

      const upper = maxCapitalBase < buy.dir.rIn ? maxCapitalBase : buy.dir.rIn;
      let lo = 1n;
      let hi = upper;
      for (let iter = 0; iter < 60 && hi - lo > 2n; iter++) {
        const m1 = lo + (hi - lo) / 3n;
        const m2 = hi - (hi - lo) / 3n;
        if (evalCycle(m1).gross < evalCycle(m2).gross) {
          lo = m1;
        } else {
          hi = m2;
        }
      }

      let bestIn = lo;
      let bestEval = evalCycle(lo);
      for (let x = lo; x <= hi; x++) {
        const cur = evalCycle(x);
        if (cur.gross > bestEval.gross) {
          bestIn = x;
          bestEval = cur;
        }
      }

      const totalFees =
        buy.pool.batcherFeeLovelace + sell.pool.batcherFeeLovelace + estimatedTxFeeLovelace;
      const netProfit =
        baseAsset === "lovelace" ? bestEval.gross - totalFees : bestEval.gross;

      if (bestEval.gross > 0n && netProfit >= minNetProfit) {
        results.push({
          baseAsset,
          quoteAsset,
          buyPoolId: buy.pool.poolId,
          buyDex: buy.pool.dexName,
          sellPoolId: sell.pool.poolId,
          sellDex: sell.pool.dexName,
          optimalAmountIn: bestIn,
          intermediateQuoteOut: bestEval.mid,
          finalBaseOut: bestEval.out,
          grossProfit: bestEval.gross,
          totalFeesLovelace: totalFees,
          netProfit,
        });
      }
    }
  }

  return results.sort((a, b) => (b.netProfit > a.netProfit ? 1 : b.netProfit < a.netProfit ? -1 : 0));
}

// --------------------------- SHARED API DTO TYPES ---------------------------

export type ActionKindDto = "CollateralSwap" | "StopLossRepay" | "Refinance" | "ComposedSwap";

export type TriggerConditionDto =
  | { kind: "Immediate" }
  | { kind: "TimeAfter"; executeAfterMs: number }
  | {
      kind: "PriceBelow";
      oracleNftUnit: string;
      triggerPriceNum: string;
      triggerPriceDenom: string;
    }
  | {
      kind: "PriceAbove";
      oracleNftUnit: string;
      triggerPriceNum: string;
      triggerPriceDenom: string;
    };

export type EstuarySettingsDto = {
  utxoRef: string;
  pauseProtocol: boolean;
  defaultSwapFeeBps: number;
  protocolFeeShareBps: number;
  composerFeeBps: number;
  loanOriginationFeeBps: number;
  treasuryCred: string;
  slot: number;
};

export type SmartIntentDto = {
  intentId: string;
  utxoRef: string;
  ownerCred: string;
  recipient: string;
  actionKind: ActionKindDto;
  inputAsset: string;
  inputAmount: string;
  targetAsset: string;
  minOutputAmount: string;
  trigger: TriggerConditionDto;
  maxSolverFeeLovelace: string;
  protocolFeeBps: number;
  expiresAtMs: number;
  status: "OPEN" | "EXECUTED" | "CANCELLED" | "EXPIRED";
  slot: number;
};

export type BuildTxResponseDto = {
  txHash: string;
  unsignedCbor: string;
  feeLovelace: string;
  expiresAtSlot: number;
  stale?: boolean;
  mode?: "cardano" | "demo";
  modeReason?: string;
  intentId?: string;
};

export * from "./cip30.js";

export type EngineStatusDto = {
  pausedBySettings: boolean;
  operatorKillSwitch: boolean;
  circuitBreakerTripped: boolean;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  trackedPools: number;
  openIntents: number;
  totalNetPnlLovelace: string;
};

// ------------------ PHASE 2: #3 LP-TOKEN LENDING & INTEGRATED B2 FARM MATH ------------------

/**
 * Exact integer LP collateral value scaled by `priceDenom`, matching `loan.ak` (`L-I5`):
 * `lp_a = lpAmount * reserveA / totalLpShares`, `lp_b = lpAmount * reserveB / totalLpShares`,
 * `collateralValScaled = lp_a * priceNum + lp_b * priceDenom`.
 */
export function calcLpCollateralValue(
  lpAmount: bigint,
  totalLpShares: bigint,
  reserveA: bigint,
  reserveB: bigint,
  priceNum: bigint,
  priceDenom: bigint,
): bigint {
  if (lpAmount <= 0n || totalLpShares <= 0n || priceDenom <= 0n) return 0n;
  const lpA = (lpAmount * reserveA) / totalLpShares;
  const lpB = (lpAmount * reserveB) / totalLpShares;
  return lpA * priceNum + lpB * priceDenom;
}

/**
 * Health factor in basis points (`10_000n` == 1.00). Strictly below `10_000n` means
 * `debtValScaled * 10_000n > collateralValScaled * liqThresholdBps` (liquidatable).
 */
export function calcLoanHealthFactorBps(
  collateralValScaled: bigint,
  debtValScaled: bigint,
  liqThresholdBps: bigint,
): bigint {
  if (debtValScaled <= 0n) return 999_999n;
  return (collateralValScaled * liqThresholdBps) / debtValScaled;
}

/** Exact integer farm reward accrual matching `staking.ak` (`K-I2`, `K-R3`). */
export function calcFarmReward(
  stakedAmount: bigint,
  elapsedMs: bigint,
  rateNum: bigint,
  rateDenom: bigint,
): bigint {
  if (stakedAmount <= 0n || elapsedMs <= 0n || rateNum <= 0n || rateDenom <= 0n) return 0n;
  return (stakedAmount * elapsedMs * rateNum) / rateDenom;
}

export type LoanModeDto = "FixedTermP2P" | "LpCollateral";

export type LoanDto = {
  loanId: string;
  utxoRef: string;
  loanMode: LoanModeDto;
  status: "OPEN" | "ACTIVE" | "REPAID" | "CANCELLED" | "LIQUIDATED";
  borrowerCred: string;
  lenderCred: string | null;
  collateralAsset: string;
  collateralAmount: string;
  principalAsset: string;
  principalAmount: string;
  interestAmount: string;
  durationMs: number;
  deadlineMs: number | null;
  poolId: string | null;
  farmVaultId: string | null;
  lastClaimedAtMs: number;
  healthFactorBps: number | null;
  claimableEstuaryReward: string;
  slot: number;
};

export type FarmVaultDto = {
  vaultId: string;
  vaultNft: string;
  pairLabel: string;
  stakedAsset: string;
  rewardAsset: string;
  rewardBalance: string;
  rateNum: string;
  rateDenom: string;
  vestingDurationMs: number;
  utxoRef: string;
  slot: number;
};

export type StakePositionDto = {
  positionId: string;
  vaultId: string;
  ownerCred: string;
  stakedAsset: string;
  stakedAmount: string;
  stakedAtMs: number;
  lastClaimedAtMs: number;
  claimableEstuaryReward: string;
  utxoRef: string;
  status: "ACTIVE" | "UNSTAKED" | "EMERGENCY_UNSTAKED";
  slot: number;
};
