import { Controller, Get, Inject } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { eq } from "drizzle-orm";

import { ChainProviderService } from "../../core/chain-provider.service.js";
import { DrizzleService } from "../../core/drizzle.service.js";
import { dexPoolSnapshots, protocolSettingsState } from "../../core/schema.js";

@ApiTags("Pools & Settings")
@Controller("api/v1")
export class PoolsAndSettingsController {
  constructor(
    @Inject(DrizzleService) private readonly drizzle: DrizzleService,
    @Inject(ChainProviderService) private readonly chainProvider: ChainProviderService,
  ) {}

  @Get("network/status")
  async getNetworkStatus() {
    return this.chainProvider.getNetworkStatus();
  }

  @Get("settings")
  async getSettings() {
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
