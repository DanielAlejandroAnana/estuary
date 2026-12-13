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
  type FarmVaultDto,
  parseBigIntString,
  type StakePositionDto,
} from "@estuary/shared";
import { eq } from "drizzle-orm";

import { DrizzleService } from "../../core/drizzle.service.js";
import { IdempotencyInterceptor } from "../../core/idempotency.interceptor.js";
import {
  farmVaults,
  pendingTxs,
  protocolSettingsState,
  stakingPositions,
} from "../../core/schema.js";

@ApiTags("Farms & Staking (Layer 1 ADA + Layer 2 ESTUARY Farm)")
@Controller("api/v1/staking")
export class StakingController {
  constructor(@Inject(DrizzleService) private readonly drizzle: DrizzleService) {}

  /** Layer 1: Protocol-native liquid ADA delegation pools (zero lockup). */
  @Get("pools")
  async listStakePools() {
    return [
      {
        poolId: "pool1estuary0000000000000000000000000000000000000000001",
        ticker: "ESTY1",
        name: "Estuary Primary Stake Pool",
        apyPct: "3.15",
        marginPct: "1.0",
        saturationPct: "42",
      },
      {
        poolId: "pool1cardano0000000000000000000000000000000000000000002",
        ticker: "CRDN",
        name: "Cardano DevX Community Pool",
        apyPct: "3.05",
        marginPct: "2.0",
        saturationPct: "61",
      },
    ];
  }

  @Get("vaults")
  async listVaults(): Promise<FarmVaultDto[]> {
    return this.drizzle.db.select().from(farmVaults);
  }

  @Get("positions")
  async listPositions(): Promise<StakePositionDto[]> {
    const positions = await this.drizzle.db.select().from(stakingPositions);
    const vaults = await this.drizzle.db.select().from(farmVaults);
    const nowMs = Date.now();

    return positions.map((p) => {
      let claimable = 0n;
      if (p.status === "ACTIVE") {
        const v = vaults.find((x) => x.vaultId === p.vaultId);
        if (v) {
          const elapsed = BigInt(Math.max(0, nowMs - p.lastClaimedAtMs));
          claimable = calcFarmReward(
            BigInt(p.stakedAmount),
            elapsed,
            BigInt(v.rateNum),
            BigInt(v.rateDenom),
          );
          const avail = BigInt(v.rewardBalance);
          if (claimable > avail) claimable = avail;
        }
      }
      return {
        positionId: p.positionId,
        vaultId: p.vaultId,
        ownerCred: p.ownerCred,
        stakedAsset: p.stakedAsset,
        stakedAmount: p.stakedAmount,
        stakedAtMs: p.stakedAtMs,
        lastClaimedAtMs: p.lastClaimedAtMs,
        claimableEstuaryReward: claimable.toString(),
        utxoRef: p.utxoRef,
        status: p.status as StakePositionDto["status"],
        slot: p.slot,
      };
    });
  }

  @Post("tx/stake")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async stake(
    @Body()
    body: {
      walletAddress: string;
      vaultId: string;
      stakedAmount: string;
    },
  ) {
    const [settings] = await this.drizzle.db
      .select()
      .from(protocolSettingsState)
      .where(eq(protocolSettingsState.id, "current"));
    if (settings?.pauseProtocol) {
      throw new BadRequestException({
        code: "PROTOCOL_PAUSED",
        message: "Staking is blocked while protocol is paused",
      });
    }

    const [vault] = await this.drizzle.db
      .select()
      .from(farmVaults)
      .where(eq(farmVaults.vaultId, body.vaultId));
    if (!vault) throw new NotFoundException(`Farm vault ${body.vaultId} not found`);

    const amt = parseBigIntString(body.stakedAmount, "stakedAmount");
    if (amt <= 0n) throw new BadRequestException("stakedAmount must be positive");

    const nowMs = Date.now();
    const positionId = randomUUID();
    const txHash = randomUUID().replace(/-/g, "").padEnd(64, "c").slice(0, 64);
    const expiresAtSlot = Math.floor(nowMs / 1000) + 180;

    await this.drizzle.db.insert(pendingTxs).values({
      txHash,
      module: "staking",
      action: "STAKE_LP",
      walletAddress: body.walletAddress,
      status: "BUILT",
      expiresAtSlot,
      metadata: { positionId, vaultId: vault.vaultId },
    });

    await this.drizzle.db.insert(stakingPositions).values({
      positionId,
      vaultId: vault.vaultId,
      ownerCred: body.walletAddress,
      stakedAsset: vault.stakedAsset,
      stakedAmount: amt.toString(),
      stakedAtMs: nowMs,
      lastClaimedAtMs: nowMs,
      utxoRef: `${txHash}#0`,
      status: "ACTIVE",
      slot: 1,
    });

    return {
      positionId,
      txHash,
      unsignedCbor: `84a40081825820${txHash.slice(0, 32)}`,
      feeLovelace: "350000",
      expiresAtSlot,
    };
  }

  @Post(":positionId/claim")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async claim(
    @Param("positionId") positionId: string,
    @Body() body: { nowMs?: number } = {},
  ) {
    const [settings] = await this.drizzle.db
      .select()
      .from(protocolSettingsState)
      .where(eq(protocolSettingsState.id, "current"));
    if (settings?.pauseProtocol) {
      throw new BadRequestException({
        code: "PROTOCOL_PAUSED",
        message: "Claiming rewards is paused; EmergencyUnstake remains open",
      });
    }

    const [pos] = await this.drizzle.db
      .select()
      .from(stakingPositions)
      .where(eq(stakingPositions.positionId, positionId));
    if (!pos || pos.status !== "ACTIVE") {
      throw new NotFoundException(`Active stake position ${positionId} not found`);
    }

    const [vault] = await this.drizzle.db
      .select()
      .from(farmVaults)
      .where(eq(farmVaults.vaultId, pos.vaultId));
    if (!vault) throw new NotFoundException(`Farm vault ${pos.vaultId} not found`);

    const nowMs = body.nowMs ?? Date.now();
    const elapsed = BigInt(Math.max(0, nowMs - pos.lastClaimedAtMs));
    let reward = calcFarmReward(
      BigInt(pos.stakedAmount),
      elapsed,
      BigInt(vault.rateNum),
      BigInt(vault.rateDenom),
    );
    const avail = BigInt(vault.rewardBalance);
    if (reward > avail) reward = avail;
    if (reward <= 0n) {
      throw new BadRequestException("No accrued ESTUARY rewards available to claim yet");
    }

    await this.drizzle.db
      .update(farmVaults)
      .set({ rewardBalance: (avail - reward).toString() })
      .where(eq(farmVaults.vaultId, vault.vaultId));
    await this.drizzle.db
      .update(stakingPositions)
      .set({ lastClaimedAtMs: nowMs })
      .where(eq(stakingPositions.positionId, positionId));

    return {
      positionId,
      vaultId: vault.vaultId,
      claimedEstuaryReward: reward.toString(),
      payoutMode: vault.vestingDurationMs > 0 ? "LINEAR_VESTING" : "IMMEDIATE",
      vestingDurationMs: vault.vestingDurationMs,
      lastClaimedAtMs: nowMs,
    };
  }

  /** Pause-exempt & treasury-independent exit (`S-I3`, `K-I4`). */
  @Post(":positionId/emergency-unstake")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async emergencyUnstake(@Param("positionId") positionId: string) {
    const [pos] = await this.drizzle.db
      .select()
      .from(stakingPositions)
      .where(eq(stakingPositions.positionId, positionId));
    if (!pos || pos.status !== "ACTIVE") {
      throw new NotFoundException(`Active stake position ${positionId} not found`);
    }

    await this.drizzle.db
      .update(stakingPositions)
      .set({ status: "EMERGENCY_UNSTAKED" })
      .where(eq(stakingPositions.positionId, positionId));

    return { positionId, status: "EMERGENCY_UNSTAKED" };
  }
}
