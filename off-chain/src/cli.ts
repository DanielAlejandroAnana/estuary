import { output, TxBuilder } from "@meshsdk/core";
import { hasBundledBlueprint } from "./blueprint.js";
import {
  createWalletFromEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  console.log("Estuary Off-Chain CLI");
  console.log("  Blueprint bundled:", hasBundledBlueprint());

  const envRes = loadEnv();
  if (!envRes.ok) {
    console.log("  Env missing:", envRes.missing.join(", "));
    return;
  }
  const { env } = envRes;
  console.log("  Network:", env.network, "| Provider:", env.provider.kind);

  if (!cmd || cmd === "status") {
    const dep = loadDeployment();
    console.log("  Settings deployment:", dep ? `${dep.seedUtxo.txHash}#${dep.seedUtxo.outputIndex}` : "not launched");
    return;
  }

  if (cmd === "preprod-check") {
    const { wallet, provider } = await createWalletFromEnv(env);
    const addr = await wallet.getChangeAddress();
    const dep = loadDeployment();
    console.log("  Wallet address:", addr);
    console.log("  Settings deployment:", dep ? `${dep.seedUtxo.txHash}#${dep.seedUtxo.outputIndex}` : "not launched");

    try {
      const latest = await provider.get("blocks/latest");
      console.log(`  Chain probe OK: slot=${latest.slot} height=${latest.height}`);
      const utxos = await provider.fetchAddressUTxOs(addr);
      const totalLovelace = utxos.reduce((acc, u) => {
        const lov = u.output.amount.find((a) => a.unit === "lovelace");
        return acc + BigInt(lov?.quantity ?? "0");
      }, 0n);
      console.log(`  Wallet balance: ${totalLovelace / 1_000_000n} ADA (${utxos.length} UTxOs)`);
      if (totalLovelace === 0n && env.network === "preprod") {
        console.log("  Fund Preprod wallet at: https://docs.cardano.org/cardano-testnets/tools/faucet");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("  Chain probe FAILED:", msg);
      if (msg.includes("401")) {
        console.error("  Hint: DEMETER_API_KEY returned 401 — verify key network/scope in off-chain/.env.local");
      }
      process.exitCode = 1;
    }
    return;
  }

  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);

  if (cmd === "settings-init") {
    const delay = Number(args[0] ?? 0);
    const { built, deployment } = await launchSettings({ provider, wallet, network, applyDelay: delay });
    await built.sign();
    await built.submit();
    saveDeployment(deployment);
    console.log("Launched EstuarySettings:", built.txHash);
    await waitForTx(provider, built.txHash);
    return;
  }

  if (cmd === "pause" || cmd === "unpause") {
    const dep = loadDeployment();
    if (!dep) throw new Error("Run settings-init first");
    const settings = new ProtocolSettings({ provider, wallet, network, deployment: dep });
    const prop = await settings.proposePaused(cmd === "pause");
    await prop.built.sign();
    await prop.built.submit();
    await waitForTx(provider, prop.built.txHash);
    await waitUntil(provider, prop.applyAfter);
    const app = await settings.apply();
    await app.sign();
    await app.submit();
    await waitForTx(provider, app.txHash);
    console.log("Applied pause =", cmd === "pause", "tx:", app.txHash);
  }

  if (cmd === "send-ada") {
    const [recipient, adaRaw = "100"] = args;
    const expectedPrefix = env.network === "mainnet" ? "addr1" : "addr_test1";
    if (!recipient || !recipient.startsWith(expectedPrefix)) {
      throw new Error(`Invalid recipient address for ${env.network}: expected ${expectedPrefix}...`);
    }
    const ada = Number(adaRaw);
    if (!Number.isFinite(ada) || ada < 2) {
      throw new Error(`Invalid ADA amount "${adaRaw}": must be a number >= 2`);
    }
    const lovelace = BigInt(Math.round(ada * 1_000_000));
    const built = await new TxBuilder({ network, provider }).build(
      [output({ address: recipient, value: { lovelace } })],
      { payer: wallet },
    );
    await built.sign();
    await built.submit();
    console.log("Sent", ada, "ADA to", recipient);
    console.log("  txHash:", built.txHash);
    if (env.network === "preprod") {
      console.log(`  explorer: https://preprod.cardanoscan.io/transaction/${built.txHash}`);
    }
    await waitForTx(provider, built.txHash);
    console.log("Confirmed tx:", built.txHash);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
