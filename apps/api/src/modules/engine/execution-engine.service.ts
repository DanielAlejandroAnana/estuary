import { randomUUID } from "node:crypto";

import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  type ArbOpportunity,
  calcLoanHealthFactorBps,
  calcLpCollateralValue,
  detectCrossDexArbitrage,
  type DexPoolSnapshot,
  type EngineStatusDto,
  findBestMultiDexRoute,
  isqrt,
  type RoutePlan,
  type TriggerConditionDto,
} from "@estuary/shared";
import { and, desc, eq, inArray } from "drizzle-orm";

import { DrizzleService } from "../../core/drizzle.service.js";
import {
  dexPoolSnapshots,
  executionJobs,
  p2pLoans,
  protocolSettingsState,
  smartIntents,
  solverPnlLedger,
} from "../../core/schema.js";

export type OraclePriceSnapshot = {
  oracleNftUnit: string;
  priceNum: bigint;
  priceDenom: bigint;
  validUntilMs: number;
};

/**
 * DI Port for transaction simulation & submission (`E-I3` Pre-Submit Evaluation Gate).
 * Local Devnet/Preprod implementations wire MeshJS + Ogmios `evalTx`; tests inject mocks.
 */
export const TX_EXECUTOR_PORT = Symbol("TX_EXECUTOR_PORT");

export interface TxExecutorPort {
  evaluateAndSubmit(job: {
    jobId: string;
    jobType: "INTENT" | "ARB" | "LIQUIDATION";
    targetRef: string;
    capitalLovelace: bigint;
  }): Promise<{ ok: true; txHash: string; feesPaidLovelace: bigint } | { ok: false; errorCode: string }>;
}

export class DefaultDryRunExecutor implements TxExecutorPort {
  async evaluateAndSubmit(job: {
    jobId: string;
    jobType: "INTENT" | "ARB" | "LIQUIDATION";
    targetRef: string;
    capitalLovelace: bigint;
  }) {
    const hash = randomUUID().replace(/-/g, "").padEnd(64, "0").slice(0, 64);
    return { ok: true as const, txHash: hash, feesPaidLovelace: 350_000n };
  }
}

export type EngineConfig = {
  maxTxCapitalLovelace: bigint;
  minArbProfitLovelace: bigint;
  maxConsecutiveFailures: number;
};

const DEFAULT_CONFIG: EngineConfig = {
  maxTxCapitalLovelace: 500_000_000n, // 500 ADA hot-wallet per-tx cap (E-I5)
  minArbProfitLovelace: 1_000_000n, // 1 ADA minimum net profit (E-I2)
  maxConsecutiveFailures: 5, // circuit breaker threshold (E-R4)
};

/**
 * Estuary Strategy #8 Execution Engine (`spec/execution-engine.md`):
 * - Multi-DEX Route Optimizer (`E-I1`)
 * - Strategy #2 Intent Trigger & Solver Loop (`E-C2`, `E-R5`)
 * - Cross-DEX Arbitrage Hunter (`E-C1`, `E-I2`, `E-R2`)
 * - Single-Flight Job Leases (`E-I4`), `evalTx` Gate (`E-I3`), Circuit Breaker (`E-R4`, `E-R6`)
 */
@Injectable()
export class ExecutionEngineService {
  private operatorKillSwitch = false;
  private consecutiveFailures = 0;
  private readonly oracles = new Map<string, OraclePriceSnapshot>();
  private readonly config: EngineConfig;

  constructor(
    @Inject(DrizzleService) private readonly drizzle: DrizzleService,
    @Optional()
    @Inject(TX_EXECUTOR_PORT)
    private readonly executor: TxExecutorPort = new DefaultDryRunExecutor(),
  ) {
    this.config = { ...DEFAULT_CONFIG };
  }

  setKillSwitch(enabled: boolean): void {
    this.operatorKillSwitch = enabled;
  }

  resetCircuitBreaker(): void {
    this.consecutiveFailures = 0;
  }

  upsertOracle(snapshot: OraclePriceSnapshot): void {
    this.oracles.set(snapshot.oracleNftUnit, snapshot);
  }

  getOracle(oracleNftUnit: string): OraclePriceSnapshot | undefined {
    return this.oracles.get(oracleNftUnit);
  }

  /** Evaluates `#3` LP-Token collateral loan health against underlying pool + fresh oracle (`L-I5`). */
  async evaluateLpLoanHealth(nowMs = Date.now()) {
    const activeLoans = await this.drizzle.db
      .select()
      .from(p2pLoans)
      .where(eq(p2pLoans.status, "ACTIVE"));
    const pools = await this.loadPools();

    return activeLoans
      .filter((l) => l.loanMode === "LpCollateral")
      .map((l) => {
        const pool = pools.find((p) => p.poolId === l.poolId) ?? pools[0];
        const oracle = this.oracles.get(l.oracleNftUnit ?? "oracle_ada_usd");
        if (!pool || !oracle || nowMs > oracle.validUntilMs) {
          return {
            loanId: l.loanId,
            utxoRef: l.utxoRef,
            poolId: l.poolId,
            healthFactorBps: null as number | null,
            underwater: false,
            collateralValue: "0",
            debtValue: (BigInt(l.principalAmount) + BigInt(l.interestAmount)).toString(),
          };
        }
        const totalLp = isqrt(pool.reserveA * pool.reserveB);
        const colScaled = calcLpCollateralValue(
          BigInt(l.collateralAmount),
          totalLp,
          pool.reserveA,
          pool.reserveB,
          oracle.priceNum,
          oracle.priceDenom,
        );
        const debtTotal = BigInt(l.principalAmount) + BigInt(l.interestAmount);
        const debtScaled = debtTotal * oracle.priceDenom;
        const hfBps = calcLoanHealthFactorBps(colScaled, debtScaled, BigInt(l.liqThresholdBps));
        return {
          loanId: l.loanId,
          utxoRef: l.utxoRef,
          poolId: pool.poolId,
          healthFactorBps: Number(hfBps),
          underwater: hfBps < 10_000n,
          collateralValue: (colScaled / oracle.priceDenom).toString(),
          debtValue: debtTotal.toString(),
          liqBonusBps: l.liqBonusBps,
        };
      });
  }

  async loadPools(): Promise<DexPoolSnapshot[]> {
    const rows = await this.drizzle.db.select().from(dexPoolSnapshots);
    return rows.map((r) => ({
      id: r.id,
      dexName: r.dexName,
      poolId: r.poolId,
      assetA: r.assetA,
      assetB: r.assetB,
      reserveA: BigInt(r.reserveA),
      reserveB: BigInt(r.reserveB),
      feeBps: BigInt(r.feeBps),
      batcherFeeLovelace: BigInt(r.batcherFeeLovelace),
      utxoRef: r.utxoRef,
      slot: r.slot,
    }));
  }

  async quoteBestRoute(
    inputAsset: string,
    outputAsset: string,
    amountIn: bigint,
  ): Promise<RoutePlan | null> {
    const pools = await this.loadPools();
    return findBestMultiDexRoute(pools, inputAsset, outputAsset, amountIn);
  }

  async scanArbitrage(baseAsset: string, quoteAsset: string): Promise<ArbOpportunity[]> {
    const pools = await this.loadPools();
    return detectCrossDexArbitrage(
      pools,
      baseAsset,
      quoteAsset,
      this.config.maxTxCapitalLovelace,
      this.config.minArbProfitLovelace,
    );
  }

  /** Evaluates `#2` trigger condition against fresh oracle snapshots (`E-R5`). */
  isTriggerMet(trigger: TriggerConditionDto, nowMs: number): boolean {
    switch (trigger.kind) {
      case "Immediate":
        return true;
      case "TimeAfter":
        return nowMs >= trigger.executeAfterMs;
      case "PriceBelow": {
        const oracle = this.oracles.get(trigger.oracleNftUnit);
        if (!oracle || nowMs > oracle.validUntilMs) return false;
        return (
          oracle.priceNum * BigInt(trigger.triggerPriceDenom) <=
          BigInt(trigger.triggerPriceNum) * oracle.priceDenom
        );
      }
      case "PriceAbove": {
        const oracle = this.oracles.get(trigger.oracleNftUnit);
        if (!oracle || nowMs > oracle.validUntilMs) return false;
        return (
          oracle.priceNum * BigInt(trigger.triggerPriceDenom) >=
          BigInt(trigger.triggerPriceNum) * oracle.priceDenom
        );
      }
    }
  }

  async getStatus(): Promise<EngineStatusDto> {
    const [settingsRow] = await this.drizzle.db
      .select()
      .from(protocolSettingsState)
      .where(eq(protocolSettingsState.id, "current"));
    const pools = await this.drizzle.db.select().from(dexPoolSnapshots);
    const open = await this.drizzle.db
      .select()
      .from(smartIntents)
      .where(eq(smartIntents.status, "OPEN"));
    const pnlRows = await this.drizzle.db.select().from(solverPnlLedger);
    const totalPnl = pnlRows.reduce((acc, r) => acc + BigInt(r.netPnlLovelace), 0n);

    return {
      pausedBySettings: Boolean(settingsRow?.pauseProtocol ?? false),
      operatorKillSwitch: this.operatorKillSwitch,
      circuitBreakerTripped: this.consecutiveFailures >= this.config.maxConsecutiveFailures,
      consecutiveFailures: this.consecutiveFailures,
      maxConsecutiveFailures: this.config.maxConsecutiveFailures,
      trackedPools: pools.length,
      openIntents: open.length,
      totalNetPnlLovelace: totalPnl.toString(),
    };
  }

  async listRecentJobs(limit = 20) {
    return this.drizzle.db
      .select()
      .from(executionJobs)
      .orderBy(desc(executionJobs.createdAt))
      .limit(limit);
  }

  async listPnlLedger(limit = 20) {
    return this.drizzle.db
      .select()
      .from(solverPnlLedger)
      .orderBy(desc(solverPnlLedger.confirmedAt))
      .limit(limit);
  }

  /**
   * Executes one deterministic solver + arb tick:
   * 1. Enforces pause, kill switch, and circuit breaker (`E-R4`, `E-R6`).
   * 2. Scans open `#2` intents whose trigger holds & route satisfies `min_output_amount`.
   * 3. Scans cross-DEX arb opportunities above `minArbProfitLovelace`.
   * 4. Acquires single-flight lease (`E-I4`), runs `evalTx` gate (`E-I3`), records PnL.
   */
  async runTick(nowMs = Date.now(), currentSlot = 1): Promise<{
    haltedReason?: string;
    executedIntents: string[];
    executedArbs: string[];
    executedLiquidations: string[];
    failedJobs: string[];
  }> {
    const status = await this.getStatus();
    if (status.pausedBySettings) {
      return {
        haltedReason: "SETTINGS_PAUSED",
        executedIntents: [],
        executedArbs: [],
        executedLiquidations: [],
        failedJobs: [],
      };
    }
    if (status.operatorKillSwitch) {
      return {
        haltedReason: "OPERATOR_KILL_SWITCH",
        executedIntents: [],
        executedArbs: [],
        executedLiquidations: [],
        failedJobs: [],
      };
    }
    if (status.circuitBreakerTripped) {
      return {
        haltedReason: "CIRCUIT_BREAKER_TRIPPED",
        executedIntents: [],
        executedArbs: [],
        executedLiquidations: [],
        failedJobs: [],
      };
    }

    const pools = await this.loadPools();
    const executedIntents: string[] = [];
    const executedArbs: string[] = [];
    const executedLiquidations: string[] = [];
    const failedJobs: string[] = [];

    // 1. Evaluate OPEN Strategy #2 intents
    const openIntents = await this.drizzle.db
      .select()
      .from(smartIntents)
      .where(eq(smartIntents.status, "OPEN"));

    for (const intent of openIntents) {
      if (this.consecutiveFailures >= this.config.maxConsecutiveFailures) break;
      if (nowMs > intent.expiresAtMs) continue;

      const trigger = intent.triggerJson as TriggerConditionDto;
      if (!this.isTriggerMet(trigger, nowMs)) continue;

      const route = findBestMultiDexRoute(
        pools,
        intent.inputAsset,
        intent.targetAsset,
        BigInt(intent.inputAmount),
      );
      if (!route || route.grossAmountOut < BigInt(intent.minOutputAmount)) continue;

      const leased = await this.tryAcquireLease("INTENT", intent.utxoRef, BigInt(intent.maxSolverFeeLovelace));
      if (!leased) continue;

      const res = await this.executor.evaluateAndSubmit({
        jobId: leased,
        jobType: "INTENT",
        targetRef: intent.utxoRef,
        capitalLovelace: BigInt(intent.maxSolverFeeLovelace),
      });

      if (res.ok) {
        this.consecutiveFailures = 0;
        await this.drizzle.db
          .update(executionJobs)
          .set({ status: "CONFIRMED", txHash: res.txHash })
          .where(eq(executionJobs.jobId, leased));
        await this.drizzle.db
          .update(smartIntents)
          .set({ status: "EXECUTED", slot: currentSlot })
          .where(eq(smartIntents.intentId, intent.intentId));
        const gross = BigInt(intent.maxSolverFeeLovelace);
        const net = gross - res.feesPaidLovelace;
        await this.drizzle.db.insert(solverPnlLedger).values({
          jobId: leased,
          txHash: res.txHash,
          strategy: "SMART_ACTION",
          grossRevenueLovelace: gross.toString(),
          txAndBatcherFeesLovelace: res.feesPaidLovelace.toString(),
          netPnlLovelace: net.toString(),
          slot: currentSlot,
        });
        executedIntents.push(intent.intentId);
      } else {
        this.consecutiveFailures += 1;
        await this.drizzle.db
          .update(executionJobs)
          .set({ status: "FAILED", errorCode: res.errorCode })
          .where(eq(executionJobs.jobId, leased));
        failedJobs.push(leased);
      }
    }

    // 2. Scan distinct asset pairs for Cross-DEX Arbitrage (`#8`)
    const pairs = new Set<string>();
    for (const p of pools) {
      pairs.add(`${p.assetA}|${p.assetB}`);
    }
    for (const pairKey of pairs) {
      if (this.consecutiveFailures >= this.config.maxConsecutiveFailures) break;
      const [assetA, assetB] = pairKey.split("|");
      if (!assetA || !assetB) continue;

      const arbs = detectCrossDexArbitrage(
        pools,
        assetA,
        assetB,
        this.config.maxTxCapitalLovelace,
        this.config.minArbProfitLovelace,
      );
      const top = arbs[0];
      if (!top) continue;

      const targetRef = `${top.buyPoolId}->${top.sellPoolId}`;
      const leased = await this.tryAcquireLease("ARB", targetRef, top.netProfit);
      if (!leased) continue;

      const res = await this.executor.evaluateAndSubmit({
        jobId: leased,
        jobType: "ARB",
        targetRef,
        capitalLovelace: top.optimalAmountIn,
      });

      if (res.ok) {
        this.consecutiveFailures = 0;
        await this.drizzle.db
          .update(executionJobs)
          .set({ status: "CONFIRMED", txHash: res.txHash })
          .where(eq(executionJobs.jobId, leased));
        await this.drizzle.db.insert(solverPnlLedger).values({
          jobId: leased,
          txHash: res.txHash,
          strategy: "ARB",
          grossRevenueLovelace: top.grossProfit.toString(),
          txAndBatcherFeesLovelace: top.totalFeesLovelace.toString(),
          netPnlLovelace: top.netProfit.toString(),
          slot: currentSlot,
        });
        executedArbs.push(targetRef);
      } else {
        this.consecutiveFailures += 1;
        await this.drizzle.db
          .update(executionJobs)
          .set({ status: "FAILED", errorCode: res.errorCode })
          .where(eq(executionJobs.jobId, leased));
        failedJobs.push(leased);
      }
    }

    // 3. Scan Active #3 LP-Collateral loans for underwater liquidation + DEX LP unwind (`E-C3`, `L-I5`)
    const loanHealths = await this.evaluateLpLoanHealth(nowMs);
    for (const lh of loanHealths) {
      if (this.consecutiveFailures >= this.config.maxConsecutiveFailures) break;
      if (!lh.underwater) continue;

      const grossBonus = (BigInt(lh.collateralValue) * BigInt(lh.liqBonusBps ?? 500)) / 10_000n;
      const leased = await this.tryAcquireLease("LIQUIDATION", lh.utxoRef, grossBonus);
      if (!leased) continue;

      const res = await this.executor.evaluateAndSubmit({
        jobId: leased,
        jobType: "LIQUIDATION",
        targetRef: lh.utxoRef,
        capitalLovelace: BigInt(lh.debtValue),
      });

      if (res.ok) {
        this.consecutiveFailures = 0;
        await this.drizzle.db
          .update(executionJobs)
          .set({ status: "CONFIRMED", txHash: res.txHash })
          .where(eq(executionJobs.jobId, leased));
        await this.drizzle.db
          .update(p2pLoans)
          .set({ status: "LIQUIDATED", slot: currentSlot })
          .where(eq(p2pLoans.loanId, lh.loanId));
        const net = grossBonus - res.feesPaidLovelace;
        await this.drizzle.db.insert(solverPnlLedger).values({
          jobId: leased,
          txHash: res.txHash,
          strategy: "LIQUIDATION",
          grossRevenueLovelace: grossBonus.toString(),
          txAndBatcherFeesLovelace: res.feesPaidLovelace.toString(),
          netPnlLovelace: net.toString(),
          slot: currentSlot,
        });
        executedLiquidations.push(lh.loanId);
      } else {
        this.consecutiveFailures += 1;
        await this.drizzle.db
          .update(executionJobs)
          .set({ status: "FAILED", errorCode: res.errorCode })
          .where(eq(executionJobs.jobId, leased));
        failedJobs.push(leased);
      }
    }

    return { executedIntents, executedArbs, executedLiquidations, failedJobs };
  }

  /** Single-flight job lease (`E-I4`): prevents concurrent workers targeting the same UTxO. */
  private async tryAcquireLease(
    jobType: "INTENT" | "ARB" | "LIQUIDATION",
    targetRef: string,
    expectedProfitLovelace: bigint,
  ): Promise<string | null> {
    const active = await this.drizzle.db
      .select()
      .from(executionJobs)
      .where(
        and(
          eq(executionJobs.targetRef, targetRef),
          inArray(executionJobs.status, ["CLAIMED", "SIMULATED", "SUBMITTED"]),
        ),
      );
    if (active.length > 0) return null;

    const jobId = randomUUID();
    await this.drizzle.db.insert(executionJobs).values({
      jobId,
      jobType,
      targetRef,
      status: "CLAIMED",
      expectedProfitLovelace: expectedProfitLovelace.toString(),
    });
    return jobId;
  }
}
