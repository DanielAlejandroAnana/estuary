import { randomUUID } from "node:crypto";

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  UseInterceptors,
} from "@nestjs/common";
import { CommandBus, CommandHandler, type ICommandHandler, type IQueryHandler, QueryBus, QueryHandler } from "@nestjs/cqrs";
import { ApiHeader, ApiTags } from "@nestjs/swagger";
import {
  type ActionKindDto,
  type BuildTxResponseDto,
  parseBigIntString,
  type TriggerConditionDto,
} from "@estuary/shared";
import { eq } from "drizzle-orm";

import { DrizzleService } from "../../core/drizzle.service.js";
import { IdempotencyInterceptor } from "../../core/idempotency.interceptor.js";
import { pendingTxs, protocolSettingsState, smartIntents } from "../../core/schema.js";
import { ExecutionEngineService } from "../engine/execution-engine.service.js";

export class BuildIntentTxCommand {
  constructor(
    public readonly walletAddress: string,
    public readonly actionKind: ActionKindDto,
    public readonly inputAsset: string,
    public readonly inputAmount: string,
    public readonly targetAsset: string,
    public readonly minOutputAmount: string,
    public readonly trigger: TriggerConditionDto,
    public readonly maxSolverFeeLovelace: string,
    public readonly ttlMs: number,
  ) {}
}

export class ListIntentsQuery {
  constructor(public readonly status?: string) {}
}

@CommandHandler(BuildIntentTxCommand)
export class BuildIntentTxHandler implements ICommandHandler<BuildIntentTxCommand, BuildTxResponseDto> {
  constructor(@Inject(DrizzleService) private readonly drizzle: DrizzleService) {}

  async execute(cmd: BuildIntentTxCommand): Promise<BuildTxResponseDto> {
    const [settings] = await this.drizzle.db
      .select()
      .from(protocolSettingsState)
      .where(eq(protocolSettingsState.id, "current"));
    if (settings?.pauseProtocol) {
      throw new BadRequestException({
        code: "PROTOCOL_PAUSED",
        message: "Creating Smart Action intents is blocked while protocol is paused",
      });
    }

    const inputAmt = parseBigIntString(cmd.inputAmount, "inputAmount");
    const minOut = parseBigIntString(cmd.minOutputAmount, "minOutputAmount");
    const maxSolverFee = parseBigIntString(cmd.maxSolverFeeLovelace, "maxSolverFeeLovelace");
    if (inputAmt <= 0n || minOut <= 0n || maxSolverFee < 0n) {
      throw new BadRequestException("Amounts must be positive");
    }

    const txHash = randomUUID().replace(/-/g, "").padEnd(64, "a").slice(0, 64);
    const intentId = randomUUID();
    const expiresAtMs = Date.now() + Math.max(60_000, cmd.ttlMs || 3_600_000);
    const expiresAtSlot = Math.floor(Date.now() / 1000) + 180;

    await this.drizzle.db.insert(pendingTxs).values({
      txHash,
      module: "intents",
      action: `CREATE_${cmd.actionKind.toUpperCase()}`,
      walletAddress: cmd.walletAddress,
      status: "BUILT",
      expiresAtSlot,
      metadata: { intentId, actionKind: cmd.actionKind },
    });

    await this.drizzle.db.insert(smartIntents).values({
      intentId,
      utxoRef: `${txHash}#0`,
      ownerCred: cmd.walletAddress,
      recipient: cmd.walletAddress,
      actionKind: cmd.actionKind,
      inputAsset: cmd.inputAsset,
      inputAmount: inputAmt.toString(),
      targetAsset: cmd.targetAsset,
      minOutputAmount: minOut.toString(),
      triggerJson: cmd.trigger,
      maxSolverFeeLovelace: maxSolverFee.toString(),
      protocolFeeBps: settings?.composerFeeBps ?? 20,
      expiresAtMs,
      status: "OPEN",
      slot: 1,
    });

    return {
      txHash,
      unsignedCbor: `84a40081825820${txHash.slice(0, 32)}`,
      feeLovelace: "350000",
      expiresAtSlot,
    };
  }
}

@QueryHandler(ListIntentsQuery)
export class ListIntentsHandler implements IQueryHandler<ListIntentsQuery> {
  constructor(@Inject(DrizzleService) private readonly drizzle: DrizzleService) {}

  async execute(query: ListIntentsQuery) {
    if (query.status) {
      return this.drizzle.db
        .select()
        .from(smartIntents)
        .where(eq(smartIntents.status, query.status));
    }
    return this.drizzle.db.select().from(smartIntents);
  }
}

@ApiTags("Smart Actions (#2)")
@Controller("api/v1/intents")
export class IntentsController {
  constructor(
    @Inject(CommandBus) private readonly commandBus: CommandBus,
    @Inject(QueryBus) private readonly queryBus: QueryBus,
    @Inject(ExecutionEngineService) private readonly engine: ExecutionEngineService,
    @Inject(DrizzleService) private readonly drizzle: DrizzleService,
  ) {}

  @Get()
  async list(@Query("status") status?: string) {
    return this.queryBus.execute(new ListIntentsQuery(status));
  }

  @Get("quote")
  async quote(
    @Query("inputAsset") inputAsset: string,
    @Query("targetAsset") targetAsset: string,
    @Query("inputAmount") inputAmount: string,
    @Query("slippageBps") slippageBps = "50",
  ) {
    const amt = parseBigIntString(inputAmount ?? "0", "inputAmount");
    const slip = BigInt(Number(slippageBps) || 50);
    const route = await this.engine.quoteBestRoute(inputAsset, targetAsset, amt);
    if (!route) {
      throw new BadRequestException("No liquidity route found for requested pair");
    }
    const minOutput = (route.grossAmountOut * (10_000n - slip)) / 10_000n;
    const protocolFee = (minOutput * 20n) / 10_000n;
    return {
      inputAsset,
      targetAsset,
      inputAmount: amt.toString(),
      expectedOut: route.grossAmountOut.toString(),
      minOutputAmount: minOutput.toString(),
      protocolFeeBps: 20,
      estimatedProtocolFee: protocolFee.toString(),
      totalBatcherFeeLovelace: route.totalBatcherFeeLovelace.toString(),
      estimatedTxFeeLovelace: route.estimatedTxFeeLovelace.toString(),
      legs: route.legs.map((l) => ({
        poolId: l.poolId,
        dexName: l.dexName,
        amountIn: l.amountIn.toString(),
        amountOut: l.amountOut.toString(),
        batcherFeeLovelace: l.batcherFeeLovelace.toString(),
      })),
    };
  }

  @Post("tx/build")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async buildIntent(
    @Body()
    body: {
      walletAddress: string;
      actionKind: ActionKindDto;
      inputAsset: string;
      inputAmount: string;
      targetAsset: string;
      minOutputAmount: string;
      trigger?: TriggerConditionDto;
      maxSolverFeeLovelace?: string;
      ttlMs?: number;
    },
  ) {
    return this.commandBus.execute(
      new BuildIntentTxCommand(
        body.walletAddress,
        body.actionKind ?? "ComposedSwap",
        body.inputAsset,
        body.inputAmount,
        body.targetAsset,
        body.minOutputAmount,
        body.trigger ?? { kind: "Immediate" },
        body.maxSolverFeeLovelace ?? "2000000",
        body.ttlMs ?? 3_600_000,
      ),
    );
  }

  /** Pause-exempt Cancel endpoint (`S-I3`, `A-I5`). */
  @Post(":intentId/cancel")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async cancelIntent(@Param("intentId") intentId: string) {
    await this.drizzle.db
      .update(smartIntents)
      .set({ status: "CANCELLED" })
      .where(eq(smartIntents.intentId, intentId));
    return { intentId, status: "CANCELLED" };
  }
}
