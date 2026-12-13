import { Controller, Get, Inject } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { eq } from "drizzle-orm";

import { CardanoTxService } from "../../core/cardano-tx.service.js";
import { ChainProviderService } from "../../core/chain-provider.service.js";
import { DrizzleService } from "../../core/drizzle.service.js";
import { dexPoolSnapshots, protocolSettingsState } from "../../core/schema.js";

@ApiTags("Pools & Settings")
@Controller("api/v1")
export class PoolsAndSettingsController {
  constructor(
    @Inject(DrizzleService) private readonly drizzle: DrizzleService,
    @Inject(ChainProviderService) private readonly chainProvider: ChainProviderService,
    @Inject(CardanoTxService) private readonly cardanoTx: CardanoTxService,
  ) {}

  @Get("network/status")
  async getNetworkStatus() {
    return this.chainProvider.getNetworkStatus();
  }

  @Get("settings")
  async getSettings() {
    const live = await this.cardanoTx.syncLiveSettings();
    if (live) {
      const treasuryCred = live.params.treasury.hash;
      await this.drizzle.db
        .insert(protocolSettingsState)
        .values({
          id: "current",
          utxoRef: live.utxoRef,
          pauseProtocol: live.params.pauseProtocol,
          defaultSwapFeeBps: live.params.defaultSwapFeeBps,
          protocolFeeShareBps: live.params.protocolFeeShareBps,
          composerFeeBps: live.params.composerFeeBps,
          loanOriginationFeeBps: live.params.loanOriginationFeeBps,
          treasuryCred,
          slot: 1,
        })
        .onConflictDoUpdate({
          target: protocolSettingsState.id,
          set: {
            utxoRef: live.utxoRef,
            pauseProtocol: live.params.pauseProtocol,
            defaultSwapFeeBps: live.params.defaultSwapFeeBps,
            protocolFeeShareBps: live.params.protocolFeeShareBps,
            composerFeeBps: live.params.composerFeeBps,
            loanOriginationFeeBps: live.params.loanOriginationFeeBps,
            treasuryCred,
          },
        });
    }

    const [row] = await this.drizzle.db
      .select()
      .from(protocolSettingsState)
      .where(eq(protocolSettingsState.id, "current"));
    return (
      row ?? {
        id: "current",
        utxoRef: "unlaunched",
        pauseProtocol: false,
        defaultSwapFeeBps: 30,
        protocolFeeShareBps: 0,
        composerFeeBps: 20,
        loanOriginationFeeBps: 50,
        treasuryCred: "",
        slot: 0,
      }
    );
  }

  @Get("pools")
  async listPools() {
    return this.drizzle.db.select().from(dexPoolSnapshots);
  }
}
