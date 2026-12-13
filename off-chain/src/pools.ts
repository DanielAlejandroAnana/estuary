import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  conStr0,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  mint,
  type NetworkInput,
  output,
  outputReference,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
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

export const MINIMUM_LIQUIDITY = 1_000n;
export const LP_TOKEN_NAME_HEX = stringToHex("ESTUARY_LP");
export const BPS_DENOM = 10_000n;

export type PoolDatumData = {
  poolNft: AssetClass;
  lpPolicy: string;
  assetA: AssetClass;
  assetB: AssetClass;
  reservedAda: bigint;
  totalLpShares: bigint;
  feeBps: bigint;
};

export type PoolScripts = {
  poolSpendScript: string;
  poolSpendHash: string;
  poolAddress: string;
  poolNftScript: string;
  poolNftPolicy: string;
  poolNftName: string;
  lpMintScript: string;
  lpPolicy: string;
  lpUnit: string;
};

export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of negative integer");
  if (n < 2n) return n;
  let x0 = n;
  let x1 = (x0 + 1n) >> 1n;
  while (x1 < x0) {
    x0 = x1;
    x1 = (x0 + n / x0) >> 1n;
  }
  return x0;
}

export function quoteSwapOutput(
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
  feeBps: bigint,
): bigint {
  const effectiveIn = amountIn * (BPS_DENOM - feeBps);
  return (effectiveIn * reserveOut) / (reserveIn * BPS_DENOM + effectiveIn);
}

export function encodePoolDatum(d: PoolDatumData) {
  return mConStr0([
    assetClassData(d.poolNft),
    d.lpPolicy,
    assetClassData(d.assetA),
    assetClassData(d.assetB),
    d.reservedAda,
    d.totalLpShares,
    d.feeBps,
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function decodeAssetClass(v: PlutusJson): AssetClass {
  return {
    policyId: v.fields?.[0]?.bytes ?? "",
    assetName: v.fields?.[1]?.bytes ?? "",
  };
}

export function decodePoolDatum(cbor: string): PoolDatumData {
  const j = deserializeDatum<PlutusJson>(cbor);
  const f = j.fields ?? [];
  return {
    poolNft: decodeAssetClass(f[0]!),
    lpPolicy: f[1]!.bytes!,
    assetA: decodeAssetClass(f[2]!),
    assetB: decodeAssetClass(f[3]!),
    reservedAda: BigInt(f[4]!.int!),
    totalLpShares: BigInt(f[5]!.int!),
    feeBps: BigInt(f[6]!.int!),
  };
}

function utxoReserveOf(utxo: UTxO, asset: AssetClass, reservedAda: bigint): bigint {
  const unit = assetClassUnit(asset);
  const entry = utxo.output.amount.find((a) => a.unit === unit);
  const raw = entry ? BigInt(entry.quantity) : 0n;
  return unit === "lovelace" ? raw - reservedAda : raw;
}

export type EstuaryPoolInput = {
  provider: EstuaryProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
};

export class EstuaryPoolContract {
  private readonly provider: EstuaryProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly poolSpendCode: string;
  private readonly poolNftCode: string;
  private readonly lpMintCode: string;

  constructor(input: EstuaryPoolInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const v = getBundledEstuaryValidators();
    this.poolSpendCode = v.poolSpend;
    this.poolNftCode = v.poolNft;
    this.lpMintCode = v.lpMint;
  }

  getSharedPoolSpend(): { script: string; hash: string; address: string } {
    const script = applyParamsToScript(this.poolSpendCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
    const hash = resolveScriptHash(script, LANGUAGE_VERSION);
    const address = this.builder.scriptAddress({ code: script, version: LANGUAGE_VERSION });
    return { script, hash, address };
  }

  getPoolScripts(seedUtxo: SeedUtxo): PoolScripts {
    const shared = this.getSharedPoolSpend();
    const poolNftScript = applyParamsToScript(
      this.poolNftCode,
      [
        outputReference(seedUtxo.txHash, seedUtxo.outputIndex),
        builtinByteString(this.settings.policyId),
        builtinByteString(this.settings.tokenName),
        builtinByteString(shared.hash),
      ],
      "JSON",
    );
    const poolNftPolicy = resolveScriptHash(poolNftScript, LANGUAGE_VERSION);
    const poolNftName = deriveThreadName(seedUtxo);

    const lpMintScript = applyParamsToScript(
      this.lpMintCode,
      [
        conStr0([builtinByteString(poolNftPolicy), builtinByteString(poolNftName)]),
        builtinByteString(shared.hash),
      ],
      "JSON",
    );
    const lpPolicy = resolveScriptHash(lpMintScript, LANGUAGE_VERSION);

    return {
      poolSpendScript: shared.script,
      poolSpendHash: shared.hash,
      poolAddress: shared.address,
      poolNftScript,
      poolNftPolicy,
      poolNftName,
      lpMintScript,
      lpPolicy,
      lpUnit: `${lpPolicy}${LP_TOKEN_NAME_HEX}`,
    };
  }

  getLpMintScript(poolNft: AssetClass): { script: string; policyId: string } {
    const shared = this.getSharedPoolSpend();
    const script = applyParamsToScript(
      this.lpMintCode,
      [
        conStr0([
          builtinByteString(poolNft.policyId),
          builtinByteString(poolNft.assetName),
        ]),
        builtinByteString(shared.hash),
      ],
      "JSON",
    );
    return { script, policyId: resolveScriptHash(script, LANGUAGE_VERSION) };
  }

  async createPool(params: {
    assetA: AssetClass;
    assetB: AssetClass;
    amountA: bigint;
    amountB: bigint;
    feeBps?: bigint;
    reservedAda?: bigint;
  }): Promise<{ built: BuiltTx; scripts: PoolScripts; datum: PoolDatumData }> {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found");

    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (!seed) throw new Error("No UTxOs found in wallet");

    const scripts = this.getPoolScripts(seed);
    const reservedAda = params.reservedAda ?? 2_000_000n;
    const feeBps = params.feeBps ?? 30n;
    const totalLpShares = isqrt(params.amountA * params.amountB);
    if (totalLpShares <= MINIMUM_LIQUIDITY) {
      throw new Error("Initial liquidity too small (isqrt(a*b) must exceed 1000)");
    }
    const initLpMinted = totalLpShares - MINIMUM_LIQUIDITY;

    const datum: PoolDatumData = {
      poolNft: { policyId: scripts.poolNftPolicy, assetName: scripts.poolNftName },
      lpPolicy: scripts.lpPolicy,
      assetA: params.assetA,
      assetB: params.assetB,
      reservedAda,
      totalLpShares,
      feeBps,
    };

    const unitA = assetClassUnit(params.assetA);
    const unitB = assetClassUnit(params.assetB);
    const poolNftUnit = `${scripts.poolNftPolicy}${scripts.poolNftName}`;

    const poolValue: Record<string, bigint> = {
      lovelace: unitA === "lovelace" ? params.amountA + reservedAda : reservedAda,
      [poolNftUnit]: 1n,
    };
    if (unitA !== "lovelace") poolValue[unitA] = params.amountA;
    poolValue[unitB] = params.amountB;

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        mint.plutus({
          script: { code: scripts.poolNftScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([0]) }, // CreatePool { pool_out_ix: 0 }
          assets: { [scripts.poolNftName]: 1n },
        }),
        mint.plutus({
          script: { code: scripts.lpMintScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          assets: { [LP_TOKEN_NAME_HEX]: initLpMinted },
        }),
        output({
          address: scripts.poolAddress,
          value: poolValue,
          datum: { type: "inline", data: encodePoolDatum(datum) },
          label: "pool",
        }),
      ],
      { payer: this.wallet },
    );

    return { built, scripts, datum };
  }

  async swap(params: {
    poolUtxo: UTxO;
    direction: "AToB" | "BToA";
    amountIn: bigint;
    minOut: bigint;
  }): Promise<{ built: BuiltTx; expectedOut: bigint }> {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found");

    const datum = decodePoolDatum(params.poolUtxo.output.plutusData!);
    const shared = this.getSharedPoolSpend();
    const rA = utxoReserveOf(params.poolUtxo, datum.assetA, datum.reservedAda);
    const rB = utxoReserveOf(params.poolUtxo, datum.assetB, datum.reservedAda);

    const expectedOut =
      params.direction === "AToB"
        ? quoteSwapOutput(rA, rB, params.amountIn, datum.feeBps)
        : quoteSwapOutput(rB, rA, params.amountIn, datum.feeBps);
    if (expectedOut < params.minOut) {
      throw new Error(`Swap output ${expectedOut} is below minOut ${params.minOut}`);
    }

    const nextA = params.direction === "AToB" ? rA + params.amountIn : rA - expectedOut;
    const nextB = params.direction === "AToB" ? rB - expectedOut : rB + params.amountIn;

    const unitA = assetClassUnit(datum.assetA);
    const unitB = assetClassUnit(datum.assetB);
    const poolNftUnit = assetClassUnit(datum.poolNft);

    const nextValue: Record<string, bigint> = {
      lovelace: unitA === "lovelace" ? nextA + datum.reservedAda : datum.reservedAda,
      [poolNftUnit]: 1n,
    };
    if (unitA !== "lovelace") nextValue[unitA] = nextA;
    nextValue[unitB] = nextB;

    const dirData = params.direction === "AToB" ? mConStr0([]) : mConStr1([]);
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo: params.poolUtxo,
          script: { code: shared.script, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([dirData, params.minOut, 0]) }, // Swap
          label: "pool",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        output({
          address: shared.address,
          value: nextValue,
          datum: { type: "inline", data: encodePoolDatum(datum) },
          label: "poolOut",
        }),
      ],
      { payer: this.wallet },
    );

    return { built, expectedOut };
  }

  async withdraw(params: {
    poolUtxo: UTxO;
    burnLp: bigint;
    minA?: bigint;
    minB?: bigint;
  }): Promise<{ built: BuiltTx; outA: bigint; outB: bigint }> {
    const datum = decodePoolDatum(params.poolUtxo.output.plutusData!);
    const shared = this.getSharedPoolSpend();
    const lp = this.getLpMintScript(datum.poolNft);
    const rA = utxoReserveOf(params.poolUtxo, datum.assetA, datum.reservedAda);
    const rB = utxoReserveOf(params.poolUtxo, datum.assetB, datum.reservedAda);

    const outA = (params.burnLp * rA) / datum.totalLpShares;
    const outB = (params.burnLp * rB) / datum.totalLpShares;
    const nextDatum: PoolDatumData = {
      ...datum,
      totalLpShares: datum.totalLpShares - params.burnLp,
    };
    const nextA = rA - outA;
    const nextB = rB - outB;

    const unitA = assetClassUnit(datum.assetA);
    const unitB = assetClassUnit(datum.assetB);
    const poolNftUnit = assetClassUnit(datum.poolNft);

    const nextValue: Record<string, bigint> = {
      lovelace: unitA === "lovelace" ? nextA + datum.reservedAda : datum.reservedAda,
      [poolNftUnit]: 1n,
    };
    if (unitA !== "lovelace") nextValue[unitA] = nextA;
    nextValue[unitB] = nextB;

    const built = await this.builder.build(
      [
        spend.plutus({
          utxo: params.poolUtxo,
          script: { code: shared.script, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr2([params.minA ?? 0n, params.minB ?? 0n, 0]) }, // Withdraw
          label: "pool",
        }),
        mint.plutus({
          script: { code: lp.script, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          assets: { [LP_TOKEN_NAME_HEX]: -params.burnLp },
        }),
        output({
          address: shared.address,
          value: nextValue,
          datum: { type: "inline", data: encodePoolDatum(nextDatum) },
          label: "poolOut",
        }),
      ],
      { payer: this.wallet },
    );

    return { built, outA, outB };
  }
}
