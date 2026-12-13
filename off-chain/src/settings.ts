import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import {
  type EstuaryProvider,
  findSettingsUtxo,
  type SettingsRef,
} from "./blueprint.js";

export const PROPOSE_TTL_MS = 180_000;

export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

export type CredentialRef =
  | { kind: "key"; hash: string }
  | { kind: "script"; hash: string };

/** Matches Aiken `protocol_settings.EstuaryParams` (`spec/protocol-settings.md`). */
export type EstuaryParams = {
  pauseProtocol: boolean;
  defaultSwapFeeBps: number;
  protocolFeeShareBps: number;
  composerFeeBps: number;
  loanOriginationFeeBps: number;
  treasury: CredentialRef;
};

export function defaultEstuaryParams(
  treasuryKeyHash: string,
  overrides: Partial<EstuaryParams> = {},
): EstuaryParams {
  return {
    pauseProtocol: false,
    defaultSwapFeeBps: 30,
    protocolFeeShareBps: 0,
    composerFeeBps: 20,
    loanOriginationFeeBps: 50,
    treasury: { kind: "key", hash: treasuryKeyHash },
    ...overrides,
  };
}

export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  authKeyHash: string;
  applyDelay: number;
};

export type SettingsState = {
  params: EstuaryParams;
  pending: { params: EstuaryParams; applyAfter: number } | null;
};

export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

function credentialData(cred: CredentialRef): Data {
  return cred.kind === "key" ? mConStr0([cred.hash]) : mConStr1([cred.hash]);
}

/**
 * Encodes `ProtocolSettings { params: EstuaryParams }` as `Constr 0 [Constr 0 [...]]`,
 * satisfying `settings_typed`'s single-field `Constr(0, [_])` predicate.
 */
export function protocolSettingsData(params: EstuaryParams): Data {
  const inner = mConStr0([
    params.pauseProtocol ? mConStr1([]) : mConStr0([]),
    params.defaultSwapFeeBps,
    params.protocolFeeShareBps,
    params.composerFeeBps,
    params.loanOriginationFeeBps,
    credentialData(params.treasury),
  ]);
  return mConStr0([inner]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodeCredential(value: PlutusJson | undefined): CredentialRef {
  const idx = constrIndex(value);
  const hash = value?.fields?.[0]?.bytes;
  if ((idx !== 0 && idx !== 1) || typeof hash !== "string") {
    throw new Error("Invalid Credential in ProtocolSettings");
  }
  return idx === 0 ? { kind: "key", hash } : { kind: "script", hash };
}

function decodeParams(value: PlutusJson | undefined): EstuaryParams {
  if (constrIndex(value) !== 0 || value?.fields?.length !== 1) {
    throw new Error("Settings value is not a ProtocolSettings record");
  }
  const inner = value.fields[0];
  if (constrIndex(inner) !== 0 || (inner?.fields?.length ?? 0) !== 6) {
    throw new Error("Settings inner value is not an EstuaryParams record");
  }
  const [pauseField, swapFee, feeShare, composerFee, loanFee, treasuryField] = inner.fields!;
  const pauseIdx = constrIndex(pauseField);
  if (pauseIdx !== 0 && pauseIdx !== 1) {
    throw new Error("Invalid pause_protocol Bool in EstuaryParams");
  }
  return {
    pauseProtocol: pauseIdx === 1,
    defaultSwapFeeBps: Number(swapFee?.int ?? 0),
    protocolFeeShareBps: Number(feeShare?.int ?? 0),
    composerFeeBps: Number(composerFee?.int ?? 0),
    loanOriginationFeeBps: Number(loanFee?.int ?? 0),
    treasury: decodeCredential(treasuryField),
  };
}

function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const params = decodeParams(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { params: decodeParams(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { params, pending },
    datum: {
      current: protocolSettingsData(params),
      next: pending ? protocolSettingsData(pending.params) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  provider: EstuaryProvider;
  wallet: TxWallet;
  network: NetworkInput;
};

export async function launchSettings(
  input: SettingsInput & { applyDelay?: number; params?: Partial<EstuaryParams> },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment; initialParams: EstuaryParams }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const initialParams = defaultEstuaryParams(authKeyHash, input.params);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: protocolSettingsData(initialParams),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
    // Holds enough ADA for SettingsDatum with both `current` and `next` EstuaryParams populated.
    minUtxoLovelace: 2_500_000n,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment, initialParams };
}

export async function fetchSettingsOnChain(
  provider: EstuaryProvider,
  deployment: SettingsDeployment,
  networkId: number,
): Promise<{ utxo: UTxO; state: SettingsState; ref: SettingsRef } | null> {
  const ref = settingsRefFor(deployment, networkId);
  const utxo = await findSettingsUtxo(provider, ref);
  if (!utxo || !utxo.output.plutusData) return null;
  const { state } = decodeSettings(utxo.output.plutusData);
  return { utxo, state, ref };
}

export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. Launch it first (\`just settings-init\`).`,
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  async proposeParams(
    nextParams: EstuaryParams,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsData(nextParams),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  async proposePaused(
    paused: boolean,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const { state } = await this.fetch();
    return this.proposeParams({ ...state.params, pauseProtocol: paused }, now);
  }

  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
