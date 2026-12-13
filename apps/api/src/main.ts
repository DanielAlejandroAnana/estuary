import "reflect-metadata";

import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";

import { AppModule } from "./app.module.js";
import { DrizzleService } from "./core/drizzle.service.js";
import { dexPoolSnapshots, protocolSettingsState } from "./core/schema.js";
import { ExecutionEngineService } from "./modules/engine/execution-engine.service.js";

async function seedDemoStateIfEmpty(drizzle: DrizzleService, engine: ExecutionEngineService) {
  const pools = await drizzle.db.select().from(dexPoolSnapshots);
  if (pools.length > 0) return;

  await drizzle.db
    .insert(protocolSettingsState)
    .values({
      id: "current",
      utxoRef: "devnet_settings#0",
      pauseProtocol: false,
      defaultSwapFeeBps: 30,
      protocolFeeShareBps: 0,
      composerFeeBps: 20,
      loanOriginationFeeBps: 50,
      treasuryCred: "addr_test1_estuary_treasury",
      slot: 1,
    })
    .onConflictDoNothing();

  // Seed multi-DEX ADA/USDM & ADA/DJED snapshots for local Phase 1 dev/preview
  await drizzle.db.insert(dexPoolSnapshots).values([
    {
      id: "estuary-ada-usdm",
      dexName: "estuary",
      poolId: "estuary_pool_ada_usdm",
      assetA: "lovelace",
      assetB: "usdm",
      reserveA: "500000000000", // 500k ADA
      reserveB: "260000000000", // 260k USDM ($0.52/ADA)
      feeBps: 30,
      batcherFeeLovelace: "0",
      utxoRef: "estuary_ada_usdm#0",
      slot: 1,
    },
    {
      id: "minswap-ada-usdm",
      dexName: "minswap",
      poolId: "minswap_pool_ada_usdm",
      assetA: "lovelace",
      assetB: "usdm",
      reserveA: "800000000000", // 800k ADA
      reserveB: "400000000000", // 400k USDM ($0.50/ADA -> cross-DEX spread!)
      feeBps: 30,
      batcherFeeLovelace: "1500000",
      utxoRef: "minswap_ada_usdm#0",
      slot: 1,
    },
    {
      id: "wingriders-ada-djed",
      dexName: "wingriders",
      poolId: "wingriders_pool_ada_djed",
      assetA: "lovelace",
      assetB: "djed",
      reserveA: "300000000000",
      reserveB: "153000000000",
      feeBps: 35,
      batcherFeeLovelace: "2000000",
      utxoRef: "wingriders_ada_djed#0",
      slot: 1,
    },
  ]);

  engine.upsertOracle({
    oracleNftUnit: "oracle_ada_usd",
    priceNum: 51n,
    priceDenom: 100n,
    validUntilMs: Date.now() + 86_400_000,
  });
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();

  const swaggerConfig = new DocumentBuilder()
    .setTitle("Estuary DeFi API")
    .setDescription("Phase 1 Modular Monolith: Strategy #2 Smart Actions + Strategy #8 Execution Engine + Pools")
    .setVersion("0.1.0")
    .build();
  const doc = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup("api/docs", app, doc);

  const drizzle = app.get(DrizzleService);
  const engine = app.get(ExecutionEngineService);
  await app.init();
  if (process.env.SEED_DEMO !== "false") {
    await seedDemoStateIfEmpty(drizzle, engine);
  }

  const port = Number(process.env.PORT ?? 4000);
  await app.listen(port);
  console.log(`Estuary API listening on http://localhost:${port} (Swagger: /api/docs)`);
}

bootstrap();
