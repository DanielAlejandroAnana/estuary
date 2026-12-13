import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, Post, UseInterceptors } from "@nestjs/common";
import { ApiHeader, ApiTags } from "@nestjs/swagger";
import { eq } from "drizzle-orm";

import { CardanoTxService } from "../../core/cardano-tx.service.js";
import { ChainProviderService } from "../../core/chain-provider.service.js";
import { DrizzleService } from "../../core/drizzle.service.js";
import { IdempotencyInterceptor } from "../../core/idempotency.interceptor.js";
import { pendingTxs } from "../../core/schema.js";

@ApiTags("Tx Relay")
@Controller("api/v1/tx")
export class TxController {
  constructor(
    @Inject(DrizzleService) private readonly drizzle: DrizzleService,
    @Inject(ChainProviderService) private readonly chainProvider: ChainProviderService,
    @Inject(CardanoTxService) private readonly cardanoTx: CardanoTxService,
  ) {}

  @Post("submit")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @UseInterceptors(IdempotencyInterceptor)
  async submit(
    @Body()
    body: {
      txHash: string;
      signedCbor?: string;
      unsignedCbor?: string;
      witnessSetCbor?: string;
      walletAddress?: string;
      alreadySubmitted?: boolean;
    },
  ) {
    let fullSignedCbor = body.signedCbor ?? "";
    if (!fullSignedCbor && body.unsignedCbor && body.witnessSetCbor) {
      try {
        fullSignedCbor = await this.cardanoTx.assembleTx(
          body.unsignedCbor,
          body.witnessSetCbor,
        );
      } catch (err) {
        throw new BadRequestException({
          code: "WITNESS_ASSEMBLY_FAILED",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let submittedOnChain = Boolean(body.alreadySubmitted);
    let submitError: string | undefined;
    if (!body.alreadySubmitted && fullSignedCbor && this.chainProvider.getMode() !== "demo") {
      const chainRes = await this.chainProvider.submitSignedTx(fullSignedCbor);
      submittedOnChain = chainRes.submittedOnChain;
      submitError = chainRes.error;
    }
    const existing = await this.drizzle.db
      .select()
      .from(pendingTxs)
      .where(eq(pendingTxs.txHash, body.txHash));

    if (existing.length > 0) {
      await this.drizzle.db
        .update(pendingTxs)
        .set({ status: "SUBMITTED" })
        .where(eq(pendingTxs.txHash, body.txHash));
    } else {
      await this.drizzle.db.insert(pendingTxs).values({
        txHash: body.txHash,
        module: "tx",
        action: "RELAY",
        walletAddress: body.walletAddress ?? "unknown",
        status: "SUBMITTED",
        expiresAtSlot: Math.floor(Date.now() / 1000) + 180,
        metadata: { cborBytes: fullSignedCbor.length / 2 },
      });
    }

    const cfg = this.chainProvider.getProviderConfig();
    const explorerUrl =
      submittedOnChain && cfg.cardanoNetwork === "preprod"
        ? `https://preprod.cardanoscan.io/transaction/${body.txHash}`
        : undefined;

    return {
      txHash: body.txHash,
      status: "SUBMITTED",
      submittedOnChain,
      ...(explorerUrl ? { explorerUrl } : {}),
      ...(submitError ? { submitError } : {}),
    };
  }

  @Get(":txHash")
  async getStatus(@Param("txHash") txHash: string) {
    const [row] = await this.drizzle.db
      .select()
      .from(pendingTxs)
      .where(eq(pendingTxs.txHash, txHash));
    if (!row) throw new NotFoundException(`Transaction ${txHash} not found`);
    return row;
  }
}
