import "reflect-metadata";

import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";

import { AppModule } from "./app.module.js";
import { DrizzleService } from "./core/drizzle.service.js";
import {
  dexPoolSnapshots,
  farmVaults,
  p2pLoans,
  protocolSettingsState,
} from "./core/schema.js";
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

  // Phase 2: Seed 2 ESTUARY incentive farm vaults (immediate + 14-day linear_vesting)
  // and 1 active #3 LP-collateral loan enrolled in Option B2 direct farming.
  const seededAt = Date.now() - 3_600_000;
  await drizzle.db
    .insert(farmVaults)
    .values([
      {
        vaultId: "vault-ada-usdm-immediate",
        vaultNft: "vault_nft_ada_usdm",
        pairLabel: "ADA / USDM LP Farm",
        stakedAsset: "estuary_lp_ada_usdm",
        rewardAsset: "estuary_token",
        rewardBalance: "500000000000",
        rateNum: "1",
        rateDenom: "1000000000",
        vestingDurationMs: 0,
        utxoRef: "vault_ada_usdm#0",
        slot: 1,
      },
      {
        vaultId: "vault-ada-djed-vested",
        vaultNft: "vault_nft_ada_djed",
        pairLabel: "ADA / DJED LP Farm (14d Vesting)",
        stakedAsset: "estuary_lp_ada_djed",
        rewardAsset: "estuary_token",
        rewardBalance: "250000000000",
        rateNum: "2",
        rateDenom: "1000000000",
        vestingDurationMs: 14 * 86_400_000,
        utxoRef: "vault_ada_djed#0",
        slot: 1,
      },
    ])
    .onConflictDoNothing();

  await drizzle.db
    .insert(p2pLoans)
    .values({
      loanId: "demo-lp-loan-b2",
      utxoRef: "demo_lp_loan#0",
      loanMode: "LpCollateral",
      status: "ACTIVE",
      borrowerCred: "addr_test1_demo_borrower",
      lenderCred: "addr_test1_demo_lender",
      collateralAsset: "estuary_lp_ada_usdm",
      collateralAmount: "50000000000",
      principalAsset: "usdm",
      principalAmount: "15000000000",
      interestAmount: "750000000",
      durationMs: 7 * 86_400_000,
      deadlineMs: Date.now() + 6 * 86_400_000,
      poolId: "estuary_pool_ada_usdm",
      oracleNftUnit: "oracle_ada_usd",
      liqThresholdBps: 8000,
      liqBonusBps: 500,
      farmVaultId: "vault-ada-usdm-immediate",
      lastClaimedAtMs: seededAt,
      rawDatum: { loanMode: "LpCollateral", farmVaultId: "vault-ada-usdm-immediate" },
      slot: 1,
    })
    .onConflictDoNothing();
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const corsOriginRaw = process.env.CORS_ORIGIN?.trim();
  if (corsOriginRaw) {
    const origins = corsOriginRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    app.enableCors({ origin: origins });
  } else {
    app.enableCors();
  }

  const swaggerConfig = new DocumentBuilder()
    .setTitle("Estuary DeFi API")
    .setDescription(
      "Phase 1 & 2 Modular Monolith: Strategy #2 Smart Actions + Strategy #3 LP Loans + Integrated B2 Farm + Strategy #8 Execution Engine",
    )
    .setVersion("0.2.0")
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
