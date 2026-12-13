import {
  addWitnesses,
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  deserializeAddress,
  guard,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mint,
  type NetworkInput,
  output,
  outputReference,
  type Payer,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  type AssetClass,
  assetClassData,
  assetClassUnit,
  deriveThreadName,
  type EstuaryProvider,
  findSettingsUtxo,
  getBundledEstuaryValidators,
  LANGUAGE_VERSION,
  type SeedUtxo,
  type SettingsRef,
} from "./blueprint.js";
import { chainTime, type CredentialRef } from "./settings.js";

export type ActionKind = "CollateralSwap" | "StopLossRepay" | "Refinance" | "ComposedSwap";

export type TriggerCondition =
  | { kind: "Immediate" }
  | { kind: "PriceBelow"; oracleNft: AssetClass; triggerPriceNum: bigint; triggerPriceDenom: bigint }
  | { kind: "PriceAbove"; oracleNft: AssetClass; triggerPriceNum: bigint; triggerPriceDenom: bigint }
  | { kind: "TimeAfter"; executeAfterMs: number };

export type IntentDatumInput = {
  ownerCred: CredentialRef;
  recipientAddress: string;
  recipientDatumTag?: string | null; // hex
  actionKind: ActionKind;
  inputAsset: AssetClass;
  inputAmount: bigint;
  targetAsset: AssetClass;
  minOutputAmount: bigint;
  trigger: TriggerCondition;
  maxSolverFeeLovelace: bigint;
  protocolFeeBps: number;
  expiresAtMs: number;
  intentPolicy: string;
  threadName: string;
};

export type IntentScripts = {
  escrowScript: string;
  escrowHash: string;
  escrowAddress: string;
  intentNftScript: string;
  intentPolicy: string;
  threadName: string;
  threadUnit: string;
};

function encodeCredential(cred: CredentialRef) {
  return cred.kind === "key" ? mConStr0([cred.hash]) : mConStr1([cred.hash]);
}

function encodeAddress(bech32: string) {
  const { pubKeyHash, scriptHash, stakeCredentialHash, stakeScriptCredentialHash } =
    deserializeAddress(bech32);
  const payCred = pubKeyHash ? mConStr0([pubKeyHash]) : mConStr1([scriptHash]);
  const stakeCred = stakeCredentialHash
    ? mConStr0([mConStr0([mConStr0([stakeCredentialHash])])]) // Some(Inline(VerificationKey))
    : stakeScriptCredentialHash
      ? mConStr0([mConStr0([mConStr1([stakeScriptCredentialHash])])])
      : mConStr1([]); // None
  return mConStr0([payCred, stakeCred]);
}

function encodeActionKind(kind: ActionKind) {
  switch (kind) {
    case "CollateralSwap":
      return mConStr0([]);
    case "StopLossRepay":
      return mConStr1([]);
    case "Refinance":
      return mConStr2([]);
    case "ComposedSwap":
      return mConStr3([]);
  }
}

function encodeTrigger(t: TriggerCondition) {
  switch (t.kind) {
    case "Immediate":
      return mConStr0([]);
    case "PriceBelow":
      return mConStr1([assetClassData(t.oracleNft), t.triggerPriceNum, t.triggerPriceDenom]);
    case "PriceAbove":
      return mConStr2([assetClassData(t.oracleNft), t.triggerPriceNum, t.triggerPriceDenom]);
    case "TimeAfter":
      return mConStr3([t.executeAfterMs]);
  }
}

export function encodeIntentDatum(d: IntentDatumInput) {
  const tagOpt =
    d.recipientDatumTag !== undefined && d.recipientDatumTag !== null
      ? mConStr0([d.recipientDatumTag])
      : mConStr1([]);
  return mConStr0([
    encodeCredential(d.ownerCred),
    encodeAddress(d.recipientAddress),
    tagOpt,
    encodeActionKind(d.actionKind),
    assetClassData(d.inputAsset),
    d.inputAmount,
    assetClassData(d.targetAsset),
    d.minOutputAmount,
    encodeTrigger(d.trigger),
    d.maxSolverFeeLovelace,
    d.protocolFeeBps,
    d.expiresAtMs,
    d.intentPolicy,
    d.threadName,
  ]);
}

export function encodeOutputReceiptDatum(
  sourceRef: SeedUtxo,
  tagHex?: string | null,
) {
  const outRefData = mConStr0([sourceRef.txHash, sourceRef.outputIndex]);
  const tagOpt = tagHex ? mConStr0([tagHex]) : mConStr1([]);
  return mConStr0([outRefData, tagOpt]);
}

export function encodeOracleDatum(
  priceNum: bigint,
  priceDenom: bigint,
  validUntilMs: number,
) {
  return mConStr0([priceNum, priceDenom, validUntilMs]);
}

export type EstuaryIntentInput = {
  provider: EstuaryProvider;
  network: NetworkInput;
  wallet?: TxWallet;
  settings: SettingsRef;
};

/** Merge a CIP-30 witness set CBOR onto an unsigned transaction CBOR. */
export async function assembleSignedTx(
  unsignedTxCbor: string,
  witnessSetCbor: string,
): Promise<string> {
  return addWitnesses(unsignedTxCbor, witnessSetCbor);
}

export class EstuaryIntentContract {
  private readonly provider: EstuaryProvider;
  private readonly wallet?: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly escrowCode: string;
  private readonly intentNftCode: string;

  constructor(input: EstuaryIntentInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const v = getBundledEstuaryValidators();
    this.escrowCode = v.intentEscrow;
    this.intentNftCode = v.intentNft;
  }

  getSharedEscrow(): { script: string; hash: string; address: string } {
    const script = applyParamsToScript(this.escrowCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
    const hash = resolveScriptHash(script, LANGUAGE_VERSION);
    const address = this.builder.scriptAddress({ code: script, version: LANGUAGE_VERSION });
    return { script, hash, address };
  }

  getIntentScripts(seedUtxo: SeedUtxo): IntentScripts {
    const shared = this.getSharedEscrow();
    const intentNftScript = applyParamsToScript(
      this.intentNftCode,
      [
        outputReference(seedUtxo.txHash, seedUtxo.outputIndex),
        builtinByteString(this.settings.policyId),
        builtinByteString(this.settings.tokenName),
        builtinByteString(shared.hash),
      ],
      "JSON",
    );
    const intentPolicy = resolveScriptHash(intentNftScript, LANGUAGE_VERSION);
    const threadName = deriveThreadName(seedUtxo);

    return {
      escrowScript: shared.script,
      escrowHash: shared.hash,
      escrowAddress: shared.address,
      intentNftScript,
      intentPolicy,
      threadName,
      threadUnit: `${intentPolicy}${threadName}`,
    };
  }

  private requireWallet(): TxWallet {
    if (!this.wallet) {
      throw new Error("EstuaryIntentContract requires a wallet or explicit payer");
    }
    return this.wallet;
  }

  async createIntentForPayer(params: {
    payer: Payer;
    actionKind: ActionKind;
    inputAsset: AssetClass;
    inputAmount: bigint;
    targetAsset: AssetClass;
    minOutputAmount: bigint;
    trigger: TriggerCondition;
    maxSolverFeeLovelace?: bigint;
    protocolFeeBps?: number;
    ttlMs?: number;
    recipientAddress?: string;
    now?: number;
  }): Promise<{ built: BuiltTx; scripts: IntentScripts; datum: IntentDatumInput; seedUtxo: SeedUtxo }> {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found");

    const { utxos, changeAddress } = await this.builder.readPayer(params.payer);
    const seed = utxos[0];
    if (!seed) throw new Error("No UTxOs found in wallet");
    const { pubKeyHash } = deserializeAddress(changeAddress);
    if (!pubKeyHash) throw new Error("Wallet changeAddress has no payment key hash");

    const nowMs = params.now ?? (await chainTime(this.provider));
    const validUntilMs = nowMs + 120_000;
    const expiresAtMs = nowMs + (params.ttlMs ?? 3_600_000);
    const maxSolverFeeLovelace = params.maxSolverFeeLovelace ?? 2_000_000n;
    const protocolFeeBps = params.protocolFeeBps ?? 20;

    const scripts = this.getIntentScripts(seed);
    const datum: IntentDatumInput = {
      ownerCred: { kind: "key", hash: pubKeyHash },
      recipientAddress: params.recipientAddress ?? changeAddress,
      recipientDatumTag: null,
      actionKind: params.actionKind,
      inputAsset: params.inputAsset,
      inputAmount: params.inputAmount,
      targetAsset: params.targetAsset,
      minOutputAmount: params.minOutputAmount,
      trigger: params.trigger,
      maxSolverFeeLovelace,
      protocolFeeBps,
      expiresAtMs,
      intentPolicy: scripts.intentPolicy,
      threadName: scripts.threadName,
    };

    const inUnit = assetClassUnit(params.inputAsset);
    const minEscrowAda = 2_000_000n + maxSolverFeeLovelace;
    const lockedValue: Record<string, bigint> = {
      lovelace: inUnit === "lovelace" ? params.inputAmount + minEscrowAda : minEscrowAda,
      [scripts.threadUnit]: 1n,
    };
    if (inUnit !== "lovelace") lockedValue[inUnit] = params.inputAmount;

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        mint.plutus({
          script: { code: scripts.intentNftScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([0]) }, // MintIntent { out_ix: 0 }
          assets: { [scripts.threadName]: 1n },
        }),
        output({
          address: scripts.escrowAddress,
          value: lockedValue,
          datum: { type: "inline", data: encodeIntentDatum(datum) },
          label: "intent",
        }),
        validity({ from: nowMs, until: validUntilMs }),
      ],
      { payer: params.payer },
    );

    return { built, scripts, datum, seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex } };
  }

  async createIntent(params: {
    actionKind: ActionKind;
    inputAsset: AssetClass;
    inputAmount: bigint;
    targetAsset: AssetClass;
    minOutputAmount: bigint;
    trigger: TriggerCondition;
    maxSolverFeeLovelace?: bigint;
    protocolFeeBps?: number;
    ttlMs?: number;
    recipientAddress?: string;
    now?: number;
  }): Promise<{ built: BuiltTx; scripts: IntentScripts; datum: IntentDatumInput; seedUtxo: SeedUtxo }> {
    return this.createIntentForPayer({ ...params, payer: this.requireWallet() });
  }

  /** Pause-exempt owner cancellation for any non-custodial payer (`S-I3`, `A-I5`). */
  async cancelIntentForPayer(params: {
    payer: Payer;
    intentUtxo: UTxO;
    seedUtxo: SeedUtxo;
  }): Promise<BuiltTx> {
    const scripts = this.getIntentScripts(params.seedUtxo);
    const { changeAddress } = await this.builder.readPayer(params.payer);
    const { pubKeyHash } = deserializeAddress(changeAddress);

    return this.builder.build(
      [
        spend.plutus({
          utxo: params.intentUtxo,
          script: { code: scripts.escrowScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) }, // Cancel
          label: "intent",
        }),
        mint.plutus({
          script: { code: scripts.intentNftScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) }, // BurnIntent
          assets: { [scripts.threadName]: -1n },
        }),
        ...(pubKeyHash ? [guard.pubKey({ keyHash: pubKeyHash })] : []),
      ],
      { payer: params.payer },
    );
  }

  /** Pause-exempt owner cancellation (`S-I3`, `A-I5`). */
  async cancelIntent(params: {
    intentUtxo: UTxO;
    seedUtxo: SeedUtxo;
  }): Promise<BuiltTx> {
    return this.cancelIntentForPayer({ ...params, payer: this.requireWallet() });
  }

  /**
   * Solver execution (`A-C2`, `A-R1`, `A-R3`):
   * Spends the `IntentEscrow` UTxO, burns its Intent Thread NFT, delivers at least
   * `minOutputAmount` of `targetAsset` to `recipient` tagged with `OutputReceiptDatum`,
   * and delivers `expectedFee` to `treasuryAddress` when `expectedFee > 0`.
   */
  async executeIntent(params: {
    intentUtxo: UTxO;
    seedUtxo: SeedUtxo;
    datum: IntentDatumInput;
    treasuryAddress: string;
    deliveredAmount?: bigint;
    oracleUtxo?: UTxO;
    now?: number;
  }): Promise<BuiltTx> {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found");

    const scripts = this.getIntentScripts(params.seedUtxo);
    const nowMs = params.now ?? (await chainTime(this.provider));
    const validUntilMs = Math.min(nowMs + 120_000, params.datum.expiresAtMs);

    const sourceRef: SeedUtxo = {
      txHash: params.intentUtxo.input.txHash,
      outputIndex: params.intentUtxo.input.outputIndex,
    };

    const delivered = params.deliveredAmount ?? params.datum.minOutputAmount;
    const expectedFee =
      (params.datum.minOutputAmount * BigInt(params.datum.protocolFeeBps)) / 10_000n;
    const targetUnit = assetClassUnit(params.datum.targetAsset);

    const recVal: Record<string, bigint> =
      targetUnit === "lovelace"
        ? { lovelace: delivered }
        : { lovelace: 2_000_000n, [targetUnit]: delivered };

    const parts = [
      spend.plutus({
        utxo: params.intentUtxo,
        script: { code: scripts.escrowScript, version: LANGUAGE_VERSION },
        redeemer: {
          data: mConStr0([
            0, // recipient_out_ix
            expectedFee > 0n ? mConStr0([1]) : mConStr1([]), // treasury_out_ix
            params.oracleUtxo ? mConStr0([1]) : mConStr1([]), // oracle_ref_ix (0 = settings, 1 = oracle)
          ]),
        },
        label: "intent",
      }),
      mint.plutus({
        script: { code: scripts.intentNftScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr1([]) }, // BurnIntent
        assets: { [scripts.threadName]: -1n },
      }),
      referenceInput({ utxo: settingsUtxo, label: "settings" }),
      output({
        address: params.datum.recipientAddress,
        value: recVal,
        datum: {
          type: "inline",
          data: encodeOutputReceiptDatum(sourceRef, params.datum.recipientDatumTag),
        },
        label: "recipient",
      }),
      ...(params.oracleUtxo
        ? [referenceInput({ utxo: params.oracleUtxo, label: "oracle" })]
        : []),
      ...(expectedFee > 0n
        ? [
            output({
              address: params.treasuryAddress,
              value:
                targetUnit === "lovelace"
                  ? { lovelace: expectedFee < 1_500_000n ? 1_500_000n : expectedFee }
                  : { lovelace: 2_000_000n, [targetUnit]: expectedFee },
              datum: {
                type: "inline",
                data: encodeOutputReceiptDatum(sourceRef, null),
              },
              label: "treasury",
            }),
          ]
        : []),
      validity({ from: nowMs, until: validUntilMs }),
    ];

    return this.builder.build(parts, { payer: this.requireWallet() });
  }
}
