import { randomUUID } from "node:crypto";

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  UseInterceptors,
} from "@nestjs/common";
import { ApiHeader, ApiTags } from "@nestjs/swagger";
import {
  calcFarmReward,
  calcLoanHealthFactorBps,
  calcLpCollateralValue,
  isqrt,
  type LoanDto,
  type LoanModeDto,
  parseBigIntString,
} from "@estuary/shared";
import { eq } from "drizzle-orm";

import { DrizzleService } from "../../core/drizzle.service.js";
import { IdempotencyInterceptor } from "../../core/idempotency.interceptor.js";
import {
  dexPoolSnapshots,
  farmVaults,
  p2pLoans,
  pendingTxs,
  protocolSettingsState,
} from "../../core/schema.js";
import { ExecutionEngineService } from "../engine/execution-engine.service.js";

@ApiTags("P2P & LP Loans (#3 + Option B2 Farm)")
@Controller("api/v1/loans")
export class LoansController {
  constructor(
    @Inject(DrizzleService) private readonly drizzle: DrizzleService,
    @Inject(ExecutionEngineService) private readonly engine: ExecutionEngineService,
  ) {}

  @Get()
  async list(): Promise<LoanDto[]> {
    const loans = await this.drizzle.db.select().from(p2pLoans);
    const pools = await this.drizzle.db.select().from(dexPoolSnapshots);
    const vaults = await this.drizzle.db.select().from(farmVaults);
    const nowMs = Date.now();

    return loans.map((l) => {
      let healthFactorBps: number | null = null;
      if (l.loanMode === "LpCollateral" && l.status === "ACTIVE") {
        const pool = pools.find((p) => p.poolId === l.poolId) ?? pools[0];
        const oracle = this.engine.getOracle(l.oracleNftUnit ?? "oracle_ada_usd");
        if (pool && oracle && nowMs <= oracle.validUntilMs) {
          const totalLp = isqrt(BigInt(pool.reserveA) * BigInt(pool.reserveB));
          const colScaled = calcLpCollateralValue(
            BigInt(l.collateralAmount),
            totalLp,
            BigInt(pool.reserveA),
            BigInt(pool.reserveB),
            oracle.priceNum,
            oracle.priceDenom,
          );
          const debtScaled =
            (BigInt(l.principalAmount) + BigInt(l.interestAmount)) * oracle.priceDenom;
          healthFactorBps = Number(
            calcLoanHealthFactorBps(colScaled, debtScaled, BigInt(l.liqThresholdBps)),
          );
        }
      }

      let claimable = 0n;
      if (l.status === "ACTIVE" && l.farmVaultId) {
        const vault = vaults.find((v) => v.vaultId === l.farmVaultId);
        if (vault) {
          const elapsed = BigInt(Math.max(0, nowMs - l.lastClaimedAtMs));
          claimable = calcFarmReward(
            BigInt(l.collateralAmount),
            elapsed,
            BigInt(vault.rateNum),
            BigInt(vault.rateDenom),
          );
          const avail = BigInt(vault.rewardBalance);
          if (claimable > avail) claimable = avail;
        }
      }

      return {
        loanId: l.loanId,
        utxoRef: l.utxoRef,
        loanMode: l.loanMode as LoanModeDto,
        status: l.status as LoanDto["status"],
        borrowerCred: l.borrowerCred,
        lenderCred: l.lenderCred,
        collateralAsset: l.collateralAsset,
        collateralAmount: l.collateralAmount,
        principalAsset: l.principalAsset,
        principalAmount: l.principalAmount,
        interestAmount: l.interestAmount,
        durationMs: l.durationMs,
        deadlineMs: l.deadlineMs,
        poolId: l.poolId,
        farmVaultId: l.farmVaultId,
        lastClaimedAtMs: l.lastClaimedAtMs,
        healthFactorBps,
        claimableEstuaryReward: claimable.toString(),
        slot: l.slot,
      };
    });
  }

  @Post("tx/request")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async requestLoan(
    @Body()
    body: {
      walletAddress: string;
      loanMode?: LoanModeDto;
      collateralAsset: string;
      collateralAmount: string;
      principalAsset: string;
      principalAmount: string;
      interestAmount: string;
      durationMs?: number;
      poolId?: string;
      farmVaultId?: string | null;
    },
  ) {
    const colAmt = parseBigIntString(body.collateralAmount, "collateralAmount");
    const prinAmt = parseBigIntString(body.principalAmount, "principalAmount");
    const intAmt = parseBigIntString(body.interestAmount ?? "0", "interestAmount");
    if (colAmt <= 0n || prinAmt <= 0n || intAmt < 0n) {
      throw new BadRequestException("Loan amounts must be positive");
    }

    const loanId = randomUUID();
    const txHash = randomUUID().replace(/-/g, "").padEnd(64, "b").slice(0, 64);
    const expiresAtSlot = Math.floor(Date.now() / 1000) + 180;
    const mode: LoanModeDto = body.loanMode ?? "LpCollateral";

    await this.drizzle.db.insert(pendingTxs).values({
      txHash,
      module: "loans",
      action: "REQUEST_LOAN",
      walletAddress: body.walletAddress,
      status: "BUILT",
      expiresAtSlot,
      metadata: { loanId, loanMode: mode, farmVaultId: body.farmVaultId ?? null },
    });

    await this.drizzle.db.insert(p2pLoans).values({
      loanId,
      utxoRef: `${txHash}#0`,
      loanMode: mode,
      status: "OPEN",
      borrowerCred: body.walletAddress,
      lenderCred: null,
      collateralAsset: body.collateralAsset,
      collateralAmount: colAmt.toString(),
      principalAsset: body.principalAsset,
      principalAmount: prinAmt.toString(),
      interestAmount: intAmt.toString(),
      durationMs: body.durationMs ?? 7 * 86_400_000,
      deadlineMs: null,
      poolId: body.poolId ?? (mode === "LpCollateral" ? "estuary_pool_ada_usdm" : null),
      oracleNftUnit: mode === "LpCollateral" ? "oracle_ada_usd" : null,
      liqThresholdBps: 8000,
      liqBonusBps: 500,
      farmVaultId: body.farmVaultId ?? null,
      lastClaimedAtMs: 0,
      rawDatum: { loanMode: mode, farmVaultId: body.farmVaultId ?? null },
      slot: 1,
    });

    return {
      loanId,
      txHash,
      unsignedCbor: `84a40081825820${txHash.slice(0, 32)}`,
      feeLovelace: "350000",
      expiresAtSlot,
    };
  }

  @Post(":loanId/fund")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async fundLoan(
    @Param("loanId") loanId: string,
    @Body() body: { walletAddress: string },
  ) {
    const [settings] = await this.drizzle.db
      .select()
      .from(protocolSettingsState)
      .where(eq(protocolSettingsState.id, "current"));
    if (settings?.pauseProtocol) {
      throw new BadRequestException({
        code: "PROTOCOL_PAUSED",
        message: "Funding new loans is blocked while protocol is paused",
      });
    }

    const [loan] = await this.drizzle.db
      .select()
      .from(p2pLoans)
      .where(eq(p2pLoans.loanId, loanId));
    if (!loan || loan.status !== "OPEN") {
      throw new NotFoundException(`Open loan ${loanId} not found`);
    }

    const nowMs = Date.now();
    await this.drizzle.db
      .update(p2pLoans)
      .set({
        status: "ACTIVE",
        lenderCred: body.walletAddress,
        deadlineMs: nowMs + loan.durationMs,
        lastClaimedAtMs: nowMs,
      })
      .where(eq(p2pLoans.loanId, loanId));

    return { loanId, status: "ACTIVE", deadlineMs: nowMs + loan.durationMs };
  }

  /** Pause-exempt open loan cancellation (`S-I3`, `L-C1`). */
  @Post(":loanId/cancel")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async cancelLoan(@Param("loanId") loanId: string) {
    const [loan] = await this.drizzle.db
      .select()
      .from(p2pLoans)
      .where(eq(p2pLoans.loanId, loanId));
    if (!loan || loan.status !== "OPEN") {
      throw new NotFoundException(`Open loan ${loanId} not found`);
    }
    await this.drizzle.db
      .update(p2pLoans)
      .set({ status: "CANCELLED" })
      .where(eq(p2pLoans.loanId, loanId));
    return { loanId, status: "CANCELLED" };
  }

  /** Pause-exempt non-custodial repayment (`S-I3`, `L-I4`). */
  @Post(":loanId/repay")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async repayLoan(@Param("loanId") loanId: string) {
    const [loan] = await this.drizzle.db
      .select()
      .from(p2pLoans)
      .where(eq(p2pLoans.loanId, loanId));
    if (!loan || loan.status !== "ACTIVE") {
      throw new NotFoundException(`Active loan ${loanId} not found`);
    }
    await this.drizzle.db
      .update(p2pLoans)
      .set({ status: "REPAID" })
      .where(eq(p2pLoans.loanId, loanId));
    return { loanId, status: "REPAID" };
  }

  /**
   * Option B2 Integrated Direct Loan-Collateral Farming (`spec/p2p-loans.md` §4.2 #6):
   * Claims accrued ESTUARY rewards directly from `farm_vaults` while LP remains locked as #3 collateral.
   */
  @Post(":loanId/claim-farm-rewards")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async claimFarmRewards(
    @Param("loanId") loanId: string,
    @Body() body: { nowMs?: number } = {},
  ) {
    const [settings] = await this.drizzle.db
      .select()
      .from(protocolSettingsState)
      .where(eq(protocolSettingsState.id, "current"));
    if (settings?.pauseProtocol) {
      throw new BadRequestException({
        code: "PROTOCOL_PAUSED",
        message: "Claiming farm rewards is paused; Repay remains open",
      });
    }

    const [loan] = await this.drizzle.db
      .select()
      .from(p2pLoans)
      .where(eq(p2pLoans.loanId, loanId));
    if (!loan || loan.status !== "ACTIVE" || !loan.farmVaultId) {
      throw new NotFoundException(`Active farm-enrolled loan ${loanId} not found`);
    }

    const [vault] = await this.drizzle.db
      .select()
      .from(farmVaults)
      .where(eq(farmVaults.vaultId, loan.farmVaultId));
    if (!vault) throw new NotFoundException(`Farm vault ${loan.farmVaultId} not found`);

    const nowMs = body.nowMs ?? Date.now();
    const elapsed = BigInt(Math.max(0, nowMs - loan.lastClaimedAtMs));
    let reward = calcFarmReward(
      BigInt(loan.collateralAmount),
      elapsed,
      BigInt(vault.rateNum),
      BigInt(vault.rateDenom),
    );
    const avail = BigInt(vault.rewardBalance);
    if (reward > avail) reward = avail;
    if (reward <= 0n) {
      throw new BadRequestException("No accrued ESTUARY rewards available to claim yet");
    }

    const nextVaultBal = (avail - reward).toString();
    await this.drizzle.db
      .update(farmVaults)
      .set({ rewardBalance: nextVaultBal })
      .where(eq(farmVaults.vaultId, vault.vaultId));
    await this.drizzle.db
      .update(p2pLoans)
      .set({ lastClaimedAtMs: nowMs })
      .where(eq(p2pLoans.loanId, loanId));

    return {
      loanId,
      vaultId: vault.vaultId,
      claimedEstuaryReward: reward.toString(),
      payoutMode: vault.vestingDurationMs > 0 ? "LINEAR_VESTING" : "IMMEDIATE",
      vestingDurationMs: vault.vestingDurationMs,
      lastClaimedAtMs: nowMs,
    };
  }
}
