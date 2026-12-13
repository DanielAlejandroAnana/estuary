import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Inject, Injectable } from "@nestjs/common";
import { type ActionKindDto, type TriggerConditionDto } from "@estuary/shared";
import {
  ADA_ASSET,
  type AssetClass,
  assembleSignedTx,
  EstuaryIntentContract,
  type EstuaryParams,
  fetchSettingsOnChain,
  hasBundledBlueprint,
  type SeedUtxo,
  type SettingsDeployment,
  settingsRefFor,
  type TriggerCondition,
} from "estuary-off-chain";
import {
  createProvider,
  loadDeployment,
  type Network,
  type ProviderConfig,
  resolveNetwork,
} from "estuary-off-chain/node";

import { ChainProviderService } from "./chain-provider.service.js";

const DEFI_APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SETTINGS_JSON_PATH = resolve(DEFI_APP_ROOT, "off-chain", "settings.json");

function isShelleyBech32(addr: string): boolean {
  return /^(addr_test1|addr1)[0-9a-z]{40,}$/.test(addr.trim());
}

function parseAssetUnit(unit: string): AssetClass | null {
  const clean = unit.trim();
  if (clean === "lovelace") return ADA_ASSET;
  if (/^[0-9a-fA-F]{56,}$/.test(clean)) {
    return { policyId: clean.slice(0, 56).toLowerCase(), assetName: clean.slice(56).toLowerCase() };
  }
  return null;
}

function mapTrigger(t: TriggerConditionDto): TriggerCondition | null {
  switch (t.kind) {
    case "Immediate":
      return { kind: "Immediate" };
    case "TimeAfter":
      return { kind: "TimeAfter", executeAfterMs: t.executeAfterMs };
    case "PriceBelow": {
      const oracle = parseAssetUnit(t.oracleNftUnit);
      if (!oracle) return null;
      return {
        kind: "PriceBelow",
        oracleNft: oracle,
        triggerPriceNum: BigInt(t.triggerPriceNum),
        triggerPriceDenom: BigInt(t.triggerPriceDenom),
      };
    }
    case "PriceAbove": {
      const oracle = parseAssetUnit(t.oracleNftUnit);
      if (!oracle) return null;
      return {
        kind: "PriceAbove",
        oracleNft: oracle,
        triggerPriceNum: BigInt(t.triggerPriceNum),
        triggerPriceDenom: BigInt(t.triggerPriceDenom),
      };
    }
  }
}

export type BuildCardanoIntentResult =
  | {
      mode: "cardano";
      txHash: string;
      unsignedCbor: string;
      feeLovelace: string;
      expiresAtSlot: number;
      seedUtxo: SeedUtxo;
    }
  | {
      mode: "demo";
      modeReason: string;
    };

export type BuildCardanoCancelResult =
  | {
      mode: "cardano";
      txHash: string;
      unsignedCbor: string;
      feeLovelace: string;
    }
  | {
      mode: "demo";
      modeReason: string;
    };

@Injectable()
export class CardanoTxService {
  constructor(
    @Inject(ChainProviderService) private readonly chainProvider: ChainProviderService,
  ) {}

  private getOffChainContext() {
    if (process.env.ESTUARY_OFFLINE_TEST === "1") {
      return { ok: false as const, reason: "Offline test mode active" };
    }
    if (!hasBundledBlueprint()) {
      return { ok: false as const, reason: "Blueprint not bundled (`just build-on-chain`)" };
    }
    let deployment = loadDeployment(SETTINGS_JSON_PATH);
    if (!deployment && process.env.ESTUARY_SETTINGS_JSON?.trim()) {
      try {
        deployment = JSON.parse(process.env.ESTUARY_SETTINGS_JSON) as SettingsDeployment;
      } catch {
        return { ok: false as const, reason: "Invalid ESTUARY_SETTINGS_JSON environment variable" };
      }
    }
    if (!deployment) {
      return { ok: false as const, reason: "EstuarySettings not deployed (`off-chain/settings.json` missing)" };
    }
    const cfg = this.chainProvider.getProviderConfig();
    if (cfg.mode === "demo" || !cfg.baseUrl) {
      return { ok: false as const, reason: "Chain provider is in demo mode" };
    }

    const networkName = (
      cfg.cardanoNetwork === "mainnet" || cfg.cardanoNetwork === "preprod" || cfg.cardanoNetwork === "preview"
        ? cfg.cardanoNetwork
        : "preprod"
    ) as Network;

    const providerConfig: ProviderConfig =
      cfg.mode === "yaci-devnet"
        ? { kind: "yaci", url: cfg.baseUrl.endsWith("/") ? cfg.baseUrl : `${cfg.baseUrl}/` }
        : { kind: "blockfrost", url: cfg.baseUrl };

    return {
      ok: true as const,
      deployment,
      networkName,
      networkId: cfg.expectedNetworkId,
      providerConfig,
    };
  }

  async syncLiveSettings(): Promise<{ utxoRef: string; params: EstuaryParams } | null> {
    const ctx = this.getOffChainContext();
    if (!ctx.ok) return null;
    try {
      const provider = createProvider(ctx.providerConfig);
      const live = await fetchSettingsOnChain(provider, ctx.deployment, ctx.networkId);
      if (!live) return null;
      return {
        utxoRef: `${live.utxo.input.txHash}#${live.utxo.input.outputIndex}`,
        params: live.state.params,
      };
    } catch {
      return null;
    }
  }

  async buildCreateIntentTx(params: {
    walletAddress: string;
    utxos?: string[];
    actionKind: ActionKindDto;
    inputAsset: string;
    inputAmount: string;
    targetAsset: string;
    minOutputAmount: string;
    trigger: TriggerConditionDto;
    maxSolverFeeLovelace: string;
    ttlMs: number;
  }): Promise<BuildCardanoIntentResult> {
    const ctx = this.getOffChainContext();
    if (!ctx.ok) {
      return { mode: "demo", modeReason: ctx.reason };
    }
    if (!isShelleyBech32(params.walletAddress)) {
      return {
        mode: "demo",
        modeReason: "Mock wallet address selected — connect Lace for real Preprod Plutus v3 transactions",
      };
    }
    const inputAsset = parseAssetUnit(params.inputAsset);
    const targetAsset = parseAssetUnit(params.targetAsset);
    if (!inputAsset || !targetAsset) {
      return {
        mode: "demo",
        modeReason: `Asset "${params.targetAsset}" is a demo placeholder; select tADA (lovelace) or a 56+ hex Preprod unit for live signing`,
      };
    }
    const trigger = mapTrigger(params.trigger);
    if (!trigger) {
      return {
        mode: "demo",
        modeReason: "Demo oracle placeholder selected — use Immediate/TimeAfter or a real CIP-31 oracle unit for live signing",
      };
    }

    const provider = createProvider(ctx.providerConfig);
    const network = await resolveNetwork(
      { network: ctx.networkName, provider: ctx.providerConfig },
      provider,
    );
    const settingsRef = settingsRefFor(ctx.deployment, ctx.networkId);
    const contract = new EstuaryIntentContract({ provider, network, settings: settingsRef });

    const payer =
      params.utxos && params.utxos.length > 0
        ? { changeAddress: params.walletAddress, utxos: params.utxos }
        : params.walletAddress;

    const builtRes = await contract.createIntentForPayer({
      payer,
      actionKind: params.actionKind,
      inputAsset,
      inputAmount: BigInt(params.inputAmount),
      targetAsset,
      minOutputAmount: BigInt(params.minOutputAmount),
      trigger,
      maxSolverFeeLovelace: BigInt(params.maxSolverFeeLovelace),
      ttlMs: params.ttlMs,
      recipientAddress: params.walletAddress,
    });

    const latest = await provider.get("blocks/latest");
    const expiresAtSlot = Number(latest?.slot ?? 0) + 180;

    return {
      mode: "cardano",
      txHash: builtRes.built.txHash,
      unsignedCbor: builtRes.built.tx,
      feeLovelace: String(builtRes.built.fee ?? 350_000n),
      expiresAtSlot,
      seedUtxo: builtRes.seedUtxo,
    };
  }

  async buildCancelIntentTx(params: {
    walletAddress: string;
    utxos?: string[];
    intentCreateTxHash: string;
    seedUtxo: SeedUtxo;
  }): Promise<BuildCardanoCancelResult> {
    const ctx = this.getOffChainContext();
    if (!ctx.ok) {
      return { mode: "demo", modeReason: ctx.reason };
    }
    if (!isShelleyBech32(params.walletAddress)) {
      return { mode: "demo", modeReason: "Mock wallet cannot build on-chain Cancel tx" };
    }

    const provider = createProvider(ctx.providerConfig);
    const network = await resolveNetwork(
      { network: ctx.networkName, provider: ctx.providerConfig },
      provider,
    );
    const settingsRef = settingsRefFor(ctx.deployment, ctx.networkId);
    const contract = new EstuaryIntentContract({ provider, network, settings: settingsRef });

    const txUtxos = await provider.fetchUTxOs(params.intentCreateTxHash);
    const intentUtxo = txUtxos.find((u) => u.output.plutusData !== undefined);
    if (!intentUtxo) {
      throw new Error(`Intent UTxO for tx ${params.intentCreateTxHash} not found or already spent on-chain`);
    }

    const payer =
      params.utxos && params.utxos.length > 0
        ? { changeAddress: params.walletAddress, utxos: params.utxos }
        : params.walletAddress;

    const built = await contract.cancelIntentForPayer({
      payer,
      intentUtxo,
      seedUtxo: params.seedUtxo,
    });

    return {
      mode: "cardano",
      txHash: built.txHash,
      unsignedCbor: built.tx,
      feeLovelace: String(built.fee ?? 350_000n),
    };
  }

  async assembleTx(unsignedCbor: string, witnessSetCbor: string): Promise<string> {
    return assembleSignedTx(unsignedCbor, witnessSetCbor);
  }
}
