import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ADA_ASSET,
  deriveThreadName,
  getBundledEstuaryValidators,
  hasBundledBlueprint,
} from "./blueprint.js";
import { decodePoolDatum, encodePoolDatum, isqrt, quoteSwapOutput } from "./pools.js";
import { encodeLoanDatum } from "./loans.js";
import { encodeRewardTreasuryDatum, encodeVestingDatum } from "./staking.js";

describe("Estuary blueprint & off-chain math", () => {
  it("bundles all 11 Estuary Plutus v3 validators", () => {
    expect(hasBundledBlueprint()).toBe(true);
    const v = getBundledEstuaryValidators();
    expect(v.poolSpend.length).toBeGreaterThan(20);
    expect(v.poolNft.length).toBeGreaterThan(20);
    expect(v.lpMint.length).toBeGreaterThan(20);
    expect(v.intentEscrow.length).toBeGreaterThan(20);
    expect(v.intentNft.length).toBeGreaterThan(20);
    expect(v.loanEscrow.length).toBeGreaterThan(20);
    expect(v.loanThread.length).toBeGreaterThan(20);
    expect(v.estuaryToken.length).toBeGreaterThan(20);
    expect(v.stakingPosition.length).toBeGreaterThan(20);
    expect(v.stakeNft.length).toBeGreaterThan(20);
    expect(v.rewardTreasury.length).toBeGreaterThan(20);
  });

  it("derives deterministic 32-byte blake2b_256 thread names matching Aiken", () => {
    const name = deriveThreadName({ txHash: "00".repeat(32), outputIndex: 0 });
    expect(name).toMatch(/^[0-9a-f]{64}$/);
    expect(name).toBe("a2e5e227858e84f1a8f9b0c1246e6cbc9336d707d43ba43d0e1cb7c51c45f4c9");
  });

  it("round-trips PoolDatum through Plutus CBOR", () => {
    const original = {
      poolNft: { policyId: "22".repeat(28), assetName: "00".repeat(32) },
      lpPolicy: "33".repeat(28),
      assetA: ADA_ASSET,
      assetB: { policyId: "77".repeat(28), assetName: "5553444d" },
      reservedAda: 2_000_000n,
      totalLpShares: 100_000_000n,
      feeBps: 30n,
    };
    const cbor = serializeData(encodePoolDatum(original), "Mesh");
    expect(decodePoolDatum(cbor)).toEqual(original);
  });

  it("matches Aiken swap quote and integer square root", () => {
    expect(quoteSwapOutput(100_000_000n, 100_000_000n, 10_000_000n, 30n)).toBe(9_066_108n);
    expect(isqrt(100_000_000n * 100_000_000n)).toBe(100_000_000n);
  });

  it("serializes Phase 2 LoanDatum, RewardTreasuryDatum, and VestingDatum CBOR", () => {
    const key = { kind: "key" as const, hash: "aa".repeat(28) };
    const addr = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
    const loanCbor = serializeData(
      encodeLoanDatum({
        borrowerCred: key,
        borrowerPayout: addr,
        collateralAsset: { policyId: "33".repeat(28), assetName: "455354554152595f4c50" },
        collateralAmount: 50_000_000n,
        principalAsset: { policyId: "77".repeat(28), assetName: "5553444d" },
        principalAmount: 60_000_000n,
        interestAmount: 6_000_000n,
        durationMs: 86_400_000,
        threadPolicy: "12".repeat(28),
        loanMode: {
          kind: "LpCollateral",
          poolNft: { policyId: "22".repeat(28), assetName: "00".repeat(32) },
          oracleNft: { policyId: "88".repeat(28), assetName: "4144415f555344" },
          maxLtvBps: 6500,
          liqThresholdBps: 8000,
          liqBonusBps: 500,
        },
        farmVault: { policyId: "18".repeat(28), assetName: "5641554c545f31" },
        lastClaimedAtMs: 1_000_000,
        status: { kind: "Open" },
      }),
      "Mesh",
    );
    expect(loanCbor.length).toBeGreaterThan(40);

    const treasCbor = serializeData(
      encodeRewardTreasuryDatum({
        vaultNft: { policyId: "18".repeat(28), assetName: "5641554c545f31" },
        operator: key,
        stakedAsset: { policyId: "33".repeat(28), assetName: "455354554152595f4c50" },
        rewardAsset: { policyId: "17".repeat(28), assetName: "45535455415259" },
        rateNum: 1n,
        rateDenom: 1_000_000n,
        vestingDurationMs: 0,
        vestingScriptHash: null,
      }),
      "Mesh",
    );
    expect(treasCbor.length).toBeGreaterThan(40);

    const vestCbor = serializeData(
      encodeVestingDatum({
        beneficiary: key,
        locker: key,
        vesting: [{ policyId: "17".repeat(28), assetName: "45535455415259", total: 10_000_000n }],
        startTimeMs: 1_000_000,
        endTimeMs: 605_800_000,
        recoveryTimeMs: 692_200_000,
      }),
      "Mesh",
    );
    expect(vestCbor.length).toBeGreaterThan(20);
  });
});
