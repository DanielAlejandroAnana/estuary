import { Inject, Injectable } from "@nestjs/common";
import { and, eq, gt } from "drizzle-orm";

import { DrizzleService } from "../core/drizzle.service.js";
import {
  dexPoolSnapshots,
  indexerCheckpoints,
  p2pLoans,
  pendingTxs,
  protocolSettingsState,
  smartIntents,
  solverPnlLedger,
  stakingPositions,
  utxoEvents,
} from "../core/schema.js";

export type ChainBlockEvent = {
  txHash: string;
  eventType:
    | "SETTINGS_UPDATED"
    | "POOL_UPDATED"
    | "INTENT_OPENED"
    | "INTENT_EXECUTED"
    | "INTENT_CANCELLED"
    | "TX_CONFIRMED";
  payload: Record<string, unknown>;
};

/**
 * Implements `spec/architecture.md` §6 (`ARCH-I2`) & `spec/execution-engine.md` (`E-R3`):
 * Atomic block ingestion and deterministic chain rollback back to `rollbackSlot`.
 */
@Injectable()
export class RollbackProjectorService {
  constructor(@Inject(DrizzleService) private readonly drizzle: DrizzleService) {}

  async ingestBlock(params: {
    network: string;
    slot: number;
    blockHash: string;
    blockHeight: number;
    events: ChainBlockEvent[];
  }): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      for (const ev of params.events) {
        await tx.insert(utxoEvents).values({
          slot: params.slot,
          blockHash: params.blockHash,
          txHash: ev.txHash,
          eventType: ev.eventType,
          payload: ev.payload,
        });

        if (ev.eventType === "TX_CONFIRMED") {
          await tx
            .update(pendingTxs)
            .set({ status: "CONFIRMED", confirmedSlot: params.slot })
            .where(eq(pendingTxs.txHash, ev.txHash));
        }

        if (ev.eventType === "SETTINGS_UPDATED") {
          const p = ev.payload;
          await tx
            .insert(protocolSettingsState)
            .values({
              id: "current",
              utxoRef: String(p.utxoRef ?? `${ev.txHash}#0`),
              pauseProtocol: Boolean(p.pauseProtocol),
              defaultSwapFeeBps: Number(p.defaultSwapFeeBps ?? 30),
              protocolFeeShareBps: Number(p.protocolFeeShareBps ?? 0),
              composerFeeBps: Number(p.composerFeeBps ?? 20),
              loanOriginationFeeBps: Number(p.loanOriginationFeeBps ?? 50),
              treasuryCred: String(p.treasuryCred ?? ""),
              slot: params.slot,
            })
            .onConflictDoUpdate({
              target: protocolSettingsState.id,
              set: {
                utxoRef: String(p.utxoRef ?? `${ev.txHash}#0`),
                pauseProtocol: Boolean(p.pauseProtocol),
                defaultSwapFeeBps: Number(p.defaultSwapFeeBps ?? 30),
                protocolFeeShareBps: Number(p.protocolFeeShareBps ?? 0),
                composerFeeBps: Number(p.composerFeeBps ?? 20),
                loanOriginationFeeBps: Number(p.loanOriginationFeeBps ?? 50),
                treasuryCred: String(p.treasuryCred ?? ""),
                slot: params.slot,
              },
            });
        }
      }

      await tx
        .insert(indexerCheckpoints)
        .values({
          network: params.network,
          slot: params.slot,
          blockHash: params.blockHash,
          blockHeight: params.blockHeight,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: indexerCheckpoints.network,
          set: {
            slot: params.slot,
            blockHash: params.blockHash,
            blockHeight: params.blockHeight,
            updatedAt: new Date(),
          },
        });
    });
  }

  /**
   * Deterministic rollback (`ARCH-I2`, `E-R3`):
   * 1. Deletes `utxo_events`, `dex_pool_snapshots`, `smart_intents`, and `solver_pnl_ledger` rows above `rollbackSlot`.
   * 2. Reverts `pending_txs` confirmed above `rollbackSlot` back to `'SUBMITTED'`.
   * 3. Moves `indexer_checkpoints` back to `rollbackSlot`.
   */
  async rollbackToSlot(network: string, rollbackSlot: number, rollbackHash: string): Promise<void> {
    await this.drizzle.db.transaction(async (tx) => {
      await tx.delete(utxoEvents).where(gt(utxoEvents.slot, rollbackSlot));
      await tx.delete(dexPoolSnapshots).where(gt(dexPoolSnapshots.slot, rollbackSlot));
      await tx.delete(smartIntents).where(gt(smartIntents.slot, rollbackSlot));
      await tx.delete(solverPnlLedger).where(gt(solverPnlLedger.slot, rollbackSlot));
      await tx.delete(p2pLoans).where(gt(p2pLoans.slot, rollbackSlot));
      await tx.delete(stakingPositions).where(gt(stakingPositions.slot, rollbackSlot));

      await tx
        .update(pendingTxs)
        .set({ status: "SUBMITTED", confirmedSlot: null })
        .where(
          and(
            eq(pendingTxs.status, "CONFIRMED"),
            gt(pendingTxs.confirmedSlot, rollbackSlot),
          ),
        );

      await tx
        .update(indexerCheckpoints)
        .set({
          slot: rollbackSlot,
          blockHash: rollbackHash,
          updatedAt: new Date(),
        })
        .where(eq(indexerCheckpoints.network, network));
    });
  }
}
