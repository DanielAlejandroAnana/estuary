import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ADA_ASSET,
  deriveThreadName,
  getBundledEstuaryValidators,
  hasBundledBlueprint,
} from "./blueprint.js";
import { decodePoolDatum, encodePoolDatum, isqrt, quoteSwapOutput } from "./pools.js";

describe("Estuary blueprint & off-chain math", () => {
  it("bundles all 5 Estuary Plutus v3 validators", () => {
    expect(hasBundledBlueprint()).toBe(true);
    const v = getBundledEstuaryValidators();
    expect(v.poolSpend.length).toBeGreaterThan(20);
    expect(v.poolNft.length).toBeGreaterThan(20);
    expect(v.lpMint.length).toBeGreaterThan(20);
    expect(v.intentEscrow.length).toBeGreaterThan(20);
    expect(v.intentNft.length).toBeGreaterThan(20);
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
});
