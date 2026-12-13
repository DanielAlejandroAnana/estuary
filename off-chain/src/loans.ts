import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  deserializeAddress,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  output,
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
import { encodeOutputReceiptDatum } from "./intents.js";
import { chainTime, type CredentialRef } from "./settings.js";

export type LoanMode =
  | { kind: "FixedTermP2P" }
  | {
      kind: "LpCollateral";
      poolNft: AssetClass;
      oracleNft: AssetClass;
      maxLtvBps: number;
      liqThresholdBps: number;
      liqBonusBps: number;
    };

export type LoanStatus =
  | { kind: "Open" }
  | {
      kind: "Active";
      lenderCred: CredentialRef;
      lenderPayout: string;
      deadlineMs: number;
      threadName: string;
    };

export type LoanDatumInput = {
  borrowerCred: CredentialRef;
  borrowerPayout: string;
  collateralAsset: AssetClass;
  collateralAmount: bigint;
  principalAsset: AssetClass;
  principalAmount: bigint;
  interestAmount: bigint;
  durationMs: number;
  threadPolicy: string;
  loanMode: LoanMode;
  farmVault?: AssetClass | null;
  lastClaimedAtMs: number;
  status: LoanStatus;
};

function encodeCredential(cred: CredentialRef) {
  return cred.kind === "key" ? mConStr0([cred.hash]) : mConStr1([cred.hash]);
}

function encodeAddress(bech32: string) {
  const { pubKeyHash, scriptHash, stakeCredentialHash, stakeScriptCredentialHash } =
    deserializeAddress(bech32);
  const payCred = pubKeyHash ? mConStr0([pubKeyHash]) : mConStr1([scriptHash]);
  const stakeCred = stakeCredentialHash
    ? mConStr0([mConStr0([mConStr0([stakeCredentialHash])])])
    : stakeScriptCredentialHash
      ? mConStr0([mConStr0([mConStr1([stakeScriptCredentialHash])])])
      : mConStr1([]);
  return mConStr0([payCred, stakeCred]);
}

export function encodeLoanMode(mode: LoanMode) {
  if (mode.kind === "FixedTermP2P") return mConStr0([]);
  return mConStr1([
    assetClassData(mode.poolNft),
    assetClassData(mode.oracleNft),
    mode.maxLtvBps,
    mode.liqThresholdBps,
    mode.liqBonusBps,
  ]);
}

export function encodeLoanStatus(status: LoanStatus) {
  if (status.kind === "Open") return mConStr0([]);
  return mConStr1([
    encodeCredential(status.lenderCred),
    encodeAddress(status.lenderPayout),
    status.deadlineMs,
    status.threadName,
  ]);
}

export function encodeLoanDatum(d: LoanDatumInput) {
  return mConStr0([
    encodeCredential(d.borrowerCred),
    encodeAddress(d.borrowerPayout),
    assetClassData(d.collateralAsset),
    d.collateralAmount,
    assetClassData(d.principalAsset),
    d.principalAmount,
    d.interestAmount,
    d.durationMs,
    d.threadPolicy,
    encodeLoanMode(d.loanMode),
    d.farmVault ? mConStr0([assetClassData(d.farmVault)]) : mConStr1([]),
    d.lastClaimedAtMs,
    encodeLoanStatus(d.status),
  ]);
}

export type EstuaryLoanInput = {
  provider: EstuaryProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
};

export class EstuaryLoanContract {
  private readonly provider: EstuaryProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly loanEscrowCode: string;
  private readonly loanThreadCode: string;

  constructor(input: EstuaryLoanInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const v = getBundledEstuaryValidators();
    this.loanEscrowCode = v.loanEscrow;
    this.loanThreadCode = v.loanThread;
  }

  getSharedLoanEscrow(): { script: string; hash: string; address: string } {
    const script = applyParamsToScript(this.loanEscrowCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
    const hash = resolveScriptHash(script, LANGUAGE_VERSION);
    const address = this.builder.scriptAddress({ code: script, version: LANGUAGE_VERSION });
    return { script, hash, address };
  }

  getLoanThreadScript(): { script: string; policyId: string } {
    const shared = this.getSharedLoanEscrow();
    const script = applyParamsToScript(
      this.loanThreadCode,
      [
        builtinByteString(this.settings.policyId),
        builtinByteString(this.settings.tokenName),
        builtinByteString(shared.hash),
      ],
      "JSON",
    );
    return { script, policyId: resolveScriptHash(script, LANGUAGE_VERSION) };
  }

  async requestLoan(params: {
    collateralAsset: AssetClass;
    collateralAmount: bigint;
    principalAsset: AssetClass;
    principalAmount: bigint;
    interestAmount: bigint;
    durationMs: number;
    loanMode: LoanMode;
    farmVault?: AssetClass | null;
  }): Promise<{ built: BuiltTx; datum: LoanDatumInput }> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const { pubKeyHash } = deserializeAddress(changeAddress);
    if (!pubKeyHash) throw new Error("Wallet has no payment key hash");

    const shared = this.getSharedLoanEscrow();
    const thread = this.getLoanThreadScript();
    const datum: LoanDatumInput = {
      borrowerCred: { kind: "key", hash: pubKeyHash },
      borrowerPayout: changeAddress,
      collateralAsset: params.collateralAsset,
      collateralAmount: params.collateralAmount,
      principalAsset: params.principalAsset,
      principalAmount: params.principalAmount,
      interestAmount: params.interestAmount,
      durationMs: params.durationMs,
      threadPolicy: thread.policyId,
      loanMode: params.loanMode,
      farmVault: params.farmVault ?? null,
      lastClaimedAtMs: 0,
      status: { kind: "Open" },
    };

    const colUnit = assetClassUnit(params.collateralAsset);
    const lockedVal: Record<string, bigint> =
      colUnit === "lovelace"
        ? { lovelace: params.collateralAmount }
        : { lovelace: 2_000_000n, [colUnit]: params.collateralAmount };

    const built = await this.builder.build(
      [
        output({
          address: shared.address,
          value: lockedVal,
          datum: { type: "inline", data: encodeLoanDatum(datum) },
          label: "loan",
        }),
      ],
      { payer: this.wallet },
    );

    return { built, datum };
  }

  async fundLoan(params: {
    loanUtxo: UTxO;
    datum: LoanDatumInput;
    treasuryAddress?: string;
    originationFeeBps?: number;
    now?: number;
  }): Promise<{ built: BuiltTx; threadName: string }> {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found");

    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const { pubKeyHash } = deserializeAddress(changeAddress);
    if (!pubKeyHash) throw new Error("Lender wallet has no payment key hash");

    const nowMs = params.now ?? (await chainTime(this.provider));
    const validUntilMs = nowMs + 120_000;
    const shared = this.getSharedLoanEscrow();
    const thread = this.getLoanThreadScript();
    const ownRef: SeedUtxo = {
      txHash: params.loanUtxo.input.txHash,
      outputIndex: params.loanUtxo.input.outputIndex,
    };
    const threadName = deriveThreadName(ownRef);

    const activeDatum: LoanDatumInput = {
      ...params.datum,
      lastClaimedAtMs: validUntilMs,
      status: {
        kind: "Active",
        lenderCred: { kind: "key", hash: pubKeyHash },
        lenderPayout: changeAddress,
        deadlineMs: validUntilMs + params.datum.durationMs,
        threadName,
      },
    };

    const colUnit = assetClassUnit(params.datum.collateralAsset);
    const threadUnit = `${thread.policyId}${threadName}`;
    const loanVal: Record<string, bigint> =
      colUnit === "lovelace"
        ? { lovelace: params.datum.collateralAmount, [threadUnit]: 1n }
        : { lovelace: 2_000_000n, [colUnit]: params.datum.collateralAmount, [threadUnit]: 1n };

    const prinUnit = assetClassUnit(params.datum.principalAsset);
    const borrowerVal: Record<string, bigint> =
      prinUnit === "lovelace"
        ? { lovelace: params.datum.principalAmount }
        : { lovelace: 2_000_000n, [prinUnit]: params.datum.principalAmount };

    const origFee =
      params.datum.loanMode.kind === "LpCollateral"
        ? (params.datum.principalAmount * BigInt(params.originationFeeBps ?? 50)) / 10_000n
        : 0n;

    const parts = [
      spend.plutus({
        utxo: params.loanUtxo,
        script: { code: shared.script, version: LANGUAGE_VERSION },
        redeemer: {
          data: mConStr1([
            encodeCredential({ kind: "key", hash: pubKeyHash }),
            encodeAddress(changeAddress),
            0,
            1,
            origFee > 0n ? mConStr0([2]) : mConStr1([]),
          ]),
        },
        label: "loan",
      }),
      mint.plutus({
        script: { code: thread.script, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr0([0, 0]) },
        assets: { [threadName]: 1n },
      }),
      referenceInput({ utxo: settingsUtxo, label: "settings" }),
      output({
        address: shared.address,
        value: loanVal,
        datum: { type: "inline", data: encodeLoanDatum(activeDatum) },
        label: "activeLoan",
      }),
      output({
        address: params.datum.borrowerPayout,
        value: borrowerVal,
        datum: { type: "inline", data: encodeOutputReceiptDatum(ownRef, null) },
        label: "borrower",
      }),
      ...(origFee > 0n && params.treasuryAddress
        ? [
            output({
              address: params.treasuryAddress,
              value:
                prinUnit === "lovelace"
                  ? { lovelace: origFee < 1_500_000n ? 1_500_000n : origFee }
                  : { lovelace: 2_000_000n, [prinUnit]: origFee },
              datum: { type: "inline", data: encodeOutputReceiptDatum(ownRef, null) },
              label: "treasury",
            }),
          ]
        : []),
      validity({ from: nowMs, until: validUntilMs }),
    ];

    const built = await this.builder.build(parts, { payer: this.wallet });
    return { built, threadName };
  }
}
