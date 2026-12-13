import { Body, Controller, Get, Inject, Post, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { parseBigIntString } from "@estuary/shared";

import { ExecutionEngineService } from "./execution-engine.service.js";

@ApiTags("Execution Engine (#8)")
@Controller("api/v1/engine")
export class EngineController {
  constructor(@Inject(ExecutionEngineService) private readonly engine: ExecutionEngineService) {}

  @Get("status")
  async status() {
    return this.engine.getStatus();
  }

  @Get("route")
  async route(
    @Query("inputAsset") inputAsset: string,
    @Query("outputAsset") outputAsset: string,
    @Query("amountIn") amountIn: string,
  ) {
    const plan = await this.engine.quoteBestRoute(
      inputAsset,
      outputAsset,
      parseBigIntString(amountIn ?? "0", "amountIn"),
    );
    if (!plan) return { found: false };
    return {
      found: true,
      inputAsset: plan.inputAsset,
      outputAsset: plan.outputAsset,
      totalAmountIn: plan.totalAmountIn.toString(),
      grossAmountOut: plan.grossAmountOut.toString(),
      totalBatcherFeeLovelace: plan.totalBatcherFeeLovelace.toString(),
      estimatedTxFeeLovelace: plan.estimatedTxFeeLovelace.toString(),
      legs: plan.legs.map((l) => ({
        poolId: l.poolId,
        dexName: l.dexName,
        amountIn: l.amountIn.toString(),
        amountOut: l.amountOut.toString(),
        feeAmount: l.feeAmount.toString(),
        batcherFeeLovelace: l.batcherFeeLovelace.toString(),
      })),
    };
  }

  @Get("opportunities")
  async opportunities(
    @Query("baseAsset") baseAsset = "lovelace",
    @Query("quoteAsset") quoteAsset = "usdm",
  ) {
    const arbs = await this.engine.scanArbitrage(baseAsset, quoteAsset);
    return arbs.map((a) => ({
      ...a,
      optimalAmountIn: a.optimalAmountIn.toString(),
      intermediateQuoteOut: a.intermediateQuoteOut.toString(),
      finalBaseOut: a.finalBaseOut.toString(),
      grossProfit: a.grossProfit.toString(),
      totalFeesLovelace: a.totalFeesLovelace.toString(),
      netProfit: a.netProfit.toString(),
    }));
  }

  @Get("jobs")
  async jobs() {
    return this.engine.listRecentJobs(25);
  }

  @Get("pnl")
  async pnl() {
    return this.engine.listPnlLedger(25);
  }

  @Get("liquidations")
  async liquidations() {
    return this.engine.evaluateLpLoanHealth();
  }

  @Post("tick")
  async tick() {
    return this.engine.runTick();
  }

  @Post("kill-switch")
  async killSwitch(@Body() body: { enabled: boolean }) {
    this.engine.setKillSwitch(Boolean(body.enabled));
    return this.engine.getStatus();
  }
}
