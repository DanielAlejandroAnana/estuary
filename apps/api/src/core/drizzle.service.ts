import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import pg from "pg";

import * as schema from "./schema.js";

const DEFI_APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

function readLocalDatabaseUrl(): string {
  const localEnvPath = resolve(DEFI_APP_ROOT, ".env.local");
  if (!existsSync(localEnvPath)) return "";
  for (const rawLine of readFileSync(localEnvPath, "utf-8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key !== "DATABASE_URL") continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val.trim();
  }
  return "";
}

export type EstuaryDb =
  | NodePgDatabase<typeof schema>
  | PgliteDatabase<typeof schema>;

const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS indexer_checkpoints (
  network TEXT PRIMARY KEY,
  slot BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  block_height INTEGER NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS utxo_events (
  id SERIAL PRIMARY KEY,
  slot BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id SERIAL PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  route TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  response_status INTEGER,
  response_body JSONB,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idemp_key_route_wallet_idx
  ON idempotency_keys (idempotency_key, route, wallet_address);

CREATE TABLE IF NOT EXISTS pending_txs (
  tx_hash TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  action TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at_slot BIGINT NOT NULL,
  confirmed_slot BIGINT,
  metadata JSONB NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS protocol_settings_state (
  id TEXT PRIMARY KEY,
  utxo_ref TEXT NOT NULL,
  pause_protocol BOOLEAN NOT NULL,
  default_swap_fee_bps INTEGER NOT NULL,
  protocol_fee_share_bps INTEGER NOT NULL,
  composer_fee_bps INTEGER NOT NULL,
  loan_origination_fee_bps INTEGER NOT NULL,
  treasury_cred TEXT NOT NULL,
  next_settings JSONB,
  next_apply_ms BIGINT,
  slot BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS dex_pool_snapshots (
  id TEXT PRIMARY KEY,
  dex_name TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  asset_a TEXT NOT NULL,
  asset_b TEXT NOT NULL,
  reserve_a NUMERIC(38,0) NOT NULL,
  reserve_b NUMERIC(38,0) NOT NULL,
  fee_bps INTEGER NOT NULL,
  batcher_fee_lovelace NUMERIC(38,0) NOT NULL,
  utxo_ref TEXT NOT NULL,
  slot BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS smart_intents (
  intent_id TEXT PRIMARY KEY,
  utxo_ref TEXT NOT NULL,
  owner_cred TEXT NOT NULL,
  recipient TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  input_asset TEXT NOT NULL,
  input_amount NUMERIC(38,0) NOT NULL,
  target_asset TEXT NOT NULL,
  min_output_amount NUMERIC(38,0) NOT NULL,
  trigger_json JSONB NOT NULL,
  max_solver_fee_lovelace NUMERIC(38,0) NOT NULL,
  protocol_fee_bps INTEGER NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  status TEXT NOT NULL,
  slot BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_jobs (
  job_id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  tx_hash TEXT,
  expected_profit_lovelace NUMERIC(38,0) NOT NULL,
  error_code TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS solver_pnl_ledger (
  id SERIAL PRIMARY KEY,
  job_id TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  strategy TEXT NOT NULL,
  gross_revenue_lovelace NUMERIC(38,0) NOT NULL,
  tx_and_batcher_fees_lovelace NUMERIC(38,0) NOT NULL,
  net_pnl_lovelace NUMERIC(38,0) NOT NULL,
  slot BIGINT NOT NULL,
  confirmed_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wallet_associations (
  bech32_address TEXT PRIMARY KEY,
  raw_hex_address TEXT NOT NULL,
  payment_key_hash TEXT,
  wallet_name TEXT NOT NULL,
  network_id INTEGER NOT NULL,
  balance_lovelace NUMERIC(38,0) NOT NULL DEFAULT '0',
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  last_nonce TEXT,
  signature_cbor TEXT,
  connected_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS p2p_loans (
  loan_id TEXT PRIMARY KEY,
  utxo_ref TEXT NOT NULL,
  loan_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  borrower_cred TEXT NOT NULL,
  lender_cred TEXT,
  collateral_asset TEXT NOT NULL,
  collateral_amount NUMERIC(38,0) NOT NULL,
  principal_asset TEXT NOT NULL,
  principal_amount NUMERIC(38,0) NOT NULL,
  interest_amount NUMERIC(38,0) NOT NULL,
  duration_ms BIGINT NOT NULL,
  deadline_ms BIGINT,
  pool_id TEXT,
  oracle_nft_unit TEXT,
  liq_threshold_bps INTEGER NOT NULL DEFAULT 8000,
  liq_bonus_bps INTEGER NOT NULL DEFAULT 500,
  farm_vault_id TEXT,
  last_claimed_at_ms BIGINT NOT NULL DEFAULT 0,
  raw_datum JSONB NOT NULL,
  slot BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS farm_vaults (
  vault_id TEXT PRIMARY KEY,
  vault_nft TEXT NOT NULL,
  pair_label TEXT NOT NULL,
  staked_asset TEXT NOT NULL,
  reward_asset TEXT NOT NULL,
  reward_balance NUMERIC(38,0) NOT NULL,
  rate_num NUMERIC(38,0) NOT NULL,
  rate_denom NUMERIC(38,0) NOT NULL,
  vesting_duration_ms BIGINT NOT NULL DEFAULT 0,
  utxo_ref TEXT NOT NULL,
  slot BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS staking_positions (
  position_id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  owner_cred TEXT NOT NULL,
  staked_asset TEXT NOT NULL,
  staked_amount NUMERIC(38,0) NOT NULL,
  staked_at_ms BIGINT NOT NULL,
  last_claimed_at_ms BIGINT NOT NULL,
  utxo_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  slot BIGINT NOT NULL
);
`;

@Injectable()
export class DrizzleService implements OnModuleInit, OnModuleDestroy {
  private pgPool: pg.Pool | null = null;
  private pglite: PGlite | null = null;
  private _db!: EstuaryDb;

  get db(): EstuaryDb {
    return this._db;
  }

  async init(databaseUrl?: string): Promise<void> {
    if (this._db) return;
    const isTestEnv =
      process.env.VITEST === "true" ||
      process.env.NODE_ENV === "test" ||
      process.env.ESTUARY_OFFLINE_TEST === "1";
    const url = (
      databaseUrl !== undefined
        ? databaseUrl
        : process.env.DATABASE_URL || (isTestEnv ? "" : readLocalDatabaseUrl())
    ).trim();
    if (url) {
      this.pgPool = new pg.Pool({ connectionString: url });
      await this.pgPool.query(BOOTSTRAP_SQL);
      this._db = drizzlePg(this.pgPool, { schema });
      console.log("[DrizzleService] Connected to PostgreSQL");
    } else {
      this.pglite = new PGlite();
      await this.pglite.exec(BOOTSTRAP_SQL);
      this._db = drizzlePglite(this.pglite, { schema });
      console.log("[DrizzleService] Using embedded PGlite");
    }
  }

  async onModuleInit(): Promise<void> {
    await this.init();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pgPool) await this.pgPool.end();
    if (this.pglite) await this.pglite.close();
  }
}
