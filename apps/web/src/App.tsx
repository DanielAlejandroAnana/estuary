import { useCallback, useEffect, useState } from "react";
import type {
  ActionKindDto,
  EngineStatusDto,
  NetworkStatusDto,
  WalletAssociationDto,
} from "@estuary/shared";

import {
  connectAndAssociateWallet,
  type ConnectedWalletSession,
  detectInstalledWallets,
  type DetectedWallet,
  verifyConnectedWalletOwnership,
  WALLET_STORAGE_KEY,
} from "./cip30.js";

const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

type PoolRow = {
  id: string;
  dexName: string;
  poolId: string;
  assetA: string;
  assetB: string;
  reserveA: string;
  reserveB: string;
  feeBps: number;
  batcherFeeLovelace: string;
};

type IntentRow = {
  intentId: string;
  actionKind: ActionKindDto;
  inputAsset: string;
  inputAmount: string;
  targetAsset: string;
  minOutputAmount: string;
  status: string;
  utxoRef: string;
};

type QuoteResult = {
  expectedOut: string;
  minOutputAmount: string;
  estimatedProtocolFee: string;
  totalBatcherFeeLovelace: string;
  legs: { poolId: string; dexName: string; amountIn: string; amountOut: string }[];
};

type ArbRow = {
  buyDex: string;
  sellDex: string;
  optimalAmountIn: string;
  netProfit: string;
  totalFeesLovelace: string;
};

function fmtAda(lovelace: string): string {
  const n = BigInt(lovelace || "0");
  const whole = n / 1_000_000n;
  const frac = ((n < 0n ? -n : n) % 1_000_000n).toString().padStart(6, "0").slice(0, 2);
  return `${whole}.${frac}`;
}

function shortAddr(addr: string): string {
  if (addr.length <= 20) return addr;
  return `${addr.slice(0, 12)}…${addr.slice(-8)}`;
}

export function App() {
  const [tab, setTab] = useState<"composer" | "pools" | "engine" | "wallet">("composer");
  const [installedWallets, setInstalledWallets] = useState<DetectedWallet[]>([]);
  const [walletSession, setWalletSession] = useState<ConnectedWalletSession | null>(null);
  const [mockWalletAddr, setMockWalletAddr] = useState<string>("addr_test1_devnet_wallet");
  const [associatedWallets, setAssociatedWallets] = useState<WalletAssociationDto[]>([]);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatusDto | null>(null);
  const [message, setMessage] = useState<string>("");

  // Composer (#2) state
  const [actionKind, setActionKind] = useState<ActionKindDto>("StopLossRepay");
  const [amountAda, setAmountAda] = useState<string>("50");
  const [targetAsset, setTargetAsset] = useState<string>("usdm");
  const [slippageBps, setSlippageBps] = useState<string>("50");
  const [triggerPrice, setTriggerPrice] = useState<string>("0.55");
  const [quote, setQuote] = useState<QuoteResult | null>(null);
  const [intents, setIntents] = useState<IntentRow[]>([]);

  // Pools & Engine (#8) state
  const [pools, setPools] = useState<PoolRow[]>([]);
  const [engineStatus, setEngineStatus] = useState<EngineStatusDto | null>(null);
  const [arbs, setArbs] = useState<ArbRow[]>([]);

  const activeAddress = walletSession?.association.bech32Address ?? mockWalletAddr;

  const refreshAll = useCallback(async () => {
    try {
      const [pRes, iRes, sRes, aRes, nRes, wRes] = await Promise.all([
        fetch(`${API_BASE}/api/v1/pools`),
        fetch(`${API_BASE}/api/v1/intents`),
        fetch(`${API_BASE}/api/v1/engine/status`),
        fetch(`${API_BASE}/api/v1/engine/opportunities?baseAsset=lovelace&quoteAsset=usdm`),
        fetch(`${API_BASE}/api/v1/network/status`),
        fetch(`${API_BASE}/api/v1/wallets`),
      ]);
      if (pRes.ok) setPools(await pRes.json());
      if (iRes.ok) setIntents(await iRes.json());
      if (sRes.ok) setEngineStatus(await sRes.json());
      if (aRes.ok) setArbs(await aRes.json());
      if (nRes.ok) setNetworkStatus(await nRes.json());
      if (wRes.ok) setAssociatedWallets(await wRes.json());
    } catch {
      setMessage("API unreachable — start apps/api (`just -f apps/api/Justfile dev`)");
    }
  }, []);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  // Detect CIP-30 extensions (Lace may inject slightly after initial paint) & auto-reconnect.
  useEffect(() => {
    let cancelled = false;
    const scanAndReconnect = async () => {
      const found = detectInstalledWallets();
      if (!cancelled) setInstalledWallets(found);

      let savedId: string | null = null;
      try {
        savedId = localStorage.getItem(WALLET_STORAGE_KEY);
      } catch {
        savedId = null;
      }
      if (savedId && !walletSession) {
        const match = found.find((w) => w.id === savedId);
        if (match && (await match.provider.isEnabled().catch(() => false))) {
          try {
            const session = await connectAndAssociateWallet(savedId, API_BASE, {
              verifyOwnership: false,
            });
            if (!cancelled) {
              setWalletSession(session);
              await refreshAll();
            }
          } catch {
            // Leave disconnected if wallet locked
          }
        }
      }
    };

    scanAndReconnect();
    const timer = setTimeout(scanAndReconnect, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [refreshAll, walletSession]);

  const handleConnectWallet = async (walletId: string) => {
    try {
      const session = await connectAndAssociateWallet(walletId, API_BASE, {
        verifyOwnership: true,
      });
      setWalletSession(session);
      setMessage(
        session.association.verified
          ? `Associated & CIP-8 verified ${session.association.walletName} (${shortAddr(session.association.bech32Address)}).`
          : `Connected ${session.association.walletName} (${shortAddr(session.association.bech32Address)}). Click "Verify in Lace" to sign CIP-8 proof.`,
      );
      await refreshAll();
    } catch (err) {
      setMessage(`Wallet association failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleVerifyInLace = async () => {
    if (!walletSession) return;
    try {
      const updated = await verifyConnectedWalletOwnership(walletSession, API_BASE);
      setWalletSession({ ...walletSession, association: updated });
      setMessage(`CIP-8 ownership signature verified for ${shortAddr(updated.bech32Address)}.`);
      await refreshAll();
    } catch (err) {
      setMessage(`CIP-8 verification cancelled or failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDisconnect = async () => {
    if (walletSession) {
      await fetch(
        `${API_BASE}/api/v1/wallets/${encodeURIComponent(walletSession.association.bech32Address)}`,
        { method: "DELETE" },
      ).catch(() => {});
      setWalletSession(null);
    }
    try {
      localStorage.removeItem(WALLET_STORAGE_KEY);
    } catch {
      // ignore
    }
    setMockWalletAddr("addr_test1_devnet_wallet");
    setMessage("Wallet disconnected and dissociated.");
    await refreshAll();
  };

  const fetchQuote = async () => {
    const lovelace = (BigInt(Math.max(1, Math.floor(Number(amountAda) || 1))) * 1_000_000n).toString();
    const res = await fetch(
      `${API_BASE}/api/v1/intents/quote?inputAsset=lovelace&targetAsset=${targetAsset}&inputAmount=${lovelace}&slippageBps=${slippageBps}`,
    );
    if (!res.ok) {
      setMessage("Quote failed — check pool liquidity.");
      return;
    }
    const data: QuoteResult = await res.json();
    setQuote(data);
    setMessage(`Multi-DEX route quoted across ${data.legs.length} leg(s).`);
  };

  const submitIntent = async () => {
    const lovelace = (BigInt(Math.max(1, Math.floor(Number(amountAda) || 1))) * 1_000_000n).toString();
    const minOut = quote?.minOutputAmount ?? "1000000";
    const trigger =
      actionKind === "StopLossRepay"
        ? {
            kind: "PriceBelow" as const,
            oracleNftUnit: "oracle_ada_usd",
            triggerPriceNum: String(Math.round((Number(triggerPrice) || 0.55) * 100)),
            triggerPriceDenom: "100",
          }
        : { kind: "Immediate" as const };

    const res = await fetch(`${API_BASE}/api/v1/intents/tx/build`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        walletAddress: activeAddress,
        actionKind,
        inputAsset: "lovelace",
        inputAmount: lovelace,
        targetAsset,
        minOutputAmount: minOut,
        trigger,
        maxSolverFeeLovelace: "2000000",
      }),
    });
    const body = await res.json();
    if (!res.ok) {
      setMessage(`Intent build failed: ${body.message ?? res.status}`);
      return;
    }

    if (walletSession && networkStatus && networkStatus.mode !== "demo") {
      try {
        const signedCbor = await walletSession.api.signTx(body.unsignedCbor, true);
        await fetch(`${API_BASE}/api/v1/tx/submit`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            txHash: body.txHash,
            signedCbor,
            walletAddress: activeAddress,
          }),
        });
      } catch (err) {
        setMessage(`Built intent, wallet signing skipped/cancelled: ${String(err)}`);
        await refreshAll();
        return;
      }
    }

    setMessage(
      `Created single-signature ${actionKind} intent for ${shortAddr(activeAddress)} (tx: ${body.txHash.slice(0, 14)}…).`,
    );
    await refreshAll();
  };

  const cancelIntent = async (intentId: string) => {
    await fetch(`${API_BASE}/api/v1/intents/${intentId}/cancel`, {
      method: "POST",
      headers: { "Idempotency-Key": crypto.randomUUID() },
    });
    setMessage(`Cancelled intent ${intentId.slice(0, 8)} (pause-exempt exit).`);
    await refreshAll();
  };

  const runEngineTick = async () => {
    const res = await fetch(`${API_BASE}/api/v1/engine/tick`, { method: "POST" });
    const data = await res.json();
    setMessage(
      data.haltedReason
        ? `Engine halted: ${data.haltedReason}`
        : `Engine tick executed ${data.executedIntents.length} intent(s) and ${data.executedArbs.length} arb(s).`,
    );
    await refreshAll();
  };

  const toggleKillSwitch = async () => {
    const next = !(engineStatus?.operatorKillSwitch ?? false);
    await fetch(`${API_BASE}/api/v1/engine/kill-switch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: next }),
    });
    await refreshAll();
  };

  const laceWallet = installedWallets.find((w) => w.id === "lace");
  const otherWallets = installedWallets.filter((w) => w.id !== "lace");

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <h1>Estuary</h1>
          <span>Phase 1 + Phase 3 Preprod · Lace CIP-30 + Smart Actions (#2) + Engine (#8)</span>
        </div>
        <div className="wallet-bar">
          {networkStatus && (
            <span className={`pill ${networkStatus.reachable ? "ok" : "warn"}`}>
              {networkStatus.mode} ({networkStatus.cardanoNetwork})
            </span>
          )}

          {walletSession ? (
            <>
              <span
                className="pill mono"
                title="Click to copy full Bech32 address"
                style={{ cursor: "pointer" }}
                onClick={() => {
                  navigator.clipboard?.writeText(walletSession.association.bech32Address);
                  setMessage("Copied associated Bech32 address.");
                }}
              >
                {walletSession.association.walletName}: {shortAddr(walletSession.association.bech32Address)} ·{" "}
                {fmtAda(walletSession.association.balanceLovelace)} tADA
              </span>
              <span className={`pill ${walletSession.association.verified ? "ok" : "warn"}`}>
                {walletSession.association.verified ? "CIP-8 Verified" : "Unverified"}
              </span>
              {!walletSession.association.verified && (
                <button className="btn sm secondary" onClick={handleVerifyInLace}>
                  Verify in Lace
                </button>
              )}
              <button className="btn sm danger" onClick={handleDisconnect}>
                Disconnect
              </button>
            </>
          ) : (
            <>
              {laceWallet ? (
                <button className="btn" onClick={() => handleConnectWallet("lace")}>
                  {laceWallet.icon && <img className="wallet-icon" src={laceWallet.icon} alt="" />}
                  Connect Lace
                </button>
              ) : (
                <button
                  className="btn secondary"
                  onClick={() => {
                    const found = detectInstalledWallets();
                    setInstalledWallets(found);
                    if (found[0]) handleConnectWallet(found[0].id);
                    else
                      setMessage(
                        "No CIP-30 extension detected in this browser — install/unlock Lace or use Devnet Mock Wallet.",
                      );
                  }}
                >
                  Scan Lace / CIP-30
                </button>
              )}
              {otherWallets.map((w) => (
                <button key={w.id} className="btn secondary sm" onClick={() => handleConnectWallet(w.id)}>
                  Connect {w.name}
                </button>
              ))}
              <span className="pill">Devnet Mock: {shortAddr(mockWalletAddr)}</span>
            </>
          )}
        </div>
      </header>

      {walletSession?.association.networkMismatch && (
        <div className="banner-danger">
          <strong>Wrong Network Detected in {walletSession.association.walletName}:</strong> wallet is on{" "}
          <code>networkId = {walletSession.association.networkId} (Mainnet)</code>, but Estuary expects{" "}
          <code>networkId = {walletSession.association.expectedNetworkId} ({networkStatus?.cardanoNetwork ?? "preprod"})</code>.
          Open Lace → Settings → Network → switch to <strong>Preprod</strong>, then reconnect.
        </div>
      )}

      <nav className="tabs">
        <button className={`tab ${tab === "composer" ? "active" : ""}`} onClick={() => setTab("composer")}>
          Smart Actions (#2)
        </button>
        <button className={`tab ${tab === "pools" ? "active" : ""}`} onClick={() => setTab("pools")}>
          Multi-DEX Pools
        </button>
        <button className={`tab ${tab === "engine" ? "active" : ""}`} onClick={() => setTab("engine")}>
          Execution Engine (#8)
        </button>
        <button className={`tab ${tab === "wallet" ? "active" : ""}`} onClick={() => setTab("wallet")}>
          Wallet &amp; Preprod (Phase 3)
        </button>
      </nav>

      {message && <div className="notice">{message}</div>}

      {tab === "composer" && (
        <div className="grid" style={{ marginTop: 16 }}>
          <section className="card">
            <h2>One-Click Smart Action Composer</h2>
            <div className="field">
              <label>Action</label>
              <select value={actionKind} onChange={(e) => setActionKind(e.target.value as ActionKindDto)}>
                <option value="StopLossRepay">Auto Stop-Loss / Repay</option>
                <option value="CollateralSwap">Collateral Swap</option>
                <option value="Refinance">Loan Refinance</option>
                <option value="ComposedSwap">Composed Multi-DEX Swap</option>
              </select>
            </div>
            <div className="field">
              <label>Input Amount (ADA)</label>
              <input value={amountAda} onChange={(e) => setAmountAda(e.target.value)} />
            </div>
            <div className="field">
              <label>Target Asset</label>
              <select value={targetAsset} onChange={(e) => setTargetAsset(e.target.value)}>
                <option value="usdm">USDM</option>
                <option value="djed">DJED</option>
              </select>
            </div>
            <div className="field">
              <label>Max Slippage (bps)</label>
              <input value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} />
            </div>
            {actionKind === "StopLossRepay" && (
              <div className="field">
                <label>Stop-Loss Trigger Price (ADA/USD ≤)</label>
                <input value={triggerPrice} onChange={(e) => setTriggerPrice(e.target.value)} />
              </div>
            )}
            <div className="row">
              <button className="btn secondary" onClick={fetchQuote}>
                Preview Route Quote
              </button>
              <button className="btn" onClick={submitIntent}>
                Sign Intent UTxO
              </button>
            </div>
            {quote && (
              <div className="notice">
                <div>Expected Out: <strong>{fmtAda(quote.expectedOut)} {targetAsset.toUpperCase()}</strong></div>
                <div>Min Output Floor: <strong>{fmtAda(quote.minOutputAmount)}</strong></div>
                <div>Protocol Fee (0.20%): {fmtAda(quote.estimatedProtocolFee)}</div>
                <div>Route: {quote.legs.map((l) => `${l.dexName} (${fmtAda(l.amountIn)} ADA)`).join(" + ")}</div>
              </div>
            )}
          </section>

          <section className="card">
            <h2>Active &amp; Historical Intents</h2>
            <table>
              <thead>
                <tr>
                  <th>Action</th>
                  <th>Input</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {intents.length === 0 && (
                  <tr>
                    <td colSpan={4} style={{ color: "var(--muted)" }}>
                      No intents yet — create one on the left.
                    </td>
                  </tr>
                )}
                {intents.map((i) => (
                  <tr key={i.intentId}>
                    <td>{i.actionKind}</td>
                    <td className="mono">{fmtAda(i.inputAmount)} ADA</td>
                    <td>
                      <span className={`pill ${i.status === "EXECUTED" ? "ok" : i.status === "OPEN" ? "warn" : ""}`}>
                        {i.status}
                      </span>
                    </td>
                    <td>
                      {i.status === "OPEN" && (
                        <button className="btn secondary sm" onClick={() => cancelIntent(i.intentId)}>
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}

      {tab === "pools" && (
        <section className="card" style={{ marginTop: 16 }}>
          <h2>Indexed Multi-DEX Liquidity Pools</h2>
          <table>
            <thead>
              <tr>
                <th>DEX</th>
                <th>Pair</th>
                <th>Reserve A</th>
                <th>Reserve B</th>
                <th>Fee</th>
                <th>Batcher Fee</th>
              </tr>
            </thead>
            <tbody>
              {pools.map((p) => (
                <tr key={p.id}>
                  <td><span className="pill">{p.dexName}</span></td>
                  <td className="mono">{p.assetA === "lovelace" ? "ADA" : p.assetA} / {p.assetB.toUpperCase()}</td>
                  <td className="mono">{fmtAda(p.reserveA)}</td>
                  <td className="mono">{fmtAda(p.reserveB)}</td>
                  <td>{(p.feeBps / 100).toFixed(2)}%</td>
                  <td className="mono">{fmtAda(p.batcherFeeLovelace)} ADA</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {tab === "engine" && (
        <div className="grid" style={{ marginTop: 16 }}>
          <section className="card">
            <h2>Execution Engine (#8) Health</h2>
            {engineStatus && (
              <div style={{ display: "grid", gap: 8, marginBottom: 14 }}>
                <div className="row">
                  <span>Settings Pause</span>
                  <span className={`pill ${engineStatus.pausedBySettings ? "bad" : "ok"}`}>
                    {engineStatus.pausedBySettings ? "PAUSED" : "LIVE"}
                  </span>
                </div>
                <div className="row">
                  <span>Operator Kill Switch</span>
                  <span className={`pill ${engineStatus.operatorKillSwitch ? "bad" : "ok"}`}>
                    {engineStatus.operatorKillSwitch ? "ACTIVE" : "OFF"}
                  </span>
                </div>
                <div className="row">
                  <span>Circuit Breaker</span>
                  <span className={`pill ${engineStatus.circuitBreakerTripped ? "bad" : "ok"}`}>
                    {engineStatus.consecutiveFailures}/{engineStatus.maxConsecutiveFailures} failures
                  </span>
                </div>
                <div className="row">
                  <span>Realized Solver Net PnL</span>
                  <strong className="mono">{fmtAda(engineStatus.totalNetPnlLovelace)} ADA</strong>
                </div>
              </div>
            )}
            <div className="row">
              <button className="btn" onClick={runEngineTick}>
                Run Solver + Arb Tick
              </button>
              <button className="btn danger" onClick={toggleKillSwitch}>
                {engineStatus?.operatorKillSwitch ? "Disable Kill Switch" : "Kill Switch"}
              </button>
            </div>
          </section>

          <section className="card">
            <h2>Live Cross-DEX Arb Scanner</h2>
            <table>
              <thead>
                <tr>
                  <th>Buy → Sell</th>
                  <th>Optimal In</th>
                  <th>Net Profit</th>
                </tr>
              </thead>
              <tbody>
                {arbs.length === 0 && (
                  <tr>
                    <td colSpan={3} style={{ color: "var(--muted)" }}>
                      No spreads above min-profit threshold.
                    </td>
                  </tr>
                )}
                {arbs.map((a, idx) => (
                  <tr key={idx}>
                    <td>{a.buyDex} → {a.sellDex}</td>
                    <td className="mono">{fmtAda(a.optimalAmountIn)} ADA</td>
                    <td className="mono" style={{ color: "var(--accent-2)" }}>
                      +{fmtAda(a.netProfit)} ADA
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}

      {tab === "wallet" && (
        <div className="grid" style={{ marginTop: 16 }}>
          <section className="card">
            <h2>Phase 3 Preprod Readiness</h2>
            {networkStatus ? (
              <div className="checklist">
                <div className="row">
                  <span>Plutus v3 Blueprint (`blueprint/plutus.json`)</span>
                  <span className={`pill ${networkStatus.blueprintReady ? "ok" : "bad"}`}>
                    {networkStatus.blueprintReady ? "READY" : "MISSING"}
                  </span>
                </div>
                <div className="row">
                  <span>Provider Mode &amp; Target Network</span>
                  <span className="pill">{networkStatus.mode} · {networkStatus.cardanoNetwork}</span>
                </div>
                <div className="row">
                  <span>Chain Endpoint Connectivity</span>
                  <span className={`pill ${networkStatus.reachable ? "ok" : "warn"}`}>
                    {networkStatus.reachable
                      ? `LIVE (slot ${networkStatus.latestBlock?.slot ?? 0})`
                      : networkStatus.httpStatus
                        ? `HTTP ${networkStatus.httpStatus}`
                        : "OFFLINE / DEMO"}
                  </span>
                </div>
                <div className="row">
                  <span>EstuarySettings Deployed (`off-chain/settings.json`)</span>
                  <span className={`pill ${networkStatus.settingsDeployed ? "ok" : "warn"}`}>
                    {networkStatus.settingsDeployed ? "DEPLOYED" : "PENDING (`just settings-init`)"}
                  </span>
                </div>
                <div className="row">
                  <span>Lace Preprod Wallet Associated</span>
                  <span
                    className={`pill ${
                      walletSession && !walletSession.association.networkMismatch ? "ok" : "warn"
                    }`}
                  >
                    {walletSession
                      ? walletSession.association.networkMismatch
                        ? "WRONG NETWORK"
                        : walletSession.association.verified
                          ? "VERIFIED"
                          : "CONNECTED"
                      : "NOT CONNECTED"}
                  </span>
                </div>
                <div className="notice">{networkStatus.diagnostic}</div>
              </div>
            ) : (
              <div className="notice">Loading network status…</div>
            )}
          </section>

          <section className="card">
            <h2>Associated Wallets ({associatedWallets.length})</h2>
            <table>
              <thead>
                <tr>
                  <th>Wallet</th>
                  <th>Address</th>
                  <th>Balance</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {associatedWallets.length === 0 && (
                  <tr>
                    <td colSpan={4} style={{ color: "var(--muted)" }}>
                      No associated wallets yet — click Connect Lace above.
                    </td>
                  </tr>
                )}
                {associatedWallets.map((w) => (
                  <tr key={w.bech32Address}>
                    <td>{w.walletName}</td>
                    <td className="mono">{shortAddr(w.bech32Address)}</td>
                    <td className="mono">{fmtAda(w.balanceLovelace)} tADA</td>
                    <td>
                      <span className={`pill ${w.networkMismatch ? "bad" : w.verified ? "ok" : "warn"}`}>
                        {w.networkMismatch ? "Wrong Net" : w.verified ? "CIP-8 Verified" : "Connected"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}
    </div>
  );
}
