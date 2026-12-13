import {
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type {
  ActionKindDto,
  EngineStatusDto,
  FarmVaultDto,
  LoanDto,
  NetworkStatusDto,
  StakePositionDto,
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
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import {
  ACTION_OPTIONS,
  formatAda,
  formatAssetSymbol,
  formatDexName,
  formatFriendlyError,
  formatHealthFactor,
  formatLoanMode,
  formatLoanStatus,
  formatNetworkMode,
  formatOrderStatus,
  formatPayoutMode,
  formatStakeStatus,
  getActionOption,
  LOAN_PAIR_OPTIONS,
  type LoanPairKey,
  parseAdaToLovelace,
  parseSlippagePercentToBps,
  parseTriggerPrice,
  shortAddress,
  SLIPPAGE_PRESETS_PCT,
  TARGET_ASSET_OPTIONS,
} from "./vocabulary.js";

const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

type TabId = "actions" | "pools" | "loans" | "farms" | "automation" | "wallet";

const WORKSPACE_TABS: readonly { id: TabId; label: string; title: string }[] = [
  { id: "actions", label: "Actions", title: "Actions | Estuary" },
  { id: "pools", label: "Liquidity Pools", title: "Liquidity Pools | Estuary" },
  { id: "loans", label: "LP & P2P Loans (#3)", title: "LP & P2P Loans | Estuary" },
  { id: "farms", label: "Farms & Staking", title: "Farms & Staking | Estuary" },
  { id: "automation", label: "Automation", title: "Automation | Estuary" },
  { id: "wallet", label: "Wallet & Network", title: "Wallet & Network | Estuary" },
] as const;

const AMOUNT_PRESETS_ADA = ["5", "25", "100"] as const;
const LOAN_LP_PRESETS = ["25", "50", "100"] as const;
const LOAN_PRIN_PRESETS = ["10", "15", "25"] as const;
const STAKE_LP_PRESETS = ["10", "25", "100"] as const;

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
  quotedForSignature: string;
};

type StakePoolRow = {
  poolId: string;
  ticker: string;
  name: string;
  apyPct: string;
  marginPct: string;
  saturationPct: string;
};

type ArbRow = {
  buyDex: string;
  sellDex: string;
  optimalAmountIn: string;
  netProfit: string;
  totalFeesLovelace: string;
};

type LoanHealthRow = {
  loanId: string;
  utxoRef: string;
  poolId: string | null;
  healthFactorBps: number | null;
  underwater: boolean;
  collateralValue: string;
  debtValue: string;
  liqBonusBps?: number;
};

type StatusNotice = {
  tone: "info" | "ok" | "warn" | "bad";
  text: string;
  explorerUrl?: string | null;
};

type PendingConfirmation =
  | { kind: "cancel-order"; intent: IntentRow }
  | { kind: "cancel-loan"; loan: LoanDto }
  | { kind: "emergency-unstake"; position: StakePositionDto }
  | { kind: "toggle-pause"; nextPaused: boolean }
  | { kind: "disconnect-wallet"; walletName: string };

type FormErrors = {
  amountAda?: string;
  slippagePct?: string;
  triggerPrice?: string;
};

type LoanFormErrors = {
  loanLpInput?: string;
  loanPrincipalInput?: string;
};

type StakeFormErrors = {
  stakeLpAmount?: string;
};

export function App() {
  const [tab, setTab] = useState<TabId>("actions");
  const [installedWallets, setInstalledWallets] = useState<DetectedWallet[]>([]);
  const [walletSession, setWalletSession] = useState<ConnectedWalletSession | null>(null);
  const [practiceAddress, setPracticeAddress] = useState<string>("addr_test1_devnet_wallet");
  const [associatedWallets, setAssociatedWallets] = useState<WalletAssociationDto[]>([]);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatusDto | null>(null);
  const [notice, setNotice] = useState<StatusNotice | null>(null);
  const [copiedAddr, setCopiedAddr] = useState<boolean>(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);

  // Busy states to guarantee steady, single-flight async actions
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<PendingConfirmation | null>(null);

  // Action composer state
  const [actionKind, setActionKind] = useState<ActionKindDto>("ComposedSwap");
  const [amountAda, setAmountAda] = useState<string>("5");
  const [targetAsset, setTargetAsset] = useState<string>("lovelace");
  const [slippagePct, setSlippagePct] = useState<string>("0.5");
  const [triggerPrice, setTriggerPrice] = useState<string>("0.55");
  const [touched, setTouched] = useState<Record<keyof FormErrors, boolean>>({
    amountAda: false,
    slippagePct: false,
    triggerPrice: false,
  });
  const [errors, setErrors] = useState<FormErrors>({});
  const [formAnnouncement, setFormAnnouncement] = useState<string>("");
  const [quote, setQuote] = useState<QuoteResult | null>(null);
  const [intents, setIntents] = useState<IntentRow[]>([]);

  // Pools & Automation state
  const [pools, setPools] = useState<PoolRow[]>([]);
  const [engineStatus, setEngineStatus] = useState<EngineStatusDto | null>(null);
  const [arbs, setArbs] = useState<ArbRow[]>([]);
  const [loanLiquidations, setLoanLiquidations] = useState<LoanHealthRow[]>([]);

  // Phase 2: LP Loans (#3) & Integrated ESTUARY Farms + Staking state
  const [loans, setLoans] = useState<LoanDto[]>([]);
  const [farmVaults, setFarmVaults] = useState<FarmVaultDto[]>([]);
  const [stakePositions, setStakePositions] = useState<StakePositionDto[]>([]);
  const [stakePools, setStakePools] = useState<StakePoolRow[]>([]);
  const [selectedAdaPool, setSelectedAdaPool] = useState<string>("");
  const [loanPair, setLoanPair] = useState<LoanPairKey>("ADA/USDM");
  const [loanLpInput, setLoanLpInput] = useState<string>("50");
  const [loanPrincipalInput, setLoanPrincipalInput] = useState<string>("15");
  const [loanTouched, setLoanTouched] = useState<Record<keyof LoanFormErrors, boolean>>({
    loanLpInput: false,
    loanPrincipalInput: false,
  });
  const [loanErrors, setLoanErrors] = useState<LoanFormErrors>({});
  const [enrollFarmB2, setEnrollFarmB2] = useState<boolean>(true);
  const [stakeVaultId, setStakeVaultId] = useState<string>("vault-ada-usdm-immediate");
  const [stakeLpAmount, setStakeLpAmount] = useState<string>("25");
  const [stakeTouched, setStakeTouched] = useState<boolean>(false);
  const [stakeErrors, setStakeErrors] = useState<StakeFormErrors>({});

  // Refs for focus, scroll-fade fallback, and one-time wallet scan
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    actions: null,
    pools: null,
    loans: null,
    farms: null,
    automation: null,
    wallet: null,
  });
  const amountInputRef = useRef<HTMLInputElement | null>(null);
  const slippageInputRef = useRef<HTMLInputElement | null>(null);
  const triggerInputRef = useRef<HTMLInputElement | null>(null);
  const loanLpInputRef = useRef<HTMLInputElement | null>(null);
  const loanPrincipalInputRef = useRef<HTMLInputElement | null>(null);
  const stakeLpInputRef = useRef<HTMLInputElement | null>(null);
  const hasAutoReconnectedRef = useRef<boolean>(false);
  const announceTimerRef = useRef<number | null>(null);

  // Unique IDs for accessible labels, descriptions, and captions
  const amountId = useId();
  const amountHintId = useId();
  const amountErrId = useId();
  const slippageId = useId();
  const slippageHintId = useId();
  const slippageErrId = useId();
  const triggerId = useId();
  const triggerHintId = useId();
  const triggerErrId = useId();
  const loanLpId = useId();
  const loanLpHintId = useId();
  const loanLpErrId = useId();
  const loanPrinId = useId();
  const loanPrinHintId = useId();
  const loanPrinErrId = useId();
  const stakeVaultSelectId = useId();
  const stakeVaultHintId = useId();
  const stakeLpId = useId();
  const stakeLpHintId = useId();
  const stakeLpErrId = useId();
  const ordersCaptionId = useId();
  const poolsCaptionId = useId();
  const loansCaptionId = useId();
  const vaultsCaptionId = useId();
  const stakePoolsCaptionId = useId();
  const positionsCaptionId = useId();
  const arbsCaptionId = useId();
  const liquidationsCaptionId = useId();
  const walletsCaptionId = useId();

  const activeAddress = walletSession?.association.bech32Address ?? practiceAddress;
  const selectedAction = getActionOption(actionKind);
  const selectedTarget =
    TARGET_ASSET_OPTIONS.find((item) => item.value === targetAsset) ?? TARGET_ASSET_OPTIONS[0]!;
  const currentQuoteSignature = `${actionKind}|${amountAda.trim()}|${targetAsset}|${slippagePct.trim()}|${triggerPrice.trim()}`;
  const isQuoteStale = Boolean(quote && quote.quotedForSignature !== currentQuoteSignature);

  // Keep page <title> aligned with the active view
  useEffect(() => {
    const activeTabMeta = WORKSPACE_TABS.find((t) => t.id === tab);
    document.title = activeTabMeta ? activeTabMeta.title : "Estuary";
  }, [tab]);

  // Fallback for tab edge fade hints in browsers without scroll-driven animations
  useEffect(() => {
    const scroller = tablistRef.current;
    if (!scroller || typeof CSS === "undefined" || CSS.supports("animation-timeline", "scroll()")) {
      return;
    }
    const first = scroller.firstElementChild;
    const last = scroller.lastElementChild;
    if (!first || !last || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, intersectionRatio } of entries) {
          scroller.classList.toggle(
            target === first ? "more-start" : "more-end",
            intersectionRatio < 1,
          );
        }
      },
      { root: scroller, threshold: 1, rootMargin: "1px" },
    );
    observer.observe(first);
    observer.observe(last);
    return () => observer.disconnect();
  }, []);

  const refreshAll = useCallback(async (showSpinner = false) => {
    if (showSpinner) setBusyAction("refresh");
    try {
      const [pRes, iRes, sRes, aRes, liqRes, nRes, wRes, lRes, fvRes, spRes, apRes] = await Promise.all([
        fetch(`${API_BASE}/api/v1/pools`),
        fetch(`${API_BASE}/api/v1/intents`),
        fetch(`${API_BASE}/api/v1/engine/status`),
        fetch(`${API_BASE}/api/v1/engine/opportunities?baseAsset=lovelace&quoteAsset=usdm`),
        fetch(`${API_BASE}/api/v1/engine/liquidations`),
        fetch(`${API_BASE}/api/v1/network/status`),
        fetch(`${API_BASE}/api/v1/wallets`),
        fetch(`${API_BASE}/api/v1/loans`),
        fetch(`${API_BASE}/api/v1/staking/vaults`),
        fetch(`${API_BASE}/api/v1/staking/positions`),
        fetch(`${API_BASE}/api/v1/staking/pools`),
      ]);
      if (pRes.ok) setPools(await pRes.json());
      if (iRes.ok) setIntents(await iRes.json());
      if (sRes.ok) setEngineStatus(await sRes.json());
      if (aRes.ok) setArbs(await aRes.json());
      if (liqRes.ok) setLoanLiquidations(await liqRes.json());
      if (nRes.ok) setNetworkStatus(await nRes.json());
      if (wRes.ok) setAssociatedWallets(await wRes.json());
      if (lRes.ok) setLoans(await lRes.json());
      if (fvRes.ok) {
        const nextVaults = (await fvRes.json()) as FarmVaultDto[];
        setFarmVaults(nextVaults);
        if (nextVaults.length > 0) {
          setStakeVaultId((curr) =>
            nextVaults.some((v) => v.vaultId === curr) ? curr : nextVaults[0]!.vaultId,
          );
        }
      }
      if (spRes.ok) setStakePositions(await spRes.json());
      if (apRes.ok) setStakePools(await apRes.json());
      setLastSyncedAt(new Date());
    } catch {
      setNotice({
        tone: "warn",
        text: "Cannot reach the Estuary API right now. Start apps/api locally to load live pools and orders.",
      });
    } finally {
      if (showSpinner) setBusyAction(null);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Detect CIP-30 wallet extensions once on startup (with a short retry for late-injecting Lace)
  useEffect(() => {
    let cancelled = false;
    const scanAndReconnect = async () => {
      const found = detectInstalledWallets();
      if (!cancelled) setInstalledWallets(found);

      if (hasAutoReconnectedRef.current) return;
      let savedId: string | null = null;
      try {
        savedId = localStorage.getItem(WALLET_STORAGE_KEY);
      } catch {
        savedId = null;
      }
      if (!savedId) return;

      const match = found.find((w) => w.id === savedId);
      if (match && (await match.provider.isEnabled().catch(() => false))) {
        hasAutoReconnectedRef.current = true;
        try {
          const session = await connectAndAssociateWallet(savedId, API_BASE, {
            verifyOwnership: false,
          });
          if (!cancelled) {
            setWalletSession(session);
            await refreshAll();
          }
        } catch {
          hasAutoReconnectedRef.current = false;
        }
      }
    };

    void scanAndReconnect();
    const timer = window.setTimeout(() => void scanAndReconnect(), 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [refreshAll]);

  useEffect(() => {
    return () => {
      if (announceTimerRef.current !== null) {
        window.clearTimeout(announceTimerRef.current);
      }
    };
  }, []);

  const announceFieldError = (fieldLabel: string, errorMessage: string) => {
    if (announceTimerRef.current !== null) {
      window.clearTimeout(announceTimerRef.current);
    }
    setFormAnnouncement("");
    announceTimerRef.current = window.setTimeout(() => {
      setFormAnnouncement(`${fieldLabel}: Error: ${errorMessage}`);
    }, 350);
  };

  const validateField = (
    field: keyof FormErrors,
    nextValue: string,
    nextActionKind = actionKind,
  ): string | undefined => {
    if (field === "amountAda") {
      if (!nextValue.trim()) return "Enter an ADA amount of at least 2 ADA.";
      if (parseAdaToLovelace(nextValue, 2) === null) {
        return "Enter a valid number of 2 ADA or more (up to 6 decimal places).";
      }
      return undefined;
    }
    if (field === "slippagePct") {
      if (!nextValue.trim()) return "Enter a price tolerance between 0.05% and 15%.";
      if (parseSlippagePercentToBps(nextValue) === null) {
        return "Enter a percentage between 0.05% and 15% (for example, 0.5).";
      }
      return undefined;
    }
    if (field === "triggerPrice" && nextActionKind === "StopLossRepay") {
      if (!nextValue.trim()) return "Enter a USD price limit for Auto-Protect.";
      if (parseTriggerPrice(nextValue) === null) {
        return "Enter a valid price above 0 (for example, 0.55).";
      }
      return undefined;
    }
    return undefined;
  };

  const handleFieldBlur = (field: keyof FormErrors, label: string, value: string) => {
    setTouched((prev) => ({ ...prev, [field]: true }));
    const err = validateField(field, value);
    setErrors((prev) => ({ ...prev, [field]: err }));
    if (err) {
      announceFieldError(label, err);
    }
  };

  const handleAmountChange = (value: string) => {
    setAmountAda(value);
    if (touched.amountAda || errors.amountAda) {
      const err = validateField("amountAda", value);
      if (!err) setErrors((prev) => ({ ...prev, amountAda: undefined }));
    }
  };

  const handleSlippageChange = (value: string) => {
    setSlippagePct(value);
    if (touched.slippagePct || errors.slippagePct) {
      const err = validateField("slippagePct", value);
      if (!err) setErrors((prev) => ({ ...prev, slippagePct: undefined }));
    }
  };

  const handleTriggerChange = (value: string) => {
    setTriggerPrice(value);
    if (touched.triggerPrice || errors.triggerPrice) {
      const err = validateField("triggerPrice", value);
      if (!err) setErrors((prev) => ({ ...prev, triggerPrice: undefined }));
    }
  };

  const validateAllComposerFields = (): {
    lovelace: bigint;
    slippageBps: number;
    triggerUsd: number | null;
  } | null => {
    const amountErr = validateField("amountAda", amountAda);
    const slippageErr = validateField("slippagePct", slippagePct);
    const triggerErr = validateField("triggerPrice", triggerPrice);

    const nextErrors: FormErrors = {
      amountAda: amountErr,
      slippagePct: slippageErr,
      triggerPrice: triggerErr,
    };
    setTouched({ amountAda: true, slippagePct: true, triggerPrice: true });
    setErrors(nextErrors);

    if (amountErr) {
      amountInputRef.current?.focus();
      return null;
    }
    if (slippageErr) {
      slippageInputRef.current?.focus();
      return null;
    }
    if (triggerErr) {
      triggerInputRef.current?.focus();
      return null;
    }

    const lovelace = parseAdaToLovelace(amountAda, 2);
    const slippageBps = parseSlippagePercentToBps(slippagePct);
    const triggerUsd = actionKind === "StopLossRepay" ? parseTriggerPrice(triggerPrice) : null;
    if (lovelace === null || slippageBps === null) return null;
    return { lovelace, slippageBps, triggerUsd };
  };

  const selectTab = (nextTab: TabId, focusButton = false) => {
    setTab(nextTab);
    const button = tabButtonRefs.current[nextTab];
    if (button) {
      if (focusButton) button.focus();
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % WORKSPACE_TABS.length;
    else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + WORKSPACE_TABS.length) % WORKSPACE_TABS.length;
    } else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = WORKSPACE_TABS.length - 1;

    if (nextIndex !== null) {
      event.preventDefault();
      selectTab(WORKSPACE_TABS[nextIndex]!.id, true);
    }
  };

  const handleCopyAddress = async () => {
    if (!walletSession) return;
    try {
      await navigator.clipboard?.writeText(walletSession.association.bech32Address);
      setCopiedAddr(true);
      setNotice({
        tone: "ok",
        text: `Copied your ${walletSession.association.walletName} address to the clipboard.`,
      });
      window.setTimeout(() => setCopiedAddr(false), 2000);
    } catch {
      setNotice({
        tone: "warn",
        text: "Clipboard access was blocked by the browser. Copy your address from the Wallet & Network tab.",
      });
    }
  };

  const handleConnectWallet = async (walletId: string) => {
    setBusyAction(`connect-${walletId}`);
    try {
      const session = await connectAndAssociateWallet(walletId, API_BASE, {
        verifyOwnership: true,
      });
      hasAutoReconnectedRef.current = true;
      setWalletSession(session);
      setNotice({
        tone: "ok",
        text: session.association.verified
          ? `Connected and verified ${session.association.walletName} (${shortAddress(session.association.bech32Address)}).`
          : `Connected ${session.association.walletName} (${shortAddress(session.association.bech32Address)}). Choose "Verify ownership" whenever you are ready.`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({
        tone: "bad",
        text: `Could not connect wallet: ${formatFriendlyError(err, "Check that your browser wallet is unlocked and try again.")}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyOwnership = async () => {
    if (!walletSession) return;
    setBusyAction("verify");
    try {
      const updated = await verifyConnectedWalletOwnership(walletSession, API_BASE);
      setWalletSession({ ...walletSession, association: updated });
      setNotice({
        tone: "ok",
        text: `Wallet ownership verified for ${shortAddress(updated.bech32Address)}.`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({
        tone: "warn",
        text: formatFriendlyError(err, "Ownership verification did not complete."),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const performDisconnect = async () => {
    setBusyAction("disconnect");
    try {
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
        // ignore storage errors
      }
      hasAutoReconnectedRef.current = false;
      setPracticeAddress("addr_test1_devnet_wallet");
      setNotice({
        tone: "info",
        text: "Wallet disconnected. Switched back to your practice wallet.",
      });
      await refreshAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handlePreviewRoute = async () => {
    const validated = validateAllComposerFields();
    if (!validated) return;

    setBusyAction("quote");
    try {
      const { lovelace, slippageBps } = validated;
      if (targetAsset === "lovelace") {
        const minOut = (lovelace * BigInt(10_000 - slippageBps)) / 10_000n;
        const clampedMinOut = minOut < 1_500_000n ? 1_500_000n : minOut;
        const protocolFee = (clampedMinOut * 20n) / 10_000n;
        setQuote({
          expectedOut: lovelace.toString(),
          minOutputAmount: clampedMinOut.toString(),
          estimatedProtocolFee: protocolFee.toString(),
          totalBatcherFeeLovelace: "0",
          legs: [
            {
              poolId: "direct-preprod-escrow",
              dexName: "estuary-escrow",
              amountIn: lovelace.toString(),
              amountOut: lovelace.toString(),
            },
          ],
          quotedForSignature: currentQuoteSignature,
        });
        setNotice({
          tone: "ok",
          text: "Preview ready for a live Preprod tADA order (single wallet signature).",
        });
        return;
      }

      const res = await fetch(
        `${API_BASE}/api/v1/intents/quote?inputAsset=lovelace&targetAsset=${encodeURIComponent(targetAsset)}&inputAmount=${lovelace.toString()}&slippageBps=${slippageBps}`,
      );
      if (!res.ok) {
        setNotice({
          tone: "warn",
          text: "No quote is available for that pair right now. Check Liquidity Pools to see active reserves.",
        });
        return;
      }
      const data = (await res.json()) as Omit<QuoteResult, "quotedForSignature">;
      setQuote({ ...data, quotedForSignature: currentQuoteSignature });
      setNotice({
        tone: "ok",
        text: `Best route found across ${data.legs.length} ${data.legs.length === 1 ? "pool" : "pools"}.`,
      });
    } catch (err) {
      setNotice({
        tone: "bad",
        text: `Could not fetch a route preview: ${formatFriendlyError(err, "Check that the Estuary API is running.")}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSubmitOrder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyAction === "submit") return;

    const validated = validateAllComposerFields();
    if (!validated) return;

    setBusyAction("submit");
    try {
      const { lovelace, slippageBps, triggerUsd } = validated;
      const defaultMin = (lovelace * BigInt(10_000 - slippageBps)) / 10_000n;
      const minOut =
        !isQuoteStale && quote?.minOutputAmount
          ? quote.minOutputAmount
          : (defaultMin < 1_500_000n ? 1_500_000n : defaultMin).toString();

      const trigger =
        actionKind === "StopLossRepay"
          ? {
              kind: "PriceBelow" as const,
              oracleNftUnit: "oracle_ada_usd",
              triggerPriceNum: String(Math.round((triggerUsd ?? 0.55) * 100)),
              triggerPriceDenom: "100",
            }
          : { kind: "Immediate" as const };

      const utxos = walletSession
        ? await walletSession.api.getUtxos?.().catch(() => undefined)
        : undefined;

      const res = await fetch(`${API_BASE}/api/v1/intents/tx/build`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          walletAddress: activeAddress,
          utxos: utxos ?? undefined,
          actionKind,
          inputAsset: "lovelace",
          inputAmount: lovelace.toString(),
          targetAsset,
          minOutputAmount: minOut,
          trigger,
          maxSolverFeeLovelace: "2000000",
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setNotice({
          tone: "bad",
          text: `Could not prepare your ${selectedAction.label} order: ${body.message ?? `HTTP ${res.status}`}.`,
        });
        return;
      }

      if (body.mode === "cardano" && walletSession) {
        try {
          const witnessSetCbor = await walletSession.api.signTx(body.unsignedCbor, true);
          const subRes = await fetch(`${API_BASE}/api/v1/tx/submit`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": crypto.randomUUID(),
            },
            body: JSON.stringify({
              txHash: body.txHash,
              unsignedCbor: body.unsignedCbor,
              witnessSetCbor,
              walletAddress: activeAddress,
            }),
          });
          const subBody = await subRes.json();
          if (subBody.submittedOnChain) {
            setNotice({
              tone: "ok",
              text: `${selectedAction.label} order submitted to Cardano Preprod.`,
              explorerUrl: subBody.explorerUrl ?? null,
            });
          } else {
            setNotice({
              tone: "warn",
              text: `Order signed (${String(body.txHash).slice(0, 12)}…), awaiting network confirmation: ${subBody.submitError ?? "pending"}.`,
            });
          }
          await refreshAll();
          return;
        } catch (err) {
          setNotice({
            tone: "warn",
            text: formatFriendlyError(err, "Transaction signing was cancelled in your wallet."),
          });
          await refreshAll();
          return;
        }
      }

      setNotice({
        tone: "ok",
        text: body.modeReason
          ? `Created practice ${selectedAction.label} order (${body.modeReason}).`
          : `Created ${selectedAction.label} order for ${shortAddress(activeAddress)}.`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({
        tone: "bad",
        text: `Order submission failed: ${formatFriendlyError(err, "Please check your connection and try again.")}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const performCancelOrder = async (intent: IntentRow) => {
    setBusyAction(`cancel-${intent.intentId}`);
    try {
      let explorerUrl: string | null = null;
      if (walletSession && networkStatus && networkStatus.mode !== "demo") {
        const utxos = await walletSession.api.getUtxos?.().catch(() => undefined);
        const buildRes = await fetch(
          `${API_BASE}/api/v1/intents/${encodeURIComponent(intent.intentId)}/cancel/tx/build`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": crypto.randomUUID(),
            },
            body: JSON.stringify({ walletAddress: activeAddress, utxos: utxos ?? undefined }),
          },
        );
        const buildBody = await buildRes.json();
        if (!buildRes.ok) {
          setNotice({
            tone: "bad",
            text: `Could not prepare cancellation: ${buildBody.message ?? `HTTP ${buildRes.status}`}.`,
          });
          return;
        }
        if (buildBody.mode === "cardano") {
          try {
            const witnessSetCbor = await walletSession.api.signTx(buildBody.unsignedCbor, true);
            const subRes = await fetch(`${API_BASE}/api/v1/tx/submit`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": crypto.randomUUID(),
              },
              body: JSON.stringify({
                txHash: buildBody.txHash,
                unsignedCbor: buildBody.unsignedCbor,
                witnessSetCbor,
                walletAddress: activeAddress,
              }),
            });
            const subBody = await subRes.json();
            if (subBody.explorerUrl) explorerUrl = subBody.explorerUrl;
          } catch (err) {
            setNotice({
              tone: "warn",
              text: formatFriendlyError(err, "Cancellation was not signed in your wallet."),
            });
            return;
          }
        }
      }

      const cancelRes = await fetch(
        `${API_BASE}/api/v1/intents/${encodeURIComponent(intent.intentId)}/cancel`,
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        },
      );
      if (!cancelRes.ok) {
        setNotice({
          tone: "bad",
          text: `Could not cancel order (HTTP ${cancelRes.status}).`,
        });
        return;
      }

      setNotice({
        tone: "ok",
        text: `Cancelled ${getActionOption(intent.actionKind).label} order (${formatAda(intent.inputAmount)} ADA). Your funds stay under your control even when automation is paused.`,
        explorerUrl,
      });
      await refreshAll();
    } catch (err) {
      setNotice({
        tone: "bad",
        text: `Cancellation failed: ${formatFriendlyError(err, "Please try again.")}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunAutomationCycle = async () => {
    setBusyAction("engine-tick");
    try {
      const res = await fetch(`${API_BASE}/api/v1/engine/tick`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setNotice({
          tone: "bad",
          text: `Automation check failed: ${data.message ?? `HTTP ${res.status}`}.`,
        });
        return;
      }
      const liqCount = Array.isArray(data.executedLiquidations)
        ? data.executedLiquidations.length
        : 0;
      setNotice({
        tone: data.haltedReason ? "warn" : "ok",
        text: data.haltedReason
          ? `Automation is paused: ${data.haltedReason}.`
          : `Automation check complete — fulfilled ${data.executedIntents.length} pending ${data.executedIntents.length === 1 ? "order" : "orders"}, ${data.executedArbs.length} price ${data.executedArbs.length === 1 ? "rebalance" : "rebalances"}, and ${liqCount} LP-loan ${liqCount === 1 ? "liquidation" : "liquidations"}.`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({
        tone: "bad",
        text: `Automation check failed: ${formatFriendlyError(err, "Please check the API service.")}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const performToggleEmergencyPause = async (nextPaused: boolean) => {
    setBusyAction("kill-switch");
    try {
      const res = await fetch(`${API_BASE}/api/v1/engine/kill-switch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: nextPaused }),
      });
      if (!res.ok) {
        setNotice({
          tone: "bad",
          text: `Could not update Emergency Pause (HTTP ${res.status}).`,
        });
        return;
      }
      setNotice({
        tone: nextPaused ? "warn" : "ok",
        text: nextPaused
          ? "Emergency Pause is now ON. Automated execution is halted; users can still cancel open orders."
          : "Emergency Pause is now OFF. Automated fulfillment can resume normally.",
      });
      await refreshAll();
    } catch (err) {
      setNotice({
        tone: "bad",
        text: `Could not update Emergency Pause: ${formatFriendlyError(err, "Please try again.")}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  // Phase 2: LP Loans (#3) + Option B2 Farm + Staking validation & actions
  const validateLoanField = (
    field: keyof LoanFormErrors,
    nextValue: string,
  ): string | undefined => {
    if (!nextValue.trim()) {
      return field === "loanLpInput"
        ? "Enter an LP token collateral amount of at least 1 LP."
        : "Enter a borrow principal amount of at least 1 USDM.";
    }
    if (parseAdaToLovelace(nextValue, 1) === null) {
      return "Enter a valid number of 1 or more (up to 6 decimal places).";
    }
    return undefined;
  };

  const handleLoanFieldBlur = (field: keyof LoanFormErrors, label: string, value: string) => {
    setLoanTouched((prev) => ({ ...prev, [field]: true }));
    const err = validateLoanField(field, value);
    setLoanErrors((prev) => ({ ...prev, [field]: err }));
    if (err) announceFieldError(label, err);
  };

  const handleLoanLpChange = (value: string) => {
    setLoanLpInput(value);
    if (loanTouched.loanLpInput || loanErrors.loanLpInput) {
      const err = validateLoanField("loanLpInput", value);
      if (!err) setLoanErrors((prev) => ({ ...prev, loanLpInput: undefined }));
    }
  };

  const handleLoanPrincipalChange = (value: string) => {
    setLoanPrincipalInput(value);
    if (loanTouched.loanPrincipalInput || loanErrors.loanPrincipalInput) {
      const err = validateLoanField("loanPrincipalInput", value);
      if (!err) setLoanErrors((prev) => ({ ...prev, loanPrincipalInput: undefined }));
    }
  };

  const validateStakeLpField = (nextValue: string): string | undefined => {
    if (!nextValue.trim()) return "Enter an LP token amount of at least 1 LP.";
    if (parseAdaToLovelace(nextValue, 1) === null) {
      return "Enter a valid number of 1 or more (up to 6 decimal places).";
    }
    return undefined;
  };

  const handleStakeLpBlur = (value: string) => {
    setStakeTouched(true);
    const err = validateStakeLpField(value);
    setStakeErrors({ stakeLpAmount: err });
    if (err) announceFieldError("LP Tokens to Stake", err);
  };

  const handleStakeLpChange = (value: string) => {
    setStakeLpAmount(value);
    if (stakeTouched || stakeErrors.stakeLpAmount) {
      const err = validateStakeLpField(value);
      if (!err) setStakeErrors({});
    }
  };

  const handleRequestLpLoan = async (event: FormEvent) => {
    event.preventDefault();
    if (busyAction === "loan-request") return;

    const lpErr = validateLoanField("loanLpInput", loanLpInput);
    const prinErr = validateLoanField("loanPrincipalInput", loanPrincipalInput);
    setLoanTouched({ loanLpInput: true, loanPrincipalInput: true });
    setLoanErrors({ loanLpInput: lpErr, loanPrincipalInput: prinErr });

    if (lpErr) {
      announceFieldError("LP Collateral Amount", lpErr);
      loanLpInputRef.current?.focus();
      return;
    }
    if (prinErr) {
      announceFieldError("Borrow Principal", prinErr);
      loanPrincipalInputRef.current?.focus();
      return;
    }

    const lpLov = parseAdaToLovelace(loanLpInput, 1);
    const prinLov = parseAdaToLovelace(loanPrincipalInput, 1);
    if (lpLov === null || prinLov === null) return;

    const pairMeta =
      LOAN_PAIR_OPTIONS.find((item) => item.value === loanPair) ?? LOAN_PAIR_OPTIONS[0]!;
    const interestLov = (prinLov * 500n) / 10_000n;
    const farmVaultId = enrollFarmB2 ? pairMeta.farmVaultId : null;

    setBusyAction("loan-request");
    try {
      const res = await fetch(`${API_BASE}/api/v1/loans/tx/request`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          walletAddress: activeAddress,
          loanMode: "LpCollateral",
          collateralAsset: pairMeta.collateralAsset,
          collateralAmount: lpLov.toString(),
          principalAsset: "usdm",
          principalAmount: prinLov.toString(),
          interestAmount: interestLov.toString(),
          poolId: pairMeta.poolId,
          farmVaultId,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      setNotice({
        tone: "ok",
        text: enrollFarmB2
          ? `Created #3 ${pairMeta.label} loan enrolled in Integrated ESTUARY Farm (Option B2).`
          : `Created #3 ${pairMeta.label} collateral loan request.`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not request loan.") });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFundLoan = async (loanId: string) => {
    setBusyAction(`fund-${loanId}`);
    try {
      const res = await fetch(`${API_BASE}/api/v1/loans/${loanId}/fund`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({ walletAddress: activeAddress }),
      });
      if (!res.ok) throw new Error(await res.text());
      setNotice({ tone: "ok", text: "Loan funded and now Active (farm accrual started)." });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not fund loan.") });
    } finally {
      setBusyAction(null);
    }
  };

  const performCancelLoan = async (loan: LoanDto) => {
    setBusyAction(`cancel-loan-${loan.loanId}`);
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/loans/${encodeURIComponent(loan.loanId)}/cancel`,
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        },
      );
      if (!res.ok) throw new Error(await res.text());
      setNotice({
        tone: "ok",
        text: `Cancelled open ${formatLoanMode(loan.loanMode)} request (${formatAda(loan.collateralAmount)} LP returned).`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not cancel loan.") });
    } finally {
      setBusyAction(null);
    }
  };

  const handleClaimLoanFarm = async (loanId: string) => {
    setBusyAction(`claim-loan-${loanId}`);
    try {
      const res = await fetch(`${API_BASE}/api/v1/loans/${loanId}/claim-farm-rewards`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? "Claim failed");
      setNotice({
        tone: "ok",
        text: `Option B2: Claimed ${formatAda(body.claimedEstuaryReward)} ESTUARY (${body.payoutMode}) while LP stayed locked as collateral!`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not claim farm rewards.") });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRepayLoan = async (loanId: string) => {
    setBusyAction(`repay-${loanId}`);
    try {
      const res = await fetch(`${API_BASE}/api/v1/loans/${loanId}/repay`, {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
      });
      if (!res.ok) throw new Error(await res.text());
      setNotice({ tone: "ok", text: "Loan repaid (pause-exempt) and LP collateral released." });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not repay loan.") });
    } finally {
      setBusyAction(null);
    }
  };

  const handleStakeLp = async (event: FormEvent) => {
    event.preventDefault();
    if (busyAction === "stake-lp") return;

    const err = validateStakeLpField(stakeLpAmount);
    setStakeTouched(true);
    setStakeErrors({ stakeLpAmount: err });
    if (err) {
      announceFieldError("LP Tokens to Stake", err);
      stakeLpInputRef.current?.focus();
      return;
    }

    const amt = parseAdaToLovelace(stakeLpAmount, 1);
    if (amt === null) return;

    setBusyAction("stake-lp");
    try {
      const res = await fetch(`${API_BASE}/api/v1/staking/tx/stake`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          walletAddress: activeAddress,
          vaultId: stakeVaultId,
          stakedAmount: amt.toString(),
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      setNotice({ tone: "ok", text: `Staked ${formatAda(amt)} LP into ESTUARY farm vault.` });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not stake LP.") });
    } finally {
      setBusyAction(null);
    }
  };

  const handleClaimStake = async (positionId: string) => {
    setBusyAction(`claim-pos-${positionId}`);
    try {
      const res = await fetch(`${API_BASE}/api/v1/staking/${positionId}/claim`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({}),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? "Claim failed");
      setNotice({
        tone: "ok",
        text: `Claimed ${formatAda(body.claimedEstuaryReward)} ESTUARY (${body.payoutMode}).`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not claim rewards.") });
    } finally {
      setBusyAction(null);
    }
  };

  const performEmergencyUnstake = async (position: StakePositionDto) => {
    setBusyAction(`unstake-${position.positionId}`);
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/staking/${encodeURIComponent(position.positionId)}/emergency-unstake`,
        {
          method: "POST",
          headers: { "Idempotency-Key": crypto.randomUUID() },
        },
      );
      if (!res.ok) throw new Error(await res.text());
      setNotice({
        tone: "ok",
        text: `Emergency Unstake completed (${formatAda(position.stakedAmount)} LP returned, pause-exempt & treasury-independent).`,
      });
      await refreshAll();
    } catch (err) {
      setNotice({ tone: "bad", text: formatFriendlyError(err, "Could not unstake.") });
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmDialogAccept = () => {
    const current = confirmState;
    setConfirmState(null);
    if (!current) return;
    if (current.kind === "cancel-order") {
      void performCancelOrder(current.intent);
    } else if (current.kind === "cancel-loan") {
      void performCancelLoan(current.loan);
    } else if (current.kind === "emergency-unstake") {
      void performEmergencyUnstake(current.position);
    } else if (current.kind === "toggle-pause") {
      void performToggleEmergencyPause(current.nextPaused);
    } else if (current.kind === "disconnect-wallet") {
      void performDisconnect();
    }
  };

  const handleConfirmDialogCancel = useCallback(() => {
    setConfirmState(null);
  }, []);

  const laceWallet = installedWallets.find((w) => w.id === "lace");
  const otherWallets = installedWallets.filter((w) => w.id !== "lace");
  const networkMeta = networkStatus
    ? formatNetworkMode(networkStatus.mode, networkStatus.cardanoNetwork)
    : null;
  const openOrdersCount = intents.filter((i) => i.status === "OPEN").length;
  const activeLoansCount = loans.filter((l) => l.status === "OPEN" || l.status === "ACTIVE").length;
  const activePositionsCount = stakePositions.filter((p) => p.status === "ACTIVE").length;
  const parsedAmountPreview = parseAdaToLovelace(amountAda, 2);
  const submitButtonLabel =
    busyAction === "submit"
      ? walletSession
        ? "Waiting for wallet signature…"
        : "Creating order…"
      : walletSession
        ? `Review & Sign ${selectedAction.submitVerb}${parsedAmountPreview ? ` (${formatAda(parsedAmountPreview)} ADA)` : ""}`
        : `Create Practice ${selectedAction.submitVerb}${parsedAmountPreview ? ` (${formatAda(parsedAmountPreview)} ADA)` : ""}`;

  const confirmCopy = (() => {
    if (!confirmState) return null;
    if (confirmState.kind === "cancel-order") {
      const opt = getActionOption(confirmState.intent.actionKind);
      return {
        title: `Cancel ${opt.label} order?`,
        description: `This will cancel your pending ${formatAda(confirmState.intent.inputAmount)} ADA order and return the locked funds to your wallet.`,
        detail: walletSession
          ? "Your wallet will ask you to approve one cancellation transaction."
          : "In Practice Mode, this cancels immediately without spending real ADA.",
        confirmLabel: "Cancel order",
        cancelLabel: "Keep order open",
        tone: "danger" as const,
      };
    }
    if (confirmState.kind === "cancel-loan") {
      return {
        title: `Cancel open ${formatLoanMode(confirmState.loan.loanMode)} request?`,
        description: `This will cancel your unfunded loan request and release ${formatAda(confirmState.loan.collateralAmount)} LP collateral back to you.`,
        detail: "Pause-exempt exit: open loan requests remain cancelable even if the protocol is paused.",
        confirmLabel: "Cancel loan request",
        cancelLabel: "Keep request open",
        tone: "danger" as const,
      };
    }
    if (confirmState.kind === "emergency-unstake") {
      const vaultLabel =
        farmVaults.find((v) => v.vaultId === confirmState.position.vaultId)?.pairLabel ??
        confirmState.position.vaultId;
      return {
        title: `Emergency Unstake ${formatAda(confirmState.position.stakedAmount)} LP?`,
        description: `This immediately exits your ${vaultLabel} position and returns your LP tokens without waiting on the reward treasury.`,
        detail:
          "Any unclaimed ESTUARY rewards on this position are forfeited on Emergency Unstake. This exit stays open even during Emergency Pause.",
        confirmLabel: "Emergency Unstake",
        cancelLabel: "Keep staked",
        tone: "danger" as const,
      };
    }
    if (confirmState.kind === "toggle-pause") {
      return confirmState.nextPaused
        ? {
            title: "Turn on Emergency Pause?",
            description:
              "Automated order fulfillment and cross-DEX rebalancing will stop immediately until you resume them.",
            detail:
              "Safety guarantee: users can still cancel their own pending orders and reclaim funds at any time.",
            confirmLabel: "Pause automation",
            cancelLabel: "Keep running",
            tone: "danger" as const,
          }
        : {
            title: "Resume automated fulfillment?",
            description:
              "This turns off Emergency Pause so Estuary can resume fulfilling eligible pending orders.",
            detail: "Protocol-level settings and circuit-breaker limits remain active.",
            confirmLabel: "Resume automation",
            cancelLabel: "Stay paused",
            tone: "primary" as const,
          };
    }
    return {
      title: `Disconnect ${confirmState.walletName}?`,
      description:
        "Estuary will end this browser session and return to Practice Mode. Any pending on-chain orders stay safely on Cardano.",
      confirmLabel: "Disconnect wallet",
      cancelLabel: "Stay connected",
      tone: "danger" as const,
    };
  })();

  const ordersTableLabels = {
    "--label-2": '"Amount"',
    "--label-3": '"Status"',
    "--label-4": '"Manage"',
  } as CSSProperties;

  const poolsTableLabels = {
    "--label-2": '"Pair"',
    "--label-3": '"Reserve A"',
    "--label-4": '"Reserve B"',
    "--label-5": '"Pool fee"',
    "--label-6": '"Batcher fee"',
  } as CSSProperties;

  const arbsTableLabels = {
    "--label-2": '"Optimal trade"',
    "--label-3": '"Estimated net gain"',
  } as CSSProperties;

  const loansTableLabels = {
    "--label-2": '"Principal"',
    "--label-3": '"Health"',
    "--label-4": '"ESTUARY Farm (B2)"',
    "--label-5": '"Status"',
    "--label-6": '"Manage"',
  } as CSSProperties;

  const vaultsTableLabels = {
    "--label-2": '"Reward pool"',
    "--label-3": '"Payout mode"',
    "--label-4": '"Option B2 loans"',
    "--label-5": '"Action"',
  } as CSSProperties;

  const stakePoolsTableLabels = {
    "--label-2": '"APY"',
    "--label-3": '"Margin"',
    "--label-4": '"Saturation"',
    "--label-5": '"Delegate"',
  } as CSSProperties;

  const positionsTableLabels = {
    "--label-2": '"Staked LP"',
    "--label-3": '"Accrued ESTUARY"',
    "--label-4": '"Status"',
    "--label-5": '"Manage"',
  } as CSSProperties;

  const liquidationsTableLabels = {
    "--label-2": '"Collateral"',
    "--label-3": '"Debt"',
    "--label-4": '"Health factor"',
    "--label-5": '"Monitor state"',
  } as CSSProperties;

  const walletsTableLabels = {
    "--label-2": '"Address"',
    "--label-3": '"Balance"',
    "--label-4": '"Status"',
  } as CSSProperties;

  return (
    <div className="shell">
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <header className="topbar">
        <div className="brand">
          <svg
            className="brand-mark"
            width="32"
            height="32"
            viewBox="0 0 32 32"
            aria-hidden="true"
          >
            <rect width="32" height="32" rx="8" className="brand-mark-bg" />
            <path
              d="M5 13c3.5-3 7.5-3 11 0s7.5 3 11 0"
              fill="none"
              className="brand-mark-wave-1"
              strokeWidth="2.5"
              strokeLinecap="round"
            />
            <path
              d="M5 20c3.5-3 7.5-3 11 0s7.5 3 11 0"
              fill="none"
              className="brand-mark-wave-2"
              strokeWidth="2.5"
              strokeLinecap="round"
            />
          </svg>
          <div>
            <h1>Estuary</h1>
            <p className="brand-subtitle">
              Calm, single-signature DeFi on Cardano
            </p>
          </div>
        </div>

        <div className="wallet-bar">
          {networkMeta && networkStatus && (
            <span className={`status-pill ${networkStatus.reachable ? "ok" : "warn"}`}>
              <span className="status-dot" aria-hidden="true" />
              <span className="visually-hidden">Network: </span>
              {networkMeta.label}
            </span>
          )}

          {walletSession ? (
            <>
              <button
                type="button"
                className="wallet-chip"
                onClick={() => void handleCopyAddress()}
                aria-label={`Copy ${walletSession.association.walletName} address ${walletSession.association.bech32Address}`}
              >
                <span className="wallet-chip-name">{walletSession.association.walletName}</span>
                <span className="mono">{shortAddress(walletSession.association.bech32Address)}</span>
                <span className="wallet-chip-balance mono">
                  {formatAda(walletSession.association.balanceLovelace)} tADA
                </span>
                <span className="wallet-chip-copy">{copiedAddr ? "Copied" : "Copy"}</span>
              </button>

              {walletSession.association.verified ? (
                <span className="status-pill ok">
                  <span aria-hidden="true">✓</span> Verified
                </span>
              ) : (
                <button
                  type="button"
                  className="btn secondary sm"
                  disabled={busyAction === "verify"}
                  aria-busy={busyAction === "verify"}
                  onClick={() => void handleVerifyOwnership()}
                >
                  {busyAction === "verify" ? "Verifying…" : "Verify ownership"}
                </button>
              )}

              <button
                type="button"
                className="btn ghost sm"
                disabled={busyAction === "disconnect"}
                onClick={() =>
                  setConfirmState({
                    kind: "disconnect-wallet",
                    walletName: walletSession.association.walletName,
                  })
                }
              >
                Disconnect
              </button>
            </>
          ) : (
            <>
              {laceWallet ? (
                <button
                  type="button"
                  className="btn"
                  disabled={busyAction === "connect-lace"}
                  aria-busy={busyAction === "connect-lace"}
                  onClick={() => void handleConnectWallet("lace")}
                >
                  {laceWallet.icon && (
                    <img
                      className="wallet-icon"
                      src={laceWallet.icon}
                      alt=""
                      width="16"
                      height="16"
                    />
                  )}
                  {busyAction === "connect-lace" ? "Connecting…" : "Connect Lace"}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    const found = detectInstalledWallets();
                    setInstalledWallets(found);
                    if (found[0]) {
                      void handleConnectWallet(found[0].id);
                    } else {
                      setNotice({
                        tone: "info",
                        text: "No Cardano browser wallet detected. Install or unlock Lace, or explore safely with the Practice wallet.",
                      });
                    }
                  }}
                >
                  Connect Cardano Wallet
                </button>
              )}
              {otherWallets.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className="btn secondary sm"
                  disabled={busyAction === `connect-${w.id}`}
                  onClick={() => void handleConnectWallet(w.id)}
                >
                  {busyAction === `connect-${w.id}` ? "Connecting…" : `Connect ${w.name}`}
                </button>
              ))}
              <span className="status-pill neutral">
                Practice wallet: <span className="mono">{shortAddress(practiceAddress)}</span>
              </span>
            </>
          )}
        </div>
      </header>

      {walletSession?.association.networkMismatch && (
        <div role="alert" className="banner-danger">
          <strong>Switch your wallet to Preprod Testnet:</strong>{" "}
          {walletSession.association.walletName} is currently connected to{" "}
          <strong>Cardano Mainnet</strong>, while Estuary is set to{" "}
          <strong>{networkStatus?.cardanoNetwork ?? "Preprod"}</strong>. Open your wallet
          settings, switch the network to Preprod, then reconnect.
        </div>
      )}

      <main id="main-content" tabIndex={-1}>
        <div className="workspace-bar">
          <div
            ref={tablistRef}
            className="tablist"
            role="tablist"
            aria-label="Estuary workspace"
            {...({ focusgroup: "tablist nomemory" } as Record<string, string>)}
          >
            {WORKSPACE_TABS.map((item, idx) => {
              const selected = tab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    tabButtonRefs.current[item.id] = el;
                  }}
                  id={`tab-${item.id}`}
                  type="button"
                  role="tab"
                  className="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  {...(selected ? ({ focusgroupstart: "" } as Record<string, string>) : {})}
                  onClick={() => selectTab(item.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                >
                  <span>{item.label}</span>
                  {item.id === "actions" && openOrdersCount > 0 && (
                    <span className="tab-count">
                      {openOrdersCount}
                      <span className="visually-hidden"> pending</span>
                    </span>
                  )}
                  {item.id === "loans" && activeLoansCount > 0 && (
                    <span className="tab-count">
                      {activeLoansCount}
                      <span className="visually-hidden"> active loans</span>
                    </span>
                  )}
                  {item.id === "farms" && activePositionsCount > 0 && (
                    <span className="tab-count">
                      {activePositionsCount}
                      <span className="visually-hidden"> staked positions</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="sync-controls">
            {lastSyncedAt && (
              <span className="sync-time">
                Updated{" "}
                <time dateTime={lastSyncedAt.toISOString()} className="mono">
                  {lastSyncedAt.toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  })}
                </time>
              </span>
            )}
            <button
              type="button"
              className="btn ghost sm"
              disabled={busyAction === "refresh"}
              aria-busy={busyAction === "refresh"}
              onClick={() => void refreshAll(true)}
            >
              {busyAction === "refresh" ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>

        {/* Reserved status slot prevents vertical jump when messages appear */}
        <div className="status-slot" role="status" aria-live="polite" aria-atomic="true">
          {notice && (
            <div className={`status-banner ${notice.tone}`}>
              <span className="status-banner-icon" aria-hidden="true">
                {notice.tone === "ok"
                  ? "✓"
                  : notice.tone === "warn"
                    ? "!"
                    : notice.tone === "bad"
                      ? "×"
                      : "i"}
              </span>
              <span className="status-banner-text">
                {notice.text}
                {notice.explorerUrl && (
                  <>
                    {" "}
                    <a
                      href={notice.explorerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-link"
                    >
                      View on CardanoScan
                      <span className="visually-hidden"> (opens in a new tab)</span>
                      <span aria-hidden="true"> ↗</span>
                    </a>
                  </>
                )}
              </span>
              <button
                type="button"
                className="btn-icon"
                aria-label="Dismiss status message"
                onClick={() => setNotice(null)}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>
          )}
        </div>

        {/* Dedicated polite live region for delayed post-blur form error announcements */}
        <div className="visually-hidden" aria-live="polite" aria-atomic="true">
          {formAnnouncement}
        </div>

        {tab === "actions" && (
          <div role="tabpanel" aria-labelledby="tab-actions" className="panel-body">
            <div className="grid">
              <section className="card">
                <h2 id="composer-heading">Create an Order</h2>
                <p className="card-lead">
                  Set your terms once. Estuary checks routes across Cardano pools and enforces your
                  minimum guaranteed return on-chain.
                </p>

                <form noValidate onSubmit={handleSubmitOrder} aria-labelledby="composer-heading">
                  <fieldset className="choice-fieldset">
                    <legend>What would you like to do?</legend>
                    <div className="choice-grid">
                      {ACTION_OPTIONS.map((option) => (
                        <label key={option.kind} className="choice-card">
                          <input
                            type="radio"
                            name="actionKind"
                            value={option.kind}
                            checked={actionKind === option.kind}
                            onChange={() => {
                              setActionKind(option.kind);
                              setErrors((prev) => ({ ...prev, triggerPrice: undefined }));
                            }}
                          />
                          <span className="choice-card-title">{option.label}</span>
                          <span className="choice-card-desc">{option.summary}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>

                  <div className="field">
                    <div className="field-top">
                      <label htmlFor={amountId}>Amount to commit (ADA)</label>
                      <div className="preset-group" role="group" aria-label="Quick ADA amounts">
                        {AMOUNT_PRESETS_ADA.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`preset-btn ${amountAda === preset ? "active" : ""}`}
                            onClick={() => handleAmountChange(preset)}
                          >
                            {preset} ADA
                          </button>
                        ))}
                      </div>
                    </div>
                    <p id={amountHintId} className="field-hint">
                      Minimum 2 ADA to cover Cardano network deposit rules.
                    </p>
                    <input
                      ref={amountInputRef}
                      id={amountId}
                      name="amountAda"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      enterKeyHint="next"
                      required
                      value={amountAda}
                      aria-invalid={errors.amountAda ? "true" : "false"}
                      aria-describedby={
                        errors.amountAda ? `${amountHintId} ${amountErrId}` : amountHintId
                      }
                      className={`mono ${errors.amountAda ? "field-invalid" : ""}`}
                      onChange={(e) => handleAmountChange(e.target.value)}
                      onBlur={(e) => handleFieldBlur("amountAda", "Amount to commit", e.target.value)}
                    />
                    {errors.amountAda && (
                      <p id={amountErrId} className="field-error">
                        <span role="img" aria-label="Error">
                          !
                        </span>{" "}
                        {errors.amountAda}
                      </p>
                    )}
                  </div>

                  <fieldset className="choice-fieldset">
                    <legend>Receive asset</legend>
                    <div className="segment-grid">
                      {TARGET_ASSET_OPTIONS.map((asset) => (
                        <label key={asset.value} className="segment-card">
                          <input
                            type="radio"
                            name="targetAsset"
                            value={asset.value}
                            checked={targetAsset === asset.value}
                            onChange={() => setTargetAsset(asset.value)}
                          />
                          <span className="segment-symbol">{asset.label}</span>
                          <span className="segment-note">{asset.modeNote}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>

                  <div className="field">
                    <div className="field-top">
                      <label htmlFor={slippageId}>Price tolerance (%)</label>
                      <div
                        className="preset-group"
                        role="group"
                        aria-label="Quick price tolerance presets"
                      >
                        {SLIPPAGE_PRESETS_PCT.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`preset-btn ${slippagePct === preset ? "active" : ""}`}
                            onClick={() => handleSlippageChange(preset)}
                          >
                            {preset}%
                          </button>
                        ))}
                      </div>
                    </div>
                    <p id={slippageHintId} className="field-hint">
                      Maximum price shift you will accept before your order waits safely (0.05% – 15%).
                    </p>
                    <input
                      ref={slippageInputRef}
                      id={slippageId}
                      name="slippagePct"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      enterKeyHint={actionKind === "StopLossRepay" ? "next" : "done"}
                      required
                      value={slippagePct}
                      aria-invalid={errors.slippagePct ? "true" : "false"}
                      aria-describedby={
                        errors.slippagePct ? `${slippageHintId} ${slippageErrId}` : slippageHintId
                      }
                      className={`mono ${errors.slippagePct ? "field-invalid" : ""}`}
                      onChange={(e) => handleSlippageChange(e.target.value)}
                      onBlur={(e) => handleFieldBlur("slippagePct", "Price tolerance", e.target.value)}
                    />
                    {errors.slippagePct && (
                      <p id={slippageErrId} className="field-error">
                        <span role="img" aria-label="Error">
                          !
                        </span>{" "}
                        {errors.slippagePct}
                      </p>
                    )}
                  </div>

                  {actionKind === "StopLossRepay" && (
                    <div className="field">
                      <label htmlFor={triggerId}>Auto-Protect price limit (ADA in USD)</label>
                      <p id={triggerHintId} className="field-hint">
                        Runs automatically if the ADA/USD oracle price drops to or below this value.
                      </p>
                      <input
                        ref={triggerInputRef}
                        id={triggerId}
                        name="triggerPrice"
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        spellCheck={false}
                        enterKeyHint="done"
                        required
                        value={triggerPrice}
                        aria-invalid={errors.triggerPrice ? "true" : "false"}
                        aria-describedby={
                          errors.triggerPrice ? `${triggerHintId} ${triggerErrId}` : triggerHintId
                        }
                        className={`mono ${errors.triggerPrice ? "field-invalid" : ""}`}
                        onChange={(e) => handleTriggerChange(e.target.value)}
                        onBlur={(e) =>
                          handleFieldBlur("triggerPrice", "Auto-Protect price limit", e.target.value)
                        }
                      />
                      {errors.triggerPrice && (
                        <p id={triggerErrId} className="field-error">
                          <span role="img" aria-label="Error">
                            !
                          </span>{" "}
                          {errors.triggerPrice}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn secondary"
                      disabled={busyAction === "quote"}
                      aria-busy={busyAction === "quote"}
                      onClick={() => void handlePreviewRoute()}
                    >
                      {busyAction === "quote" ? "Checking pools…" : "Preview Route"}
                    </button>
                    <button
                      type="submit"
                      className="btn"
                      disabled={busyAction === "submit"}
                      aria-busy={busyAction === "submit"}
                    >
                      {submitButtonLabel}
                    </button>
                  </div>
                </form>

                {quote && (
                  <div className={`quote-box ${isQuoteStale ? "stale" : ""}`}>
                    <div className="quote-box-header">
                      <h3>Route Preview</h3>
                      {isQuoteStale && (
                        <span className="status-pill warn">Inputs changed — refresh preview</span>
                      )}
                    </div>
                    <dl className="summary-list">
                      <div>
                        <dt>Estimated output</dt>
                        <dd className="mono">
                          <strong>
                            {formatAda(quote.expectedOut)} {selectedTarget.symbol}
                          </strong>
                        </dd>
                      </div>
                      <div>
                        <dt>Minimum guaranteed</dt>
                        <dd className="mono">
                          <strong>
                            {formatAda(quote.minOutputAmount)} {selectedTarget.symbol}
                          </strong>
                        </dd>
                      </div>
                      <div>
                        <dt>Estuary protocol fee (0.20%)</dt>
                        <dd className="mono">{formatAda(quote.estimatedProtocolFee)} ADA</dd>
                      </div>
                      <div>
                        <dt>Route path</dt>
                        <dd>
                          {quote.legs
                            .map((leg) => `${formatDexName(leg.dexName)} (${formatAda(leg.amountIn)} ADA)`)
                            .join(" + ")}
                        </dd>
                      </div>
                    </dl>
                  </div>
                )}

                <details className="disclosure">
                  <summary>How Estuary orders protect you</summary>
                  <ul className="disclosure-list">
                    <li>
                      <strong>Single signature:</strong> You approve the terms once; Estuary routes
                      execution without asking for repeated wallet popups.
                    </li>
                    <li>
                      <strong>Minimum guaranteed return:</strong> Your order cannot settle below the
                      minimum output calculated from your price tolerance.
                    </li>
                    <li>
                      <strong>Cancel anytime:</strong> Pending orders stay cancelable directly by
                      your wallet, even if automation is paused.
                    </li>
                  </ul>
                </details>
              </section>

              <section className="card">
                <div className="card-header-row">
                  <h2>Your Orders</h2>
                  <span className="status-pill neutral">
                    {intents.length} {intents.length === 1 ? "order" : "orders"}
                  </span>
                </div>
                <p className="card-lead">
                  Track pending and completed orders. Open orders can be cancelled at any time.
                </p>

                <div
                  className="table-wrapper"
                  tabIndex={0}
                  role="region"
                  aria-labelledby={ordersCaptionId}
                >
                  <table className="responsive-table" style={ordersTableLabels}>
                    <caption id={ordersCaptionId} className="visually-hidden">
                      Your pending and completed Estuary orders
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Order type</th>
                        <th scope="col">Amount</th>
                        <th scope="col">Status</th>
                        <th scope="col">Manage</th>
                      </tr>
                    </thead>
                    <tbody>
                      {intents.length === 0 ? (
                        <tr className="empty-row">
                          <td colSpan={4}>
                            No orders yet. Choose an action on the left and preview a route to get
                            started.
                          </td>
                        </tr>
                      ) : (
                        intents.map((intent) => {
                          const actionMeta = getActionOption(intent.actionKind);
                          const statusMeta = formatOrderStatus(intent.status);
                          const cancelling = busyAction === `cancel-${intent.intentId}`;
                          return (
                            <tr key={intent.intentId}>
                              <th scope="row">
                                <span className="row-primary">{actionMeta.shortLabel}</span>
                                <span className="row-secondary mono">
                                  → {formatAssetSymbol(intent.targetAsset)}
                                </span>
                              </th>
                              <td className="mono">{formatAda(intent.inputAmount)} ADA</td>
                              <td>
                                <span className={`status-pill ${statusMeta.tone}`}>
                                  <span aria-hidden="true">{statusMeta.glyph}</span>{" "}
                                  {statusMeta.label}
                                </span>
                              </td>
                              <td>
                                {intent.status === "OPEN" ? (
                                  <button
                                    type="button"
                                    className="btn secondary sm"
                                    disabled={cancelling}
                                    aria-busy={cancelling}
                                    aria-label={`Cancel ${actionMeta.label} order of ${formatAda(intent.inputAmount)} ADA`}
                                    onClick={() => setConfirmState({ kind: "cancel-order", intent })}
                                  >
                                    {cancelling ? "Cancelling…" : "Cancel"}
                                  </button>
                                ) : (
                                  <span className="muted-dash">
                                    <span aria-hidden="true">—</span>
                                    <span className="visually-hidden">No actions available</span>
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        )}

        {tab === "pools" && (
          <div role="tabpanel" aria-labelledby="tab-pools" className="panel-body">
            <section className="card">
              <div className="card-header-row">
                <h2>Cardano Liquidity Pools</h2>
                <span className="status-pill neutral">
                  {pools.length} {pools.length === 1 ? "pool" : "pools"} indexed
                </span>
              </div>
              <p className="card-lead">
                Live reserves and fees tracked across Cardano decentralized exchanges to find
                efficient swap routes.
              </p>

              <div
                className="table-wrapper"
                tabIndex={0}
                role="region"
                aria-labelledby={poolsCaptionId}
              >
                <table className="responsive-table" style={poolsTableLabels}>
                  <caption id={poolsCaptionId} className="visually-hidden">
                    Indexed Cardano liquidity pools with reserves and fees
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Exchange</th>
                      <th scope="col">Pair</th>
                      <th scope="col">Reserve A</th>
                      <th scope="col">Reserve B</th>
                      <th scope="col">Pool fee</th>
                      <th scope="col">Batcher fee</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pools.length === 0 ? (
                      <tr className="empty-row">
                        <td colSpan={6}>
                          No liquidity pools loaded yet. Refresh once the API service is running.
                        </td>
                      </tr>
                    ) : (
                      pools.map((pool) => (
                        <tr key={pool.id}>
                          <th scope="row">
                            <span className="status-pill neutral">
                              {formatDexName(pool.dexName)}
                            </span>
                          </th>
                          <td className="mono">
                            {formatAssetSymbol(pool.assetA)} / {formatAssetSymbol(pool.assetB)}
                          </td>
                          <td className="mono">{formatAda(pool.reserveA)}</td>
                          <td className="mono">{formatAda(pool.reserveB)}</td>
                          <td className="mono">{(pool.feeBps / 100).toFixed(2)}%</td>
                          <td className="mono">{formatAda(pool.batcherFeeLovelace)} ADA</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <details className="disclosure">
                <summary>What is a batcher fee?</summary>
                <p className="disclosure-text">
                  Many Cardano exchanges use off-chain batchers to bundle trades into a single pool
                  update. Estuary compares both pool fees and batcher fees so your route preview
                  reflects true net output.
                </p>
              </details>
            </section>
          </div>
        )}

        {tab === "loans" && (
          <div role="tabpanel" aria-labelledby="tab-loans" className="panel-body">
            <div className="grid">
              <section className="card">
                <h2 id="loan-composer-heading">Borrow Against LP Tokens (#3)</h2>
                <p className="card-lead">
                  Lock whitelisted Cardano DEX LP tokens as collateral without leaving your pool,
                  and optionally earn <strong>ESTUARY</strong> farm rewards while borrowed (Option B2).
                </p>

                <form noValidate onSubmit={handleRequestLpLoan} aria-labelledby="loan-composer-heading">
                  <fieldset className="choice-fieldset">
                    <legend>Whitelisted Deep LP Pair</legend>
                    <div className="segment-grid">
                      {LOAN_PAIR_OPTIONS.map((opt) => (
                        <label key={opt.value} className="segment-card">
                          <input
                            type="radio"
                            name="loanPair"
                            value={opt.value}
                            checked={loanPair === opt.value}
                            onChange={() => setLoanPair(opt.value)}
                          />
                          <span className="segment-symbol">{opt.label}</span>
                          <span className="segment-note">{opt.farmNote}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>

                  <div className="field">
                    <div className="field-top">
                      <label htmlFor={loanLpId}>LP Collateral Amount</label>
                      <div className="preset-group" role="group" aria-label="Quick LP collateral presets">
                        {LOAN_LP_PRESETS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`preset-btn ${loanLpInput === preset ? "active" : ""}`}
                            onClick={() => handleLoanLpChange(preset)}
                          >
                            {preset} LP
                          </button>
                        ))}
                      </div>
                    </div>
                    <p id={loanLpHintId} className="field-hint">
                      Minimum 1 LP unit. Underlying pool reserves back your health factor.
                    </p>
                    <input
                      ref={loanLpInputRef}
                      id={loanLpId}
                      name="loanLpInput"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      enterKeyHint="next"
                      required
                      value={loanLpInput}
                      aria-invalid={loanErrors.loanLpInput ? "true" : "false"}
                      aria-describedby={
                        loanErrors.loanLpInput ? `${loanLpHintId} ${loanLpErrId}` : loanLpHintId
                      }
                      className={`mono ${loanErrors.loanLpInput ? "field-invalid" : ""}`}
                      onChange={(e) => handleLoanLpChange(e.target.value)}
                      onBlur={(e) =>
                        handleLoanFieldBlur("loanLpInput", "LP Collateral Amount", e.target.value)
                      }
                    />
                    {loanErrors.loanLpInput && (
                      <p id={loanLpErrId} className="field-error">
                        <span role="img" aria-label="Error">
                          !
                        </span>{" "}
                        {loanErrors.loanLpInput}
                      </p>
                    )}
                  </div>

                  <div className="field">
                    <div className="field-top">
                      <label htmlFor={loanPrinId}>Borrow Principal (USDM)</label>
                      <div className="preset-group" role="group" aria-label="Quick borrow principal presets">
                        {LOAN_PRIN_PRESETS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`preset-btn ${loanPrincipalInput === preset ? "active" : ""}`}
                            onClick={() => handleLoanPrincipalChange(preset)}
                          >
                            {preset} USDM
                          </button>
                        ))}
                      </div>
                    </div>
                    <p id={loanPrinHintId} className="field-hint">
                      Fixed 5.00% interest added at maturity; keep Health Factor ≥ 1.00× to avoid liquidation.
                    </p>
                    <input
                      ref={loanPrincipalInputRef}
                      id={loanPrinId}
                      name="loanPrincipalInput"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      enterKeyHint="done"
                      required
                      value={loanPrincipalInput}
                      aria-invalid={loanErrors.loanPrincipalInput ? "true" : "false"}
                      aria-describedby={
                        loanErrors.loanPrincipalInput
                          ? `${loanPrinHintId} ${loanPrinErrId}`
                          : loanPrinHintId
                      }
                      className={`mono ${loanErrors.loanPrincipalInput ? "field-invalid" : ""}`}
                      onChange={(e) => handleLoanPrincipalChange(e.target.value)}
                      onBlur={(e) =>
                        handleLoanFieldBlur(
                          "loanPrincipalInput",
                          "Borrow Principal",
                          e.target.value,
                        )
                      }
                    />
                    {loanErrors.loanPrincipalInput && (
                      <p id={loanPrinErrId} className="field-error">
                        <span role="img" aria-label="Error">
                          !
                        </span>{" "}
                        {loanErrors.loanPrincipalInput}
                      </p>
                    )}
                  </div>

                  <label className="toggle-card">
                    <input
                      type="checkbox"
                      name="enrollFarmB2"
                      checked={enrollFarmB2}
                      onChange={(e) => setEnrollFarmB2(e.target.checked)}
                    />
                    <span className="toggle-card-body">
                      <span className="choice-card-title">
                        Enroll in Integrated ESTUARY Farm (Option B2)
                      </span>
                      <span className="choice-card-desc">
                        Keep earning ESTUARY emissions directly from the reward treasury while your LP
                        stays locked in the loan escrow.
                      </span>
                    </span>
                  </label>

                  <div className="form-actions">
                    <button
                      className="btn"
                      type="submit"
                      disabled={busyAction === "loan-request"}
                      aria-busy={busyAction === "loan-request"}
                    >
                      {busyAction === "loan-request"
                        ? "Creating loan…"
                        : "Request LP-Collateral Loan"}
                    </button>
                  </div>
                </form>

                <details className="disclosure">
                  <summary>What is Integrated Farming (Option B2)?</summary>
                  <ul className="disclosure-list">
                    <li>
                      <strong>No double-staking wrappers:</strong> The <code>reward_treasury</code>{" "}
                      validator verifies active <code>#3</code> LP-collateral loan UTxOs directly and
                      streams ESTUARY without moving collateral out of escrow.
                    </li>
                    <li>
                      <strong>Live #8 monitoring:</strong> Execution Engine evaluates LP reserve value
                      against fresh oracle prices and triggers underwater liquidation if Health Factor
                      drops below 1.00×.
                    </li>
                    <li>
                      <strong>Pause-exempt exits:</strong> Borrowers can always repay active loans or
                      cancel open requests even during Emergency Pause.
                    </li>
                  </ul>
                </details>
              </section>

              <section className="card">
                <div className="card-header-row">
                  <h2>LP &amp; P2P Loans</h2>
                  <span className="status-pill neutral">
                    {loans.length} {loans.length === 1 ? "loan" : "loans"}
                  </span>
                </div>
                <p className="card-lead">
                  Live Health Factor tracked by Execution Engine (#8). Active loans accrue ESTUARY
                  when Option B2 is enabled.
                </p>

                <div
                  className="table-wrapper"
                  tabIndex={0}
                  role="region"
                  aria-labelledby={loansCaptionId}
                >
                  <table className="responsive-table" style={loansTableLabels}>
                    <caption id={loansCaptionId} className="visually-hidden">
                      LP-collateral and fixed-term P2P loans
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Loan &amp; Collateral</th>
                        <th scope="col">Principal</th>
                        <th scope="col">Health</th>
                        <th scope="col">ESTUARY Farm (B2)</th>
                        <th scope="col">Status</th>
                        <th scope="col">Manage</th>
                      </tr>
                    </thead>
                    <tbody>
                      {loans.length === 0 ? (
                        <tr className="empty-row">
                          <td colSpan={6}>
                            No loans yet — create an LP-collateral loan on the left to get started.
                          </td>
                        </tr>
                      ) : (
                        loans.map((l) => {
                          const statusMeta = formatLoanStatus(l.status);
                          const hfMeta = formatHealthFactor(l.healthFactorBps);
                          const funding = busyAction === `fund-${l.loanId}`;
                          const cancelling = busyAction === `cancel-loan-${l.loanId}`;
                          const claiming = busyAction === `claim-loan-${l.loanId}`;
                          const repaying = busyAction === `repay-${l.loanId}`;
                          return (
                            <tr key={l.loanId}>
                              <th scope="row">
                                <span className="row-primary">{formatLoanMode(l.loanMode)}</span>
                                <span className="row-secondary mono">
                                  {formatAda(l.collateralAmount)} LP · {l.poolId ?? "P2P"}
                                </span>
                              </th>
                              <td className="mono">
                                {formatAda(l.principalAmount)} {l.principalAsset.toUpperCase()}
                              </td>
                              <td>
                                <span className={`status-pill ${hfMeta.tone}`}>
                                  {hfMeta.glyph && <span aria-hidden="true">{hfMeta.glyph}</span>}{" "}
                                  {hfMeta.label}
                                </span>
                              </td>
                              <td className="mono">
                                {l.farmVaultId ? (
                                  <span className="gain-value">
                                    {formatAda(l.claimableEstuaryReward)} ESTUARY
                                  </span>
                                ) : (
                                  <span className="muted-dash">Not enrolled</span>
                                )}
                              </td>
                              <td>
                                <span className={`status-pill ${statusMeta.tone}`}>
                                  <span aria-hidden="true">{statusMeta.glyph}</span>{" "}
                                  {statusMeta.label}
                                </span>
                              </td>
                              <td>
                                {l.status === "OPEN" || l.status === "ACTIVE" ? (
                                  <div className="action-group">
                                    {l.status === "OPEN" && (
                                      <>
                                        <button
                                          type="button"
                                          className="btn secondary sm"
                                          disabled={busyAction !== null}
                                          aria-busy={funding}
                                          onClick={() => void handleFundLoan(l.loanId)}
                                        >
                                          {funding ? "Funding…" : "Fund"}
                                        </button>
                                        <button
                                          type="button"
                                          className="btn ghost sm"
                                          disabled={busyAction !== null}
                                          aria-busy={cancelling}
                                          onClick={() =>
                                            setConfirmState({ kind: "cancel-loan", loan: l })
                                          }
                                        >
                                          {cancelling ? "Cancelling…" : "Cancel"}
                                        </button>
                                      </>
                                    )}
                                    {l.status === "ACTIVE" && l.farmVaultId && (
                                      <button
                                        type="button"
                                        className="btn secondary sm"
                                        disabled={busyAction !== null}
                                        aria-busy={claiming}
                                        onClick={() => void handleClaimLoanFarm(l.loanId)}
                                      >
                                        {claiming ? "Claiming…" : "Claim ESTUARY"}
                                      </button>
                                    )}
                                    {l.status === "ACTIVE" && (
                                      <button
                                        type="button"
                                        className="btn sm"
                                        disabled={busyAction !== null}
                                        aria-busy={repaying}
                                        onClick={() => void handleRepayLoan(l.loanId)}
                                      >
                                        {repaying ? "Repaying…" : "Repay"}
                                      </button>
                                    )}
                                  </div>
                                ) : (
                                  <span className="muted-dash">
                                    <span aria-hidden="true">—</span>
                                    <span className="visually-hidden">No actions available</span>
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        )}

        {tab === "farms" && (
          <div role="tabpanel" aria-labelledby="tab-farms" className="panel-body">
            <div className="section-stack">
              <section className="card">
                <div className="card-header-row">
                  <h2>ESTUARY Farm Vaults Overview</h2>
                  <span className="status-pill neutral">
                    {farmVaults.length} {farmVaults.length === 1 ? "vault" : "vaults"} active
                  </span>
                </div>
                <p className="card-lead">
                  Incentivized vaults pay <strong>ESTUARY</strong> tokens either immediately on claim or
                  through <code>linear_vesting</code>, and support both standalone LP staking and
                  Option B2 borrowed LP collateral.
                </p>

                <div
                  className="table-wrapper"
                  tabIndex={0}
                  role="region"
                  aria-labelledby={vaultsCaptionId}
                >
                  <table className="responsive-table" style={vaultsTableLabels}>
                    <caption id={vaultsCaptionId} className="visually-hidden">
                      Available ESTUARY LP farm vaults
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Farm Vault</th>
                        <th scope="col">Reward Pool</th>
                        <th scope="col">Payout Mode</th>
                        <th scope="col">Option B2 Loans</th>
                        <th scope="col">Select</th>
                      </tr>
                    </thead>
                    <tbody>
                      {farmVaults.length === 0 ? (
                        <tr className="empty-row">
                          <td colSpan={5}>No farm vaults indexed yet.</td>
                        </tr>
                      ) : (
                        farmVaults.map((v) => {
                          const payout = formatPayoutMode(v.vestingDurationMs);
                          const isSelected = stakeVaultId === v.vaultId;
                          return (
                            <tr key={v.vaultId}>
                              <th scope="row">
                                <span className="row-primary">{v.pairLabel}</span>
                                <span className="row-secondary mono">{v.stakedAsset}</span>
                              </th>
                              <td className="mono">{formatAda(v.rewardBalance)} ESTUARY</td>
                              <td>
                                <span className={`status-pill ${payout.tone}`}>{payout.label}</span>
                              </td>
                              <td>
                                <span className="status-pill ok">
                                  <span aria-hidden="true">✓</span> Eligible
                                </span>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className={`btn sm ${isSelected ? "" : "secondary"}`}
                                  onClick={() => {
                                    setStakeVaultId(v.vaultId);
                                    setNotice({
                                      tone: "info",
                                      text: `Selected ${v.pairLabel} (${payout.label}) in the staking form below.`,
                                    });
                                  }}
                                >
                                  {isSelected ? "Selected" : "Select to Stake"}
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                <details className="disclosure">
                  <summary>How payouts &amp; Emergency Unstake work</summary>
                  <ul className="disclosure-list">
                    <li>
                      <strong>Immediate vs Linear Vesting:</strong> Vaults configured with{" "}
                      <code>0ms</code> vesting pay ESTUARY straight to your wallet; vested vaults
                      route rewards into <code>contracts-library</code> <code>linear_vesting</code>.
                    </li>
                    <li>
                      <strong>Treasury-independent exit (K-I4, S-I3):</strong> Emergency Unstake
                      burns your stake thread NFT and returns 100% of staked LP even if the reward
                      treasury is empty or the protocol is paused.
                    </li>
                  </ul>
                </details>
              </section>

              <div className="grid">
                <section className="card">
                  <div className="card-header-row">
                    <h2>Layer 1 — Native ADA Liquid Staking</h2>
                    <span className="status-pill ok">
                      <span aria-hidden="true">✓</span> Zero lockup
                    </span>
                  </div>
                  <p className="card-lead">
                    Non-custodial Cardano delegation with no smart-contract lockup and zero slashing.
                  </p>

                  <div
                    className="table-wrapper"
                    tabIndex={0}
                    role="region"
                    aria-labelledby={stakePoolsCaptionId}
                  >
                    <table className="responsive-table" style={stakePoolsTableLabels}>
                      <caption id={stakePoolsCaptionId} className="visually-hidden">
                        Cardano stake pools for non-custodial ADA delegation
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Pool</th>
                          <th scope="col">APY</th>
                          <th scope="col">Margin</th>
                          <th scope="col">Saturation</th>
                          <th scope="col">Delegate</th>
                        </tr>
                      </thead>
                      <tbody>
                        {stakePools.length === 0 ? (
                          <tr className="empty-row">
                            <td colSpan={5}>Loading Cardano stake pools…</td>
                          </tr>
                        ) : (
                          stakePools.map((sp) => (
                            <tr key={sp.poolId}>
                              <th scope="row">
                                <span className="row-primary">[{sp.ticker}] {sp.name}</span>
                                <span className="row-secondary mono">{shortAddress(sp.poolId)}</span>
                              </th>
                              <td className="mono">{sp.apyPct}%</td>
                              <td className="mono">{sp.marginPct}%</td>
                              <td className="mono">{sp.saturationPct}%</td>
                              <td>
                                <button
                                  type="button"
                                  className={`btn sm ${selectedAdaPool === sp.poolId ? "" : "secondary"}`}
                                  onClick={() => {
                                    setSelectedAdaPool(sp.poolId);
                                    setNotice({
                                      tone: "ok",
                                      text: `Selected ${sp.ticker} (${sp.name}) for non-custodial CIP-30 delegation.`,
                                    });
                                  }}
                                >
                                  {selectedAdaPool === sp.poolId ? "Selected" : "Delegate"}
                                </button>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section className="card">
                  <div className="card-header-row">
                    <h2 id="farm-stake-heading">Layer 2 — Stake LP &amp; Positions</h2>
                    <span className="status-pill neutral">
                      {stakePositions.length}{" "}
                      {stakePositions.length === 1 ? "position" : "positions"}
                    </span>
                  </div>
                  <p className="card-lead">
                    Stake DEX LP tokens into an ESTUARY vault, or harvest &amp; exit standalone
                    positions.
                  </p>

                  <form noValidate onSubmit={handleStakeLp} aria-labelledby="farm-stake-heading">
                    <div className="field">
                      <label htmlFor={stakeVaultSelectId}>Select Farm Vault</label>
                      <p id={stakeVaultHintId} className="field-hint">
                        Choose an incentivized LP pool vault. You can also borrow against these LPs in
                        the Loans tab via Option B2.
                      </p>
                      <select
                        id={stakeVaultSelectId}
                        name="stakeVaultId"
                        aria-describedby={stakeVaultHintId}
                        value={stakeVaultId}
                        onChange={(e) => setStakeVaultId(e.target.value)}
                      >
                        {farmVaults.map((v) => (
                          <option key={v.vaultId} value={v.vaultId}>
                            {v.pairLabel} ({formatPayoutMode(v.vestingDurationMs).label})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="field">
                      <div className="field-top">
                        <label htmlFor={stakeLpId}>LP Tokens to Stake</label>
                        <div className="preset-group" role="group" aria-label="Quick LP stake presets">
                          {STAKE_LP_PRESETS.map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              className={`preset-btn ${stakeLpAmount === preset ? "active" : ""}`}
                              onClick={() => handleStakeLpChange(preset)}
                            >
                              {preset} LP
                            </button>
                          ))}
                        </div>
                      </div>
                      <p id={stakeLpHintId} className="field-hint">
                        Minimum 1 LP unit. Claim accrued ESTUARY at any time or unstake on demand.
                      </p>
                      <input
                        ref={stakeLpInputRef}
                        id={stakeLpId}
                        name="stakeLpAmount"
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        spellCheck={false}
                        enterKeyHint="done"
                        required
                        value={stakeLpAmount}
                        aria-invalid={stakeErrors.stakeLpAmount ? "true" : "false"}
                        aria-describedby={
                          stakeErrors.stakeLpAmount
                            ? `${stakeLpHintId} ${stakeLpErrId}`
                            : stakeLpHintId
                        }
                        className={`mono ${stakeErrors.stakeLpAmount ? "field-invalid" : ""}`}
                        onChange={(e) => handleStakeLpChange(e.target.value)}
                        onBlur={(e) => handleStakeLpBlur(e.target.value)}
                      />
                      {stakeErrors.stakeLpAmount && (
                        <p id={stakeLpErrId} className="field-error">
                          <span role="img" aria-label="Error">
                            !
                          </span>{" "}
                          {stakeErrors.stakeLpAmount}
                        </p>
                      )}
                    </div>

                    <div className="form-actions">
                      <button
                        className="btn"
                        type="submit"
                        disabled={busyAction === "stake-lp"}
                        aria-busy={busyAction === "stake-lp"}
                      >
                        {busyAction === "stake-lp" ? "Staking…" : "Stake LP into Farm"}
                      </button>
                    </div>
                  </form>

                  <div
                    className="table-wrapper"
                    tabIndex={0}
                    role="region"
                    aria-labelledby={positionsCaptionId}
                  >
                    <table className="responsive-table" style={positionsTableLabels}>
                      <caption id={positionsCaptionId} className="visually-hidden">
                        Your standalone LP farm positions
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Vault</th>
                          <th scope="col">Staked LP</th>
                          <th scope="col">Accrued ESTUARY</th>
                          <th scope="col">Status</th>
                          <th scope="col">Manage</th>
                        </tr>
                      </thead>
                      <tbody>
                        {stakePositions.length === 0 ? (
                          <tr className="empty-row">
                            <td colSpan={5}>
                              No standalone farm positions yet. Stake LP above or use Option B2 on a
                              #3 LP loan.
                            </td>
                          </tr>
                        ) : (
                          stakePositions.map((pos) => {
                            const vaultLabel =
                              farmVaults.find((v) => v.vaultId === pos.vaultId)?.pairLabel ??
                              pos.vaultId;
                            const statusMeta = formatStakeStatus(pos.status);
                            const claiming = busyAction === `claim-pos-${pos.positionId}`;
                            const unstaking = busyAction === `unstake-${pos.positionId}`;
                            return (
                              <tr key={pos.positionId}>
                                <th scope="row">
                                  <span className="row-primary">{vaultLabel}</span>
                                  <span className="row-secondary mono">
                                    {shortAddress(pos.ownerCred)}
                                  </span>
                                </th>
                                <td className="mono">{formatAda(pos.stakedAmount)} LP</td>
                                <td className="mono gain-value">
                                  {formatAda(pos.claimableEstuaryReward)} ESTUARY
                                </td>
                                <td>
                                  <span className={`status-pill ${statusMeta.tone}`}>
                                    <span aria-hidden="true">{statusMeta.glyph}</span>{" "}
                                    {statusMeta.label}
                                  </span>
                                </td>
                                <td>
                                  {pos.status === "ACTIVE" ? (
                                    <div className="action-group">
                                      <button
                                        type="button"
                                        className="btn secondary sm"
                                        disabled={busyAction !== null}
                                        aria-busy={claiming}
                                        onClick={() => void handleClaimStake(pos.positionId)}
                                      >
                                        {claiming ? "Claiming…" : "Claim"}
                                      </button>
                                      <button
                                        type="button"
                                        className="btn danger sm"
                                        disabled={busyAction !== null}
                                        aria-busy={unstaking}
                                        onClick={() =>
                                          setConfirmState({
                                            kind: "emergency-unstake",
                                            position: pos,
                                          })
                                        }
                                      >
                                        {unstaking ? "Exiting…" : "Emergency Unstake"}
                                      </button>
                                    </div>
                                  ) : (
                                    <span className="muted-dash">
                                      <span aria-hidden="true">—</span>
                                      <span className="visually-hidden">No actions available</span>
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}

        {tab === "automation" && (
          <div role="tabpanel" aria-labelledby="tab-automation" className="panel-body">
            <div className="section-stack">
              <div className="grid">
              <section className="card">
                <h2>Automation Safety &amp; Health</h2>
                <p className="card-lead">
                  Monitors pending orders and cross-exchange price spreads with built-in safeguards.
                </p>

                {engineStatus ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Protocol status</dt>
                      <dd>
                        <span
                          className={`status-pill ${engineStatus.pausedBySettings ? "bad" : "ok"}`}
                        >
                          <span aria-hidden="true">{engineStatus.pausedBySettings ? "!" : "✓"}</span>{" "}
                          {engineStatus.pausedBySettings ? "Paused by settings" : "Active"}
                        </span>
                      </dd>
                    </div>
                    <div>
                      <dt>Emergency Pause</dt>
                      <dd>
                        <span
                          className={`status-pill ${engineStatus.operatorKillSwitch ? "bad" : "ok"}`}
                        >
                          <span aria-hidden="true">
                            {engineStatus.operatorKillSwitch ? "!" : "✓"}
                          </span>{" "}
                          {engineStatus.operatorKillSwitch ? "Paused" : "Ready"}
                        </span>
                      </dd>
                    </div>
                    <div>
                      <dt>Safety circuit breaker</dt>
                      <dd>
                        <span
                          className={`status-pill ${engineStatus.circuitBreakerTripped ? "bad" : "ok"}`}
                        >
                          <span aria-hidden="true">
                            {engineStatus.circuitBreakerTripped ? "!" : "✓"}
                          </span>{" "}
                          <span className="mono">
                            {engineStatus.consecutiveFailures}/{engineStatus.maxConsecutiveFailures}
                          </span>{" "}
                          consecutive errors
                        </span>
                      </dd>
                    </div>
                    <div>
                      <dt>Net automation balance</dt>
                      <dd className="mono">
                        <strong>{formatAda(engineStatus.totalNetPnlLovelace)} ADA</strong>
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="empty-inline">Loading automation status…</p>
                )}

                <div className="form-actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={busyAction === "engine-tick"}
                    aria-busy={busyAction === "engine-tick"}
                    onClick={() => void handleRunAutomationCycle()}
                  >
                    {busyAction === "engine-tick"
                      ? "Checking orders…"
                      : "Check & Fulfill Pending Orders"}
                  </button>
                  <button
                    type="button"
                    className={engineStatus?.operatorKillSwitch ? "btn secondary" : "btn danger"}
                    disabled={busyAction === "kill-switch"}
                    aria-busy={busyAction === "kill-switch"}
                    onClick={() =>
                      setConfirmState({
                        kind: "toggle-pause",
                        nextPaused: !(engineStatus?.operatorKillSwitch ?? false),
                      })
                    }
                  >
                    {engineStatus?.operatorKillSwitch ? "Resume Automation" : "Emergency Pause"}
                  </button>
                </div>

                <details className="disclosure">
                  <summary>How safeguards keep funds steady</summary>
                  <ul className="disclosure-list">
                    <li>
                      <strong>Safety circuit breaker:</strong> Automatically halts retries if
                      repeated submission errors occur, preventing wasted network fees.
                    </li>
                    <li>
                      <strong>Emergency Pause:</strong> Stops automated execution immediately while
                      preserving every user&apos;s right to cancel open orders.
                    </li>
                  </ul>
                </details>
              </section>

              <section className="card">
                <h2>Cross-DEX Price Spreads</h2>
                <p className="card-lead">
                  Tracks price differences across Cardano exchanges that remain profitable after all
                  pool and batcher fees.
                </p>

                <div
                  className="table-wrapper"
                  tabIndex={0}
                  role="region"
                  aria-labelledby={arbsCaptionId}
                >
                  <table className="responsive-table" style={arbsTableLabels}>
                    <caption id={arbsCaptionId} className="visually-hidden">
                      Profitable cross-exchange price spreads after fees
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Route (Buy → Sell)</th>
                        <th scope="col">Optimal trade</th>
                        <th scope="col">Estimated net gain</th>
                      </tr>
                    </thead>
                    <tbody>
                      {arbs.length === 0 ? (
                        <tr className="empty-row">
                          <td colSpan={3}>
                            Prices are closely aligned across tracked pools — no spreads exceed the
                            safety threshold right now.
                          </td>
                        </tr>
                      ) : (
                        arbs.map((arb) => (
                          <tr key={`${arb.buyDex}-${arb.sellDex}-${arb.optimalAmountIn}`}>
                            <th scope="row">
                              {formatDexName(arb.buyDex)} → {formatDexName(arb.sellDex)}
                            </th>
                            <td className="mono">{formatAda(arb.optimalAmountIn)} ADA</td>
                            <td className="mono gain-value">+{formatAda(arb.netProfit)} ADA</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
              </div>

              <section className="card">
                <div className="card-header-row">
                  <h2>LP-Collateral Liquidation Monitor (#3 → #8)</h2>
                  <span className="status-pill neutral">
                    {loanLiquidations.length}{" "}
                    {loanLiquidations.length === 1 ? "active loan" : "active loans"}
                  </span>
                </div>
                <p className="card-lead">
                  Real-time Health Factor evaluation against indexed DEX pool reserves and signed
                  oracle feeds. Underwater loans (&lt; 1.00×) are liquidated automatically on each
                  engine tick.
                </p>

                <div
                  className="table-wrapper"
                  tabIndex={0}
                  role="region"
                  aria-labelledby={liquidationsCaptionId}
                >
                  <table className="responsive-table" style={liquidationsTableLabels}>
                    <caption id={liquidationsCaptionId} className="visually-hidden">
                      Active LP-collateral loan health factors monitored for liquidation
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Loan / Pool</th>
                        <th scope="col">Collateral</th>
                        <th scope="col">Debt</th>
                        <th scope="col">Health factor</th>
                        <th scope="col">Monitor state</th>
                      </tr>
                    </thead>
                    <tbody>
                      {loanLiquidations.length === 0 ? (
                        <tr className="empty-row">
                          <td colSpan={5}>
                            No active LP-collateral loans currently require liquidation monitoring.
                          </td>
                        </tr>
                      ) : (
                        loanLiquidations.map((item) => {
                          const hfMeta = formatHealthFactor(item.healthFactorBps);
                          return (
                            <tr key={item.loanId}>
                              <th scope="row">
                                <span className="row-primary mono">
                                  {shortAddress(item.loanId)}
                                </span>
                                <span className="row-secondary mono">
                                  {item.poolId ?? "Unbound pool"}
                                </span>
                              </th>
                              <td className="mono">{formatAda(item.collateralValue)} USDM</td>
                              <td className="mono">{formatAda(item.debtValue)} USDM</td>
                              <td>
                                <span className={`status-pill ${hfMeta.tone}`}>
                                  {hfMeta.glyph && <span aria-hidden="true">{hfMeta.glyph}</span>}{" "}
                                  {hfMeta.label}
                                </span>
                              </td>
                              <td>
                                <span
                                  className={`status-pill ${item.underwater ? "bad" : "ok"}`}
                                >
                                  <span aria-hidden="true">
                                    {item.underwater ? "!" : "✓"}
                                  </span>{" "}
                                  {item.underwater ? "Underwater — queued" : "Healthy"}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        )}

        {tab === "wallet" && (
          <div role="tabpanel" aria-labelledby="tab-wallet" className="panel-body">
            <div className="grid">
              <section className="card">
                <h2>Network Readiness</h2>
                <p className="card-lead">
                  Verify that smart contracts, node connectivity, and your Cardano wallet are ready
                  for live Preprod testing.
                </p>

                {networkStatus && networkMeta ? (
                  <>
                    <dl className="metric-list">
                      <div>
                        <dt>Smart contract blueprint</dt>
                        <dd>
                          <span
                            className={`status-pill ${networkStatus.blueprintReady ? "ok" : "bad"}`}
                          >
                            <span aria-hidden="true">
                              {networkStatus.blueprintReady ? "✓" : "!"}
                            </span>{" "}
                            {networkStatus.blueprintReady ? "Ready" : "Missing"}
                          </span>
                        </dd>
                      </div>
                      <div>
                        <dt>Active environment</dt>
                        <dd>
                          <span className="status-pill neutral">{networkMeta.label}</span>
                        </dd>
                      </div>
                      <div>
                        <dt>Cardano node connection</dt>
                        <dd>
                          <span
                            className={`status-pill ${networkStatus.reachable ? "ok" : "warn"}`}
                          >
                            <span aria-hidden="true">{networkStatus.reachable ? "✓" : "!"}</span>{" "}
                            {networkStatus.reachable
                              ? `Online · slot ${(networkStatus.latestBlock?.slot ?? 0).toLocaleString()}`
                              : networkStatus.httpStatus
                                ? `Unavailable (HTTP ${networkStatus.httpStatus})`
                                : "Offline / Practice Mode"}
                          </span>
                        </dd>
                      </div>
                      <div>
                        <dt>Protocol settings deployed</dt>
                        <dd>
                          <span
                            className={`status-pill ${networkStatus.settingsDeployed ? "ok" : "warn"}`}
                          >
                            <span aria-hidden="true">
                              {networkStatus.settingsDeployed ? "✓" : "◔"}
                            </span>{" "}
                            {networkStatus.settingsDeployed ? "Deployed" : "Pending setup"}
                          </span>
                        </dd>
                      </div>
                      <div>
                        <dt>Connected browser wallet</dt>
                        <dd>
                          <span
                            className={`status-pill ${
                              walletSession && !walletSession.association.networkMismatch
                                ? "ok"
                                : "warn"
                            }`}
                          >
                            <span aria-hidden="true">
                              {walletSession && !walletSession.association.networkMismatch
                                ? "✓"
                                : "◔"}
                            </span>{" "}
                            {walletSession
                              ? walletSession.association.networkMismatch
                                ? "Wrong network"
                                : walletSession.association.verified
                                  ? "Ownership verified"
                                  : "Connected"
                              : "Not connected"}
                          </span>
                        </dd>
                      </div>
                    </dl>

                    <details className="disclosure">
                      <summary>Technical diagnostics</summary>
                      <p className="disclosure-text">{networkStatus.diagnostic}</p>
                      <p className="disclosure-text">
                        Blueprint file: <code>blueprint/plutus.json</code> · Protocol config:{" "}
                        <code>off-chain/settings.json</code> (initialize with{" "}
                        <code>just settings-init</code>).
                      </p>
                    </details>
                  </>
                ) : (
                  <p className="empty-inline">Checking network readiness…</p>
                )}
              </section>

              <section className="card">
                <div className="card-header-row">
                  <h2>Connected Wallets</h2>
                  <span className="status-pill neutral">{associatedWallets.length}</span>
                </div>
                <p className="card-lead">
                  Wallets linked to this Estuary session. Ownership verification uses a free,
                  off-chain cryptographic signature (CIP-8).
                </p>

                <div
                  className="table-wrapper"
                  tabIndex={0}
                  role="region"
                  aria-labelledby={walletsCaptionId}
                >
                  <table className="responsive-table" style={walletsTableLabels}>
                    <caption id={walletsCaptionId} className="visually-hidden">
                      Cardano wallets associated with this Estuary session
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Wallet</th>
                        <th scope="col">Address</th>
                        <th scope="col">Balance</th>
                        <th scope="col">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {associatedWallets.length === 0 ? (
                        <tr className="empty-row">
                          <td colSpan={4}>
                            No browser wallets linked yet. Use Connect Lace in the top bar to link
                            one.
                          </td>
                        </tr>
                      ) : (
                        associatedWallets.map((w) => (
                          <tr key={w.bech32Address}>
                            <th scope="row">{w.walletName}</th>
                            <td className="mono">{shortAddress(w.bech32Address)}</td>
                            <td className="mono">{formatAda(w.balanceLovelace)} tADA</td>
                            <td>
                              <span
                                className={`status-pill ${
                                  w.networkMismatch ? "bad" : w.verified ? "ok" : "warn"
                                }`}
                              >
                                <span aria-hidden="true">
                                  {w.networkMismatch ? "!" : w.verified ? "✓" : "◔"}
                                </span>{" "}
                                {w.networkMismatch
                                  ? "Wrong network"
                                  : w.verified
                                    ? "Verified"
                                    : "Connected"}
                              </span>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          </div>
        )}
      </main>

      <footer className="site-footer">
        <p>
          <strong>Estuary</strong> — Where Cardano liquidity currents converge. Open orders remain
          under your wallet&apos;s control at all times.
        </p>
      </footer>

      <ConfirmDialog
        open={confirmCopy !== null}
        title={confirmCopy?.title ?? ""}
        description={confirmCopy?.description ?? ""}
        detail={confirmCopy?.detail}
        confirmLabel={confirmCopy?.confirmLabel ?? "Confirm"}
        cancelLabel={confirmCopy?.cancelLabel ?? "Keep as is"}
        tone={confirmCopy?.tone ?? "danger"}
        onConfirm={handleConfirmDialogAccept}
        onCancel={handleConfirmDialogCancel}
      />
    </div>
  );
}
