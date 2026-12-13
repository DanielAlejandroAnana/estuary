import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// Core + Phase 1 Schema (`spec/architecture.md` §6, `spec/execution-engine.md` §5)
// All token/lovelace quantities use `numeric(38, 0)` (`ARCH-I1`).

export const indexerCheckpoints = pgTable("indexer_checkpoints", {
  network: text("network").primaryKey(),
  slot: bigint("slot", { mode: "number" }).notNull(),
  blockHash: text("block_hash").notNull(),
  blockHeight: integer("block_height").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const utxoEvents = pgTable("utxo_events", {
  id: serial("id").primaryKey(),
  slot: bigint("slot", { mode: "number" }).notNull(),
  blockHash: text("block_hash").notNull(),
  txHash: text("tx_hash").notNull(),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").notNull(),
});

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    id: serial("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    route: text("route").notNull(),
    walletAddress: text("wallet_address").notNull(),
    requestHash: text("request_hash").notNull(),
    status: text("status").notNull(), // IN_PROGRESS | COMPLETED
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("idemp_key_route_wallet_idx").on(
      t.idempotencyKey,
      t.route,
      t.walletAddress,
    ),
  ],
);

export const pendingTxs = pgTable("pending_txs", {
  txHash: text("tx_hash").primaryKey(),
  module: text("module").notNull(),
  action: text("action").notNull(),
  walletAddress: text("wallet_address").notNull(),
  status: text("status").notNull(), // BUILT | SUBMITTED | CONFIRMED | EXPIRED
  expiresAtSlot: bigint("expires_at_slot", { mode: "number" }).notNull(),
  confirmedSlot: bigint("confirmed_slot", { mode: "number" }),
  metadata: jsonb("metadata").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const protocolSettingsState = pgTable("protocol_settings_state", {
  id: text("id").primaryKey(),
  utxoRef: text("utxo_ref").notNull(),
  pauseProtocol: boolean("pause_protocol").notNull(),
  defaultSwapFeeBps: integer("default_swap_fee_bps").notNull(),
  protocolFeeShareBps: integer("protocol_fee_share_bps").notNull(),
  composerFeeBps: integer("composer_fee_bps").notNull(),
  loanOriginationFeeBps: integer("loan_origination_fee_bps").notNull(),
  treasuryCred: text("treasury_cred").notNull(),
  nextSettings: jsonb("next_settings"),
  nextApplyMs: bigint("next_apply_ms", { mode: "number" }),
  slot: bigint("slot", { mode: "number" }).notNull(),
});

export const dexPoolSnapshots = pgTable("dex_pool_snapshots", {
  id: text("id").primaryKey(),
  dexName: text("dex_name").notNull(),
  poolId: text("pool_id").notNull(),
  assetA: text("asset_a").notNull(),
  assetB: text("asset_b").notNull(),
  reserveA: numeric("reserve_a", { precision: 38, scale: 0 }).notNull(),
  reserveB: numeric("reserve_b", { precision: 38, scale: 0 }).notNull(),
  feeBps: integer("fee_bps").notNull(),
  batcherFeeLovelace: numeric("batcher_fee_lovelace", { precision: 38, scale: 0 }).notNull(),
  utxoRef: text("utxo_ref").notNull(),
  slot: bigint("slot", { mode: "number" }).notNull(),
});

export const smartIntents = pgTable("smart_intents", {
  intentId: text("intent_id").primaryKey(),
  utxoRef: text("utxo_ref").notNull(),
  ownerCred: text("owner_cred").notNull(),
  recipient: text("recipient").notNull(),
  actionKind: text("action_kind").notNull(),
  inputAsset: text("input_asset").notNull(),
  inputAmount: numeric("input_amount", { precision: 38, scale: 0 }).notNull(),
  targetAsset: text("target_asset").notNull(),
  minOutputAmount: numeric("min_output_amount", { precision: 38, scale: 0 }).notNull(),
  triggerJson: jsonb("trigger_json").notNull(),
  maxSolverFeeLovelace: numeric("max_solver_fee_lovelace", { precision: 38, scale: 0 }).notNull(),
  protocolFeeBps: integer("protocol_fee_bps").notNull(),
  expiresAtMs: bigint("expires_at_ms", { mode: "number" }).notNull(),
  status: text("status").notNull(), // OPEN | EXECUTED | CANCELLED | EXPIRED
  slot: bigint("slot", { mode: "number" }).notNull(),
});

export const executionJobs = pgTable("execution_jobs", {
  jobId: text("job_id").primaryKey(),
  jobType: text("job_type").notNull(), // INTENT | ARB | LIQUIDATION
  targetRef: text("target_ref").notNull(),
  status: text("status").notNull(), // CLAIMED | SIMULATED | SUBMITTED | CONFIRMED | FAILED
  txHash: text("tx_hash"),
  expectedProfitLovelace: numeric("expected_profit_lovelace", { precision: 38, scale: 0 }).notNull(),
  errorCode: text("error_code"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const solverPnlLedger = pgTable("solver_pnl_ledger", {
  id: serial("id").primaryKey(),
  jobId: text("job_id").notNull(),
  txHash: text("tx_hash").notNull(),
  strategy: text("strategy").notNull(), // SMART_ACTION | ARB | LIQUIDATION
  grossRevenueLovelace: numeric("gross_revenue_lovelace", { precision: 38, scale: 0 }).notNull(),
  txAndBatcherFeesLovelace: numeric("tx_and_batcher_fees_lovelace", { precision: 38, scale: 0 }).notNull(),
  netPnlLovelace: numeric("net_pnl_lovelace", { precision: 38, scale: 0 }).notNull(),
  slot: bigint("slot", { mode: "number" }).notNull(),
  confirmedAt: timestamp("confirmed_at").defaultNow().notNull(),
});

export const walletAssociations = pgTable("wallet_associations", {
  bech32Address: text("bech32_address").primaryKey(),
  rawHexAddress: text("raw_hex_address").notNull(),
  paymentKeyHash: text("payment_key_hash"),
  walletName: text("wallet_name").notNull(),
  networkId: integer("network_id").notNull(),
  balanceLovelace: numeric("balance_lovelace", { precision: 38, scale: 0 })
    .default("0")
    .notNull(),
  verified: boolean("verified").default(false).notNull(),
  lastNonce: text("last_nonce"),
  signatureCbor: text("signature_cbor"),
  connectedAt: timestamp("connected_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Phase 2: Strategy #3 LP-Token Collateral Loans + Integrated Option B2 ESTUARY Farm

export const p2pLoans = pgTable("p2p_loans", {
  loanId: text("loan_id").primaryKey(),
  utxoRef: text("utxo_ref").notNull(),
  loanMode: text("loan_mode").notNull(), // FixedTermP2P | LpCollateral
  status: text("status").notNull(), // OPEN | ACTIVE | REPAID | CANCELLED | LIQUIDATED
  borrowerCred: text("borrower_cred").notNull(),
  lenderCred: text("lender_cred"),
  collateralAsset: text("collateral_asset").notNull(),
  collateralAmount: numeric("collateral_amount", { precision: 38, scale: 0 }).notNull(),
  principalAsset: text("principal_asset").notNull(),
  principalAmount: numeric("principal_amount", { precision: 38, scale: 0 }).notNull(),
  interestAmount: numeric("interest_amount", { precision: 38, scale: 0 }).notNull(),
  durationMs: bigint("duration_ms", { mode: "number" }).notNull(),
  deadlineMs: bigint("deadline_ms", { mode: "number" }),
  poolId: text("pool_id"),
  oracleNftUnit: text("oracle_nft_unit"),
  liqThresholdBps: integer("liq_threshold_bps").default(8000).notNull(),
  liqBonusBps: integer("liq_bonus_bps").default(500).notNull(),
  farmVaultId: text("farm_vault_id"),
  lastClaimedAtMs: bigint("last_claimed_at_ms", { mode: "number" }).default(0).notNull(),
  rawDatum: jsonb("raw_datum").notNull(),
  slot: bigint("slot", { mode: "number" }).notNull(),
});

export const farmVaults = pgTable("farm_vaults", {
  vaultId: text("vault_id").primaryKey(),
  vaultNft: text("vault_nft").notNull(),
  pairLabel: text("pair_label").notNull(),
  stakedAsset: text("staked_asset").notNull(),
  rewardAsset: text("reward_asset").notNull(),
  rewardBalance: numeric("reward_balance", { precision: 38, scale: 0 }).notNull(),
  rateNum: numeric("rate_num", { precision: 38, scale: 0 }).notNull(),
  rateDenom: numeric("rate_denom", { precision: 38, scale: 0 }).notNull(),
  vestingDurationMs: bigint("vesting_duration_ms", { mode: "number" }).default(0).notNull(),
  utxoRef: text("utxo_ref").notNull(),
  slot: bigint("slot", { mode: "number" }).notNull(),
});

export const stakingPositions = pgTable("staking_positions", {
  positionId: text("position_id").primaryKey(),
  vaultId: text("vault_id").notNull(),
  ownerCred: text("owner_cred").notNull(),
  stakedAsset: text("staked_asset").notNull(),
  stakedAmount: numeric("staked_amount", { precision: 38, scale: 0 }).notNull(),
  stakedAtMs: bigint("staked_at_ms", { mode: "number" }).notNull(),
  lastClaimedAtMs: bigint("last_claimed_at_ms", { mode: "number" }).notNull(),
  utxoRef: text("utxo_ref").notNull(),
  status: text("status").notNull(), // ACTIVE | UNSTAKED | EMERGENCY_UNSTAKED
  slot: bigint("slot", { mode: "number" }).notNull(),
});
