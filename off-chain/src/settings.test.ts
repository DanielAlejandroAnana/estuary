import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  defaultEstuaryParams,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

const TREASURY = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: TREASURY,
  applyDelay: 0,
};

describe("Estuary ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it.each([true, false])(
    "round-trips EstuaryParams (pause_protocol = %s, composer_fee_bps = 20) through Constr(0,[_])",
    (paused) => {
      const cur = defaultEstuaryParams(TREASURY, { pauseProtocol: paused });
      const nxt = defaultEstuaryParams(TREASURY, {
        pauseProtocol: !paused,
        composerFeeBps: 25,
      });
      const cbor = serializeData(
        settingsDatumToData({
          current: protocolSettingsData(cur),
          next: protocolSettingsData(nxt),
          nextApply: 1_700_000_000_000,
        }),
        "Mesh",
      );
      expect(decodeSettings(cbor).state).toEqual({
        params: cur,
        pending: { params: nxt, applyAfter: 1_700_000_000_000 },
      });
    },
  );

  it("rejects a malformed Settings datum", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor)).toThrow(/EstuaryParams/);
  });
});
