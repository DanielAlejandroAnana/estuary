import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { ADA_ASSET, hasBundledBlueprint } from "./blueprint.js";
import { EstuaryIntentContract } from "./intents.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60, ms = 1000): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for devnet state");
}

(canRun ? describe : describe.skip)("Estuary Phase 1 (Settings + Smart Actions #2) on Yaci devnet", () => {
  it("launches EstuarySettings, creates & executes an intent, and allows pause-exempt Cancel", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();

    await provider.addressTopup(address, "10");
    await provider.addressTopup(address, "10000");
    await provider.addressTopup(address, "10000");
    await poll(() => provider.fetchAddressUTxOs(address), (utxos) => utxos.length >= 3);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );

    // 1. Launch EstuarySettings (unpaused, composerFeeBps = 20)
    const launch = await launchSettings({ provider, wallet, network, applyDelay: 0 });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new ProtocolSettings({
      provider,
      wallet,
      network,
      deployment: launch.deployment,
    });
    const state = await settings.read();
    expect(state.params.pauseProtocol).toBe(false);
    expect(state.params.composerFeeBps).toBe(20);

    const intents = new EstuaryIntentContract({
      provider,
      network,
      wallet,
      settings: settings.ref,
    });

    // 2. Create Strategy #2 Smart Action Intent (ADA -> ADA composed swap test on devnet)
    const created1 = await intents.createIntent({
      actionKind: "ComposedSwap",
      inputAsset: ADA_ASSET,
      inputAmount: 10_000_000n,
      targetAsset: ADA_ASSET,
      minOutputAmount: 9_000_000n,
      trigger: { kind: "Immediate" },
      protocolFeeBps: 20,
    });
    const tx1 = await signAndSubmit(created1.built);
    await waitForTx(provider, tx1);
    const intentUtxo1 = (await provider.fetchUTxOs(tx1)).find((u) => u.output.plutusData);
    expect(intentUtxo1).toBeDefined();

    // 3. Execute Intent as Solver (delivers minOutputAmount + protocol fee to treasury)
    const execTx = await intents.executeIntent({
      intentUtxo: intentUtxo1!,
      seedUtxo: created1.seedUtxo,
      datum: created1.datum,
      treasuryAddress: address,
    });
    const execHash = await signAndSubmit(execTx);
    await waitForTx(provider, execHash);
    expect(execHash).toMatch(/^[0-9a-f]{64}$/);

    // 4. Create second intent, pause protocol, verify Execute fails while Cancel SUCCEEDS (S-I3 / A-I5)
    const created2 = await intents.createIntent({
      actionKind: "StopLossRepay",
      inputAsset: ADA_ASSET,
      inputAmount: 5_000_000n,
      targetAsset: ADA_ASSET,
      minOutputAmount: 4_500_000n,
      trigger: { kind: "Immediate" },
      protocolFeeBps: 20,
    });
    const tx2 = await signAndSubmit(created2.built);
    await waitForTx(provider, tx2);
    const intentUtxo2 = (await provider.fetchUTxOs(tx2)).find((u) => u.output.plutusData);
    expect(intentUtxo2).toBeDefined();

    const propPause = await settings.proposePaused(true);
    await waitForTx(provider, await signAndSubmit(propPause.built));
    await waitUntil(provider, propPause.applyAfter);
    await waitForTx(provider, await signAndSubmit(await settings.apply()));

    await expect(
      intents.executeIntent({
        intentUtxo: intentUtxo2!,
        seedUtxo: created2.seedUtxo,
        datum: created2.datum,
        treasuryAddress: address,
      }),
    ).rejects.toThrow();

    const cancelTx = await intents.cancelIntent({
      intentUtxo: intentUtxo2!,
      seedUtxo: created2.seedUtxo,
    });
    const cancelHash = await signAndSubmit(cancelTx);
    await waitForTx(provider, cancelHash);
    expect(cancelHash).toMatch(/^[0-9a-f]{64}$/);
  }, 600_000);
});
