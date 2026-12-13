import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Injectable } from "@nestjs/common";
import { hexToBytes, type NetworkMode, type NetworkStatusDto } from "@estuary/shared";

const DEFI_APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

function parseDotenvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const rawLine of readFileSync(path, "utf-8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

@Injectable()
export class ChainProviderService {
  private readConfig(): {
    cardanoNetwork: string;
    expectedNetworkId: 0 | 1;
    mode: NetworkMode;
    baseUrl: string | null;
  } {
    const rootEnv = parseDotenvFile(resolve(DEFI_APP_ROOT, ".env"));
    const localEnv = parseDotenvFile(resolve(DEFI_APP_ROOT, "off-chain", ".env.local"));

    const getVar = (key: string): string =>
      (process.env[key] ?? localEnv[key] ?? rootEnv[key] ?? "").trim();

    const cardanoNetwork = getVar("CARDANO_NETWORK") || "preprod";
    const expectedNetworkId: 0 | 1 = cardanoNetwork === "mainnet" ? 1 : 0;
    const indexerUrl = getVar("INDEXER_URL");
    const demeterKey = getVar("DEMETER_API_KEY");

    if (indexerUrl) {
      return {
        cardanoNetwork,
        expectedNetworkId,
        mode: "yaci-devnet",
        baseUrl: indexerUrl.replace(/\/+$/, ""),
      };
    }

    if (demeterKey) {
      return {
        cardanoNetwork,
        expectedNetworkId,
        mode: "demeter-preprod",
        baseUrl: `https://${demeterKey}.cardano-${cardanoNetwork}.blockfrost-m1.demeter.run/api/v0`,
      };
    }

    return {
      cardanoNetwork,
      expectedNetworkId,
      mode: "demo",
      baseUrl: null,
    };
  }

  getExpectedNetworkId(): 0 | 1 {
    return this.readConfig().expectedNetworkId;
  }

  getMode(): NetworkMode {
    return this.readConfig().mode;
  }

  getProviderConfig(): {
    mode: NetworkMode;
    cardanoNetwork: string;
    expectedNetworkId: 0 | 1;
    baseUrl: string | null;
  } {
    return this.readConfig();
  }

  async getNetworkStatus(): Promise<NetworkStatusDto> {
    const cfg = this.readConfig();
    const blueprintReady = existsSync(resolve(DEFI_APP_ROOT, "blueprint", "plutus.json"));
    const settingsDeployed =
      existsSync(resolve(DEFI_APP_ROOT, "off-chain", "settings.json")) ||
      Boolean(process.env.ESTUARY_SETTINGS_JSON?.trim());

    if (cfg.mode === "demo" || !cfg.baseUrl) {
      return {
        mode: "demo",
        cardanoNetwork: cfg.cardanoNetwork,
        expectedNetworkId: cfg.expectedNetworkId,
        reachable: false,
        httpStatus: null,
        latestBlock: null,
        blueprintReady,
        settingsDeployed,
        diagnostic:
          "Demo mode: set INDEXER_URL (Yaci DevKit) in .env or DEMETER_API_KEY in off-chain/.env.local.",
      };
    }

    if (process.env.ESTUARY_OFFLINE_TEST === "1") {
      return {
        mode: cfg.mode,
        cardanoNetwork: cfg.cardanoNetwork,
        expectedNetworkId: cfg.expectedNetworkId,
        reachable: false,
        httpStatus: null,
        latestBlock: null,
        blueprintReady,
        settingsDeployed,
        diagnostic: `Offline test mode (${cfg.mode})`,
      };
    }

    try {
      const res = await fetch(`${cfg.baseUrl}/blocks/latest`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        const diagnostic =
          res.status === 401 && cfg.mode === "demeter-preprod"
            ? `Demeter ${cfg.cardanoNetwork} returned HTTP 401 Unauthorized — verify/rotate DEMETER_API_KEY for Blockfrost ${cfg.cardanoNetwork} in off-chain/.env.local.`
            : `${cfg.mode} probe returned HTTP ${res.status}.`;
        return {
          mode: cfg.mode,
          cardanoNetwork: cfg.cardanoNetwork,
          expectedNetworkId: cfg.expectedNetworkId,
          reachable: false,
          httpStatus: res.status,
          latestBlock: null,
          blueprintReady,
          settingsDeployed,
          diagnostic,
        };
      }
      const block = (await res.json()) as {
        slot?: number;
        height?: number;
        hash?: string;
      };
      return {
        mode: cfg.mode,
        cardanoNetwork: cfg.cardanoNetwork,
        expectedNetworkId: cfg.expectedNetworkId,
        reachable: true,
        httpStatus: res.status,
        latestBlock: {
          slot: Number(block.slot ?? 0),
          height: Number(block.height ?? 0),
          hash: String(block.hash ?? ""),
        },
        blueprintReady,
        settingsDeployed,
        diagnostic: `Connected to ${cfg.mode} (${cfg.cardanoNetwork}, slot ${block.slot ?? 0}).`,
      };
    } catch {
      return {
        mode: cfg.mode,
        cardanoNetwork: cfg.cardanoNetwork,
        expectedNetworkId: cfg.expectedNetworkId,
        reachable: false,
        httpStatus: null,
        latestBlock: null,
        blueprintReady,
        settingsDeployed,
        diagnostic:
          cfg.mode === "yaci-devnet"
            ? "Yaci DevKit INDEXER_URL is configured but unreachable — start it with `just -f devnet/Justfile dev` or clear INDEXER_URL to use Demeter Preprod."
            : `Unable to reach Demeter ${cfg.cardanoNetwork} endpoint.`,
      };
    }
  }

  async submitSignedTx(
    signedCborHex: string,
  ): Promise<{ submittedOnChain: boolean; txHash?: string; error?: string }> {
    const cfg = this.readConfig();
    if (cfg.mode === "demo" || !cfg.baseUrl) {
      return { submittedOnChain: false };
    }
    try {
      const cborBytes = hexToBytes(signedCborHex);
      const res = await fetch(`${cfg.baseUrl}/tx/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/cbor" },
        body: Buffer.from(cborBytes),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const text = await res.text();
        return {
          submittedOnChain: false,
          error: `Chain submit HTTP ${res.status}: ${text.slice(0, 200)}`,
        };
      }
      const txHash = (await res.text()).replace(/"/g, "").trim();
      return { submittedOnChain: true, txHash };
    } catch (err) {
      return {
        submittedOnChain: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
