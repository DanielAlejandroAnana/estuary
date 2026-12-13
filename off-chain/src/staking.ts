import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  deserializeAddress,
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

export type StakePositionDatumInput = {
  owner: CredentialRef;
  vaultNft: AssetClass;
  stakedAsset: AssetClass;
  stakedAmount: bigint;
  lastClaimedAtMs: number;
  stakePolicy: string;
  threadName: string;
};

export type RewardTreasuryDatumInput = {
  vaultNft: AssetClass;
  operator: CredentialRef;
  stakedAsset: AssetClass;
  rewardAsset: AssetClass;
  rateNum: bigint;
  rateDenom: bigint;
  vestingDurationMs: number;
  vestingScriptHash?: string | null;
};

export type VestingDatumInput = {
  beneficiary: CredentialRef;
  locker: CredentialRef;
  vesting: { policyId: string; assetName: string; total: bigint }[];
  startTimeMs: number;
  endTimeMs: number;
  recoveryTimeMs: number;
};

function encodeCredential(cred: CredentialRef) {
  return cred.kind === "key" ? mConStr0([cred.hash]) : mConStr1([cred.hash]);
}

export function encodeStakePositionDatum(d: StakePositionDatumInput) {
  return mConStr0([
    encodeCredential(d.owner),
    assetClassData(d.vaultNft),
    assetClassData(d.stakedAsset),
    d.stakedAmount,
    d.lastClaimedAtMs,
    d.stakePolicy,
    d.threadName,
  ]);
}

export function encodeRewardTreasuryDatum(d: RewardTreasuryDatumInput) {
  return mConStr0([
    assetClassData(d.vaultNft),
    encodeCredential(d.operator),
    assetClassData(d.stakedAsset),
    assetClassData(d.rewardAsset),
    d.rateNum,
    d.rateDenom,
    d.vestingDurationMs,
    d.vestingScriptHash ? mConStr0([d.vestingScriptHash]) : mConStr1([]),
  ]);
}

export function encodeVestingDatum(d: VestingDatumInput) {
  return mConStr0([
    encodeCredential(d.beneficiary),
    encodeCredential(d.locker),
    d.vesting.map((a) => mConStr0([a.policyId, a.assetName, a.total])),
    d.startTimeMs,
    d.endTimeMs,
    d.recoveryTimeMs,
  ]);
}

export type EstuaryFarmInput = {
  provider: EstuaryProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
  loanEscrowHash: string;
};

export class EstuaryFarmContract {
  private readonly provider: EstuaryProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly loanEscrowHash: string;
  private readonly builder: TxBuilder;
  private readonly stakingPositionCode: string;
  private readonly stakeNftCode: string;
  private readonly rewardTreasuryCode: string;

  constructor(input: EstuaryFarmInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.loanEscrowHash = input.loanEscrowHash;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const v = getBundledEstuaryValidators();
    this.stakingPositionCode = v.stakingPosition;
    this.stakeNftCode = v.stakeNft;
    this.rewardTreasuryCode = v.rewardTreasury;
  }

  getSharedStakingPosition(): { script: string; hash: string; address: string } {
    const script = applyParamsToScript(this.stakingPositionCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
    const hash = resolveScriptHash(script, LANGUAGE_VERSION);
    const address = this.builder.scriptAddress({ code: script, version: LANGUAGE_VERSION });
    return { script, hash, address };
  }

  getRewardTreasury(): { script: string; hash: string; address: string } {
    const pos = this.getSharedStakingPosition();
    const script = applyParamsToScript(
      this.rewardTreasuryCode,
      [
        builtinByteString(this.settings.policyId),
        builtinByteString(this.settings.tokenName),
        builtinByteString(pos.hash),
        builtinByteString(this.loanEscrowHash),
      ],
      "JSON",
    );
    const hash = resolveScriptHash(script, LANGUAGE_VERSION);
    const address = this.builder.scriptAddress({ code: script, version: LANGUAGE_VERSION });
    return { script, hash, address };
  }

  getStakeNftScript(seedUtxo: SeedUtxo): {
    script: string;
    policyId: string;
    threadName: string;
    threadUnit: string;
  } {
    const pos = this.getSharedStakingPosition();
    const script = applyParamsToScript(
      this.stakeNftCode,
      [
        outputReference(seedUtxo.txHash, seedUtxo.outputIndex),
        builtinByteString(this.settings.policyId),
        builtinByteString(this.settings.tokenName),
        builtinByteString(pos.hash),
      ],
      "JSON",
    );
    const policyId = resolveScriptHash(script, LANGUAGE_VERSION);
    const threadName = deriveThreadName(seedUtxo);
    return { script, policyId, threadName, threadUnit: `${policyId}${threadName}` };
  }

  async stakeLp(params: {
    treasuryUtxo: UTxO;
    vaultNft: AssetClass;
    stakedAsset: AssetClass;
    stakedAmount: bigint;
    now?: number;
  }): Promise<{ built: BuiltTx; datum: StakePositionDatumInput; seedUtxo: SeedUtxo }> {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found");

    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (!seed) throw new Error("No UTxOs found in wallet");
    const { pubKeyHash } = deserializeAddress(changeAddress);
    if (!pubKeyHash) throw new Error("Wallet has no payment key hash");

    const nowMs = params.now ?? (await chainTime(this.provider));
    const validUntilMs = nowMs + 120_000;
    const pos = this.getSharedStakingPosition();
    const nft = this.getStakeNftScript(seed);

    const datum: StakePositionDatumInput = {
      owner: { kind: "key", hash: pubKeyHash },
      vaultNft: params.vaultNft,
      stakedAsset: params.stakedAsset,
      stakedAmount: params.stakedAmount,
      lastClaimedAtMs: validUntilMs,
      stakePolicy: nft.policyId,
      threadName: nft.threadName,
    };

    const stakeUnit = assetClassUnit(params.stakedAsset);
    const val: Record<string, bigint> =
      stakeUnit === "lovelace"
        ? { lovelace: params.stakedAmount, [nft.threadUnit]: 1n }
        : { lovelace: 2_000_000n, [stakeUnit]: params.stakedAmount, [nft.threadUnit]: 1n };

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        referenceInput({ utxo: params.treasuryUtxo, label: "treasury" }),
        mint.plutus({
          script: { code: nft.script, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([0, 1]) },
          assets: { [nft.threadName]: 1n },
        }),
        output({
          address: pos.address,
          value: val,
          datum: { type: "inline", data: encodeStakePositionDatum(datum) },
          label: "stakePosition",
        }),
        validity({ from: nowMs, until: validUntilMs }),
      ],
      { payer: this.wallet },
    );

    return { built, datum, seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex } };
  }

  /** Pause-exempt & treasury-independent exit (`S-I3`, `K-I4`). */
  async emergencyUnstake(params: {
    positionUtxo: UTxO;
    seedUtxo: SeedUtxo;
  }): Promise<BuiltTx> {
    const pos = this.getSharedStakingPosition();
    const nft = this.getStakeNftScript(params.seedUtxo);

    return this.builder.build(
      [
        spend.plutus({
          utxo: params.positionUtxo,
          script: { code: pos.script, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr2([]) }, // EmergencyUnstake
          label: "stakePosition",
        }),
        mint.plutus({
          script: { code: nft.script, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) }, // BurnStake
          assets: { [nft.threadName]: -1n },
        }),
      ],
      { payer: this.wallet },
    );
  }
}
