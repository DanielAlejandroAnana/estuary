import { Module } from "@nestjs/common";
import { CqrsModule } from "@nestjs/cqrs";

import { CardanoTxService } from "./core/cardano-tx.service.js";
import { ChainProviderService } from "./core/chain-provider.service.js";
import { DrizzleService } from "./core/drizzle.service.js";
import { IdempotencyInterceptor } from "./core/idempotency.interceptor.js";
import { RollbackProjectorService } from "./indexer/rollback-projector.service.js";
import { EngineController } from "./modules/engine/engine.controller.js";
import { ExecutionEngineService } from "./modules/engine/execution-engine.service.js";
import {
  BuildIntentTxHandler,
  IntentsController,
  ListIntentsHandler,
} from "./modules/intents/intents.controller.js";
import { LoansController } from "./modules/loans/loans.controller.js";
import { PoolsAndSettingsController } from "./modules/pools/pools-settings.controller.js";
import { StakingController } from "./modules/staking/staking.controller.js";
import { TxController } from "./modules/tx/tx.controller.js";
import { WalletsController } from "./modules/wallets/wallets.controller.js";

@Module({
  imports: [CqrsModule],
  controllers: [
    PoolsAndSettingsController,
    IntentsController,
    EngineController,
    LoansController,
    StakingController,
    TxController,
    WalletsController,
  ],
  providers: [
    DrizzleService,
    ChainProviderService,
    CardanoTxService,
    IdempotencyInterceptor,
    RollbackProjectorService,
    ExecutionEngineService,
    BuildIntentTxHandler,
    ListIntentsHandler,
  ],
  exports: [
    DrizzleService,
    ChainProviderService,
    CardanoTxService,
    RollbackProjectorService,
    ExecutionEngineService,
  ],
})
export class AppModule {}
