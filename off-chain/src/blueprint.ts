import {
  type IFetcher,
  type ISubmitter,
  mConStr0,
  outputReference,
  resolveDataHash,
  type UTxO,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

export const LANGUAGE_VERSION = "V3" as const;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export type EstuaryValidators = {
  poolSpend: string;
  poolNft: string;
  lpMint: string;
  intentEscrow: string;
  intentNft: string;
  loanEscrow: string;
  loanThread: string;
  estuaryToken: string;
  stakingPosition: string;
  stakeNft: string;
  rewardTreasury: string;
};

export type SeedUtxo = {
  txHash: string;
  outputIndex: number;
};

export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

export type AssetClass = {
  policyId: string;
  assetName: string; // hex
};

export const ADA_ASSET: AssetClass = { policyId: "", assetName: "" };

export type EstuaryProvider = IFetcher & ISubmitter;

export function assetClassData(asset: AssetClass) {
  return mConStr0([asset.policyId, asset.assetName]);
}

export function assetClassUnit(asset: AssetClass): string {
  return asset.policyId === "" && asset.assetName === ""
    ? "lovelace"
    : `${asset.policyId}${asset.assetName}`;
}

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

export function getEstuaryValidators(blueprint: Blueprint): EstuaryValidators {
  return {
    poolSpend: findValidator(blueprint, "pool_spend.spend"),
    poolNft: findValidator(blueprint, "pool_nft.mint"),
    lpMint: findValidator(blueprint, "lp_mint.mint"),
    intentEscrow: findValidator(blueprint, "intent_escrow.spend"),
    intentNft: findValidator(blueprint, "intent_nft.mint"),
    loanEscrow: findValidator(blueprint, "loan_escrow.spend"),
    loanThread: findValidator(blueprint, "loan_thread.mint"),
    estuaryToken: findValidator(blueprint, "estuary_token.mint"),
    stakingPosition: findValidator(blueprint, "staking_position.spend"),
    stakeNft: findValidator(blueprint, "stake_nft.mint"),
    rewardTreasury: findValidator(blueprint, "reward_treasury.spend"),
  };
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function getBundledEstuaryValidators(): EstuaryValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getEstuaryValidators(bundledBlueprint);
}

/**
 * Matches Aiken `types.derive_thread_name(seed)` = `blake2b_256(cbor.serialise(seed))`.
 */
export function deriveThreadName(seed: SeedUtxo): string {
  return resolveDataHash(outputReference(seed.txHash, seed.outputIndex), "JSON");
}

export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}
