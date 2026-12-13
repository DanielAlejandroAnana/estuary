import "reflect-metadata";

import { BadRequestException, UnprocessableEntityException, type ExecutionContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { eq } from "drizzle-orm";
import { firstValueFrom, of, throwError } from "rxjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AppModule } from "./app.module.js";
import { CardanoTxService } from "./core/cardano-tx.service.js";
import { ChainProviderService } from "./core/chain-provider.service.js";
import { DrizzleService } from "./core/drizzle.service.js";
import { IdempotencyInterceptor } from "./core/idempotency.interceptor.js";
import {
  dexPoolSnapshots,
  farmVaults,
  p2pLoans,
  pendingTxs,
  protocolSettingsState,
  smartIntents,
  solverPnlLedger,
  stakingPositions,
} from "./core/schema.js";
import { RollbackProjectorService } from "./indexer/rollback-projector.service.js";
import { DefaultDryRunExecutor, ExecutionEngineService, type TxExecutorPort } from "./modules/engine/execution-engine.service.js";
import { BuildIntentTxCommand, BuildIntentTxHandler, IntentsController } from "./modules/intents/intents.controller.js";
import { LoansController } from "./modules/loans/loans.controller.js";
import { StakingController } from "./modules/staking/staking.controller.js";
import { TxController } from "./modules/tx/tx.controller.js";
import { WalletsController } from "./modules/wallets/wallets.controller.js";

function mockHttpContext(headers: Record<string, string>, body: Record<string, unknown>, path = "/api/v1/intents/tx/build") {
  const responseHeaders: Record<string, string> = {};
  let statusCode = 201;
  const req = { headers, body, path };
  const res = {
    get statusCode() {
      return statusCode;
    },
    setHeader(k: string, v: string) {
      responseHeaders[k] = v;
    },
    status(code: number) {
      statusCode = code;
    },
  };
  const ctx = {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  } as unknown as ExecutionContext;
  return { ctx, responseHeaders, getStatus: () => statusCode };
}

describe("Estuary API — Core, Rollback Projector & Strategy #8 Execution Engine", () => {
  let drizzle: DrizzleService;
  let projector: RollbackProjectorService;
  let idemp: IdempotencyInterceptor;

  beforeEach(async () => {
    drizzle = new DrizzleService();
    await drizzle.init(""); // embedded PGlite
    projector = new RollbackProjectorService(drizzle);
    idemp = new IdempotencyInterceptor(drizzle);
  });

  afterEach(async () => {
    await drizzle.onModuleDestroy();
  });

  it("enforces ARCH-IDEMP: rejects missing key, replays same payload, rejects 422 mismatch, releases on 5xx", async () => {
    const bad = mockHttpContext({}, { walletAddress: "addr_test1a", amount: "100" });
    expect(() => idemp.intercept(bad.ctx, { handle: () => of({ ok: true }) })).toThrow(
      BadRequestException,
    );

    const first = mockHttpContext(
      { "idempotency-key": "key-1" },
      { walletAddress: "addr_test1a", amount: "100" },
    );
    const r1 = await firstValueFrom(
      idemp.intercept(first.ctx, { handle: () => of({ txHash: "abc" }) }),
    );
    expect(r1).toEqual({ txHash: "abc" });
    expect(first.responseHeaders["Idempotency-Replayed"]).toBeUndefined();

    // Replay same key + payload
    const replay = mockHttpContext(
      { "idempotency-key": "key-1" },
      { amount: "100", walletAddress: "addr_test1a" }, // different key order -> canonical hash matches!
    );
    const r2 = await firstValueFrom(
      idemp.intercept(replay.ctx, { handle: () => of({ txHash: "SHOULD_NOT_RUN" }) }),
    );
    expect(r2).toEqual({ txHash: "abc" });
    expect(replay.responseHeaders["Idempotency-Replayed"]).toBe("true");

    // Different payload with same key -> 422
    const mismatch = mockHttpContext(
      { "idempotency-key": "key-1" },
      { walletAddress: "addr_test1a", amount: "999" },
    );
    await expect(
      firstValueFrom(idemp.intercept(mismatch.ctx, { handle: () => of({}) })),
    ).rejects.toThrow(UnprocessableEntityException);

    // Transient 5xx releases lock so retry succeeds
    const failReq = mockHttpContext({ "idempotency-key": "key-retry" }, { walletAddress: "addr_test1a" });
    await expect(
      firstValueFrom(
        idemp.intercept(failReq.ctx, { handle: () => throwError(() => new Error("Provider timeout")) }),
      ),
    ).rejects.toThrow(/Provider timeout/);

    const retryReq = mockHttpContext({ "idempotency-key": "key-retry" }, { walletAddress: "addr_test1a" });
    const r3 = await firstValueFrom(
      idemp.intercept(retryReq.ctx, { handle: () => of({ recovered: true }) }),
    );
    expect(r3).toEqual({ recovered: true });
  });

  it("performs slot-atomic block ingestion and rollback (ARCH-I2, E-R3)", async () => {
    await drizzle.db.insert(pendingTxs).values({
      txHash: "tx_100",
      module: "intents",
      action: "CREATE",
      walletAddress: "addr_test1a",
      status: "SUBMITTED",
      expiresAtSlot: 500,
      metadata: {},
    });

    await projector.ingestBlock({
      network: "devnet",
      slot: 100,
      blockHash: "hash_100",
      blockHeight: 10,
      events: [{ txHash: "tx_100", eventType: "TX_CONFIRMED", payload: {} }],
    });

    let [txRow] = await drizzle.db.select().from(pendingTxs).where(eq(pendingTxs.txHash, "tx_100"));
    expect(txRow?.status).toBe("CONFIRMED");
    expect(txRow?.confirmedSlot).toBe(100);

    // Roll back to slot 95 -> tx_100 must revert to SUBMITTED
    await projector.rollbackToSlot("devnet", 95, "hash_95");
    [txRow] = await drizzle.db.select().from(pendingTxs).where(eq(pendingTxs.txHash, "tx_100"));
    expect(txRow?.status).toBe("SUBMITTED");
    expect(txRow?.confirmedSlot).toBeNull();
  });

  it("executes Strategy #2 stop-loss on fresh oracle + Strategy #8 cross-DEX arb and logs PnL", async () => {
    const engine = new ExecutionEngineService(drizzle, new DefaultDryRunExecutor());

    await drizzle.db.insert(dexPoolSnapshots).values([
      {
        id: "p1",
        dexName: "estuary",
        poolId: "pool_1",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: "100000000",
        reserveB: "200000000",
        feeBps: 30,
        batcherFeeLovelace: "0",
        utxoRef: "p1#0",
        slot: 10,
      },
      {
        id: "p2",
        dexName: "minswap",
        poolId: "pool_2",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: "200000000",
        reserveB: "100000000",
        feeBps: 30,
        batcherFeeLovelace: "0",
        utxoRef: "p2#0",
        slot: 10,
      },
    ]);

    const now = 1_000_000;
    await drizzle.db.insert(smartIntents).values({
      intentId: "intent-stoploss-1",
      utxoRef: "intent_tx#0",
      ownerCred: "owner_1",
      recipient: "addr_test1_owner",
      actionKind: "StopLossRepay",
      inputAsset: "lovelace",
      inputAmount: "10000000",
      targetAsset: "usdm",
      minOutputAmount: "15000000",
      triggerJson: {
        kind: "PriceBelow",
        oracleNftUnit: "oracle_ada_usd",
        triggerPriceNum: "55",
        triggerPriceDenom: "100",
      },
      maxSolverFeeLovelace: "2000000",
      protocolFeeBps: 20,
      expiresAtMs: now + 600_000,
      status: "OPEN",
      slot: 10,
    });

    // Stale oracle -> intent must NOT execute (E-R5)
    engine.upsertOracle({
      oracleNftUnit: "oracle_ada_usd",
      priceNum: 50n,
      priceDenom: 100n,
      validUntilMs: now - 1,
    });
    const tickStale = await engine.runTick(now, 11);
    expect(tickStale.executedIntents).toEqual([]);
    // Cross-DEX arb DID execute on the skewed pools (E-C1)
    expect(tickStale.executedArbs.length).toBe(1);

    // Fresh oracle below trigger (0.50 <= 0.55) -> intent executes (E-C2)
    engine.upsertOracle({
      oracleNftUnit: "oracle_ada_usd",
      priceNum: 50n,
      priceDenom: 100n,
      validUntilMs: now + 100_000,
    });
    const tickFresh = await engine.runTick(now, 12);
    expect(tickFresh.executedIntents).toEqual(["intent-stoploss-1"]);

    const pnl = await drizzle.db.select().from(solverPnlLedger);
    expect(pnl.length).toBeGreaterThanOrEqual(2);
    expect(pnl.some((r) => r.strategy === "SMART_ACTION")).toBe(true);
    expect(pnl.some((r) => r.strategy === "ARB" && BigInt(r.netPnlLovelace) > 0n)).toBe(true);
  });

  it("halts on Settings pause (E-R6) and trips circuit breaker after 5 consecutive failures (E-R4)", async () => {
    const failingExecutor: TxExecutorPort = {
      async evaluateAndSubmit() {
        return { ok: false, errorCode: "EVAL_TX_FAILED" };
      },
    };
    const engine = new ExecutionEngineService(drizzle, failingExecutor);

    await drizzle.db.insert(protocolSettingsState).values({
      id: "current",
      utxoRef: "s#0",
      pauseProtocol: true,
      defaultSwapFeeBps: 30,
      protocolFeeShareBps: 0,
      composerFeeBps: 20,
      loanOriginationFeeBps: 50,
      treasuryCred: "t",
      slot: 1,
    });

    const pausedTick = await engine.runTick();
    expect(pausedTick.haltedReason).toBe("SETTINGS_PAUSED");

    // Unpause and seed skewed pools so arb attempts fail 5 times -> trips circuit breaker
    await drizzle.db
      .update(protocolSettingsState)
      .set({ pauseProtocol: false })
      .where(eq(protocolSettingsState.id, "current"));

    await drizzle.db.insert(dexPoolSnapshots).values([
      {
        id: "p1",
        dexName: "estuary",
        poolId: "pool_1",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: "100000000",
        reserveB: "200000000",
        feeBps: 30,
        batcherFeeLovelace: "0",
        utxoRef: "p1#0",
        slot: 10,
      },
      {
        id: "p2",
        dexName: "minswap",
        poolId: "pool_2",
        assetA: "lovelace",
        assetB: "usdm",
        reserveA: "200000000",
        reserveB: "100000000",
        feeBps: 30,
        batcherFeeLovelace: "0",
        utxoRef: "p2#0",
        slot: 10,
      },
    ]);

    for (let i = 0; i < 5; i++) {
      await engine.runTick();
    }
    const status = await engine.getStatus();
    expect(status.circuitBreakerTripped).toBe(true);
    const halted = await engine.runTick();
    expect(halted.haltedReason).toBe("CIRCUIT_BREAKER_TRIPPED");
  });

  it("bootstraps full AppModule DI and Swagger document under esbuild/tsx", async () => {
    const app = await NestFactory.create(AppModule, { logger: false });
    try {
      const swaggerConfig = new DocumentBuilder()
        .setTitle("Estuary DeFi API")
        .setVersion("0.1.0")
        .build();
      const doc = SwaggerModule.createDocument(app, swaggerConfig);
      SwaggerModule.setup("api/docs", app, doc);
      await app.init();

      expect(app.get(ExecutionEngineService)).toBeInstanceOf(ExecutionEngineService);
      expect(app.get(IntentsController)).toBeInstanceOf(IntentsController);
      expect(app.get(LoansController)).toBeInstanceOf(LoansController);
      expect(app.get(StakingController)).toBeInstanceOf(StakingController);
      expect(app.get(WalletsController)).toBeInstanceOf(WalletsController);
      expect(app.get(ChainProviderService)).toBeInstanceOf(ChainProviderService);
      expect(app.get(CardanoTxService)).toBeInstanceOf(CardanoTxService);
      expect(Object.keys(doc.paths).length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it("builds demo fallback intent tx in offline mode and relays TxController submit", async () => {
    process.env.ESTUARY_OFFLINE_TEST = "1";
    const chainProvider = new ChainProviderService();
    const cardanoTx = new CardanoTxService(chainProvider);
    const handler = new BuildIntentTxHandler(drizzle, cardanoTx);

    const built = await handler.execute(
      new BuildIntentTxCommand(
        "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        "ComposedSwap",
        "lovelace",
        "5000000",
        "lovelace",
        "2000000",
        { kind: "Immediate" },
        "2000000",
        3_600_000,
      ),
    );
    expect(built.mode).toBe("demo");
    expect(built.intentId).toBeDefined();

    const txCtrl = new TxController(drizzle, chainProvider, cardanoTx);
    const sub = await txCtrl.submit({
      txHash: built.txHash,
      signedCbor: "84a400",
      walletAddress: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
    });
    expect(sub.status).toBe("SUBMITTED");
    expect(sub.submittedOnChain).toBe(false);
  });

  it("associates, CIP-8 verifies, flags Mainnet mismatch, lists, and dissociates Lace wallets", async () => {
    process.env.ESTUARY_OFFLINE_TEST = "1";
    const chainProvider = new ChainProviderService();
    const wallets = new WalletsController(drizzle, chainProvider);
    const laceHex = `60${"00".repeat(28)}`;

    const ch = await wallets.challenge({ rawHexAddress: laceHex, walletName: "lace" });
    expect(ch.bech32Address).toBe("addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t");
    expect(ch.nonce).toMatch(/^[0-9a-f]{32}$/);

    // Valid CIP-8 signature on Preprod (networkId: 0)
    const assoc = await wallets.associate({
      rawHexAddress: laceHex,
      walletName: "lace",
      networkId: 0,
      balanceLovelace: "1250000000",
      nonce: ch.nonce,
      cip8Signature: { key: "a401...", signature: "8458..." },
    });
    expect(assoc.verified).toBe(true);
    expect(assoc.networkMismatch).toBe(false);
    expect(assoc.balanceLovelace).toBe("1250000000");

    // Mainnet address / networkId: 1 triggers networkMismatch against Preprod/Testnet
    const mainnetHex = `61${"11".repeat(28)}`;
    const mismatch = await wallets.associate({
      rawHexAddress: mainnetHex,
      walletName: "lace",
      networkId: 1,
      balanceLovelace: "5000000",
    });
    expect(mismatch.verified).toBe(false);
    expect(mismatch.networkMismatch).toBe(true);
    expect(mismatch.expectedNetworkId).toBe(0);

    const list = await wallets.list();
    expect(list.length).toBe(2);

    const del = await wallets.dissociate(assoc.bech32Address);
    expect(del.dissociated).toBe(true);
    expect((await wallets.list()).length).toBe(1);
  });

  it("supports Option B2 claimFarmRewards on active #3 LP-collateral loan and #8 underwater LP liquidation", async () => {
    const engine = new ExecutionEngineService(drizzle, new DefaultDryRunExecutor());
    const loansCtrl = new LoansController(drizzle, engine);
    const now = 2_000_000;

    await drizzle.db.insert(dexPoolSnapshots).values({
      id: "estuary-ada-usdm",
      dexName: "estuary",
      poolId: "estuary_pool_ada_usdm",
      assetA: "lovelace",
      assetB: "usdm",
      reserveA: "100000000",
      reserveB: "100000000",
      feeBps: 30,
      batcherFeeLovelace: "0",
      utxoRef: "pool#0",
      slot: 1,
    });

    await drizzle.db.insert(farmVaults).values({
      vaultId: "vault-1",
      vaultNft: "vault_nft_1",
      pairLabel: "ADA/USDM LP Farm",
      stakedAsset: "estuary_lp",
      rewardAsset: "estuary_token",
      rewardBalance: "50000000",
      rateNum: "1",
      rateDenom: "1000000",
      vestingDurationMs: 0,
      utxoRef: "v#0",
      slot: 1,
    });

    await drizzle.db.insert(p2pLoans).values({
      loanId: "lp-loan-b2-1",
      utxoRef: "loan#0",
      loanMode: "LpCollateral",
      status: "ACTIVE",
      borrowerCred: "addr_test1_borrower",
      lenderCred: "addr_test1_lender",
      collateralAsset: "estuary_lp",
      collateralAmount: "50000000",
      principalAsset: "usdm",
      principalAmount: "60000000",
      interestAmount: "6000000",
      durationMs: 86_400_000,
      deadlineMs: now + 86_400_000,
      poolId: "estuary_pool_ada_usdm",
      oracleNftUnit: "oracle_ada_usd",
      liqThresholdBps: 8000,
      liqBonusBps: 500,
      farmVaultId: "vault-1",
      lastClaimedAtMs: now - 100_000,
      rawDatum: {},
      slot: 1,
    });

    const claimed = await loansCtrl.claimFarmRewards("lp-loan-b2-1", { nowMs: now });
    expect(claimed.claimedEstuaryReward).toBe("5000000");
    expect(claimed.payoutMode).toBe("IMMEDIATE");

    engine.upsertOracle({
      oracleNftUnit: "oracle_ada_usd",
      priceNum: 40n,
      priceDenom: 100n,
      validUntilMs: now + 100_000,
    });
    const tick = await engine.runTick(now, 15);
    expect(tick.executedLiquidations).toEqual(["lp-loan-b2-1"]);

    const [updatedLoan] = await drizzle.db
      .select()
      .from(p2pLoans)
      .where(eq(p2pLoans.loanId, "lp-loan-b2-1"));
    expect(updatedLoan?.status).toBe("LIQUIDATED");

    const pnlRows = await drizzle.db.select().from(solverPnlLedger);
    expect(pnlRows.some((r) => r.strategy === "LIQUIDATION")).toBe(true);
  });

  it("allows pause-exempt EmergencyUnstake even when protocol is paused (S-I3, K-I4)", async () => {
    const stakingCtrl = new StakingController(drizzle);

    await drizzle.db.insert(protocolSettingsState).values({
      id: "current",
      utxoRef: "s#0",
      pauseProtocol: true,
      defaultSwapFeeBps: 30,
      protocolFeeShareBps: 0,
      composerFeeBps: 20,
      loanOriginationFeeBps: 50,
      treasuryCred: "t",
      slot: 1,
    });

    await drizzle.db.insert(stakingPositions).values({
      positionId: "pos-1",
      vaultId: "vault-1",
      ownerCred: "addr_test1_staker",
      stakedAsset: "estuary_lp",
      stakedAmount: "25000000",
      stakedAtMs: 1_000_000,
      lastClaimedAtMs: 1_000_000,
      utxoRef: "pos#0",
      status: "ACTIVE",
      slot: 1,
    });

    const exited = await stakingCtrl.emergencyUnstake("pos-1");
    expect(exited.status).toBe("EMERGENCY_UNSTAKED");

    const engine = new ExecutionEngineService(drizzle, new DefaultDryRunExecutor());
    const loansCtrl = new LoansController(drizzle, engine);
    await drizzle.db.insert(p2pLoans).values({
      loanId: "open-loan-cancel-paused",
      utxoRef: "loan_open#0",
      loanMode: "LpCollateral",
      status: "OPEN",
      borrowerCred: "addr_test1_borrower",
      lenderCred: null,
      collateralAsset: "estuary_lp",
      collateralAmount: "25000000",
      principalAsset: "usdm",
      principalAmount: "10000000",
      interestAmount: "500000",
      durationMs: 86_400_000,
      deadlineMs: null,
      poolId: "estuary_pool_ada_usdm",
      oracleNftUnit: "oracle_ada_usd",
      liqThresholdBps: 8000,
      liqBonusBps: 500,
      farmVaultId: null,
      lastClaimedAtMs: 0,
      rawDatum: {},
      slot: 1,
    });
    const cancelled = await loansCtrl.cancelLoan("open-loan-cancel-paused");
    expect(cancelled.status).toBe("CANCELLED");
  });
});
