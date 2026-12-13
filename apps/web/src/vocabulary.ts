import type { ActionKindDto, NetworkMode } from "@estuary/shared";

export type ActionOption = {
  kind: ActionKindDto;
  label: string;
  shortLabel: string;
  summary: string;
  submitVerb: string;
};

export const ACTION_OPTIONS: readonly ActionOption[] = [
  {
    kind: "ComposedSwap",
    label: "Multi-DEX Swap",
    shortLabel: "Swap",
    summary: "Splits your trade across Cardano pools to seek a stronger net rate.",
    submitVerb: "Swap",
  },
  {
    kind: "StopLossRepay",
    label: "Auto-Protect (Stop-Loss)",
    shortLabel: "Auto-Protect",
    summary: "Automatically sells ADA to repay debt if ADA/USD falls to your limit.",
    submitVerb: "Set Auto-Protect",
  },
  {
    kind: "CollateralSwap",
    label: "Switch Collateral",
    shortLabel: "Switch Collateral",
    summary: "Changes your loan collateral asset in one step without closing out.",
    submitVerb: "Switch Collateral",
  },
  {
    kind: "Refinance",
    label: "Refinance Loan",
    shortLabel: "Refinance",
    summary: "Moves an existing loan position to better terms in a single transaction.",
    submitVerb: "Refinance Loan",
  },
] as const;

export type TargetAssetOption = {
  value: string;
  symbol: string;
  label: string;
  modeNote: string;
};

export const TARGET_ASSET_OPTIONS: readonly TargetAssetOption[] = [
  {
    value: "lovelace",
    symbol: "tADA",
    label: "tADA",
    modeNote: "Live Preprod escrow",
  },
  {
    value: "usdm",
    symbol: "USDM",
    label: "USDM",
    modeNote: "Simulated multi-DEX",
  },
  {
    value: "djed",
    symbol: "DJED",
    label: "DJED",
    modeNote: "Simulated multi-DEX",
  },
] as const;

export const SLIPPAGE_PRESETS_PCT = ["0.3", "0.5", "1.0"] as const;

const ACTION_BY_KIND = new Map<ActionKindDto, ActionOption>(
  ACTION_OPTIONS.map((option) => [option.kind, option]),
);

export function getActionOption(kind: ActionKindDto): ActionOption {
  return (
    ACTION_BY_KIND.get(kind) ?? {
      kind,
      label: kind,
      shortLabel: kind,
      summary: "Single-signature Cardano DeFi order.",
      submitVerb: "Submit Order",
    }
  );
}

const DEX_DISPLAY_NAMES: Record<string, string> = {
  estuary: "Estuary",
  "estuary-escrow": "Estuary Escrow",
  minswap: "Minswap",
  wingriders: "WingRiders",
  sundaeswap: "SundaeSwap",
  splash: "Splash",
};

export function formatDexName(dexName: string): string {
  const key = dexName.trim().toLowerCase();
  return DEX_DISPLAY_NAMES[key] ?? dexName.replace(/(^|\s|-)\w/g, (m) => m.toUpperCase());
}

export function formatAssetSymbol(unit: string): string {
  const normalized = unit.trim().toLowerCase();
  if (normalized === "lovelace" || normalized === "") return "ADA";
  if (normalized === "usdm") return "USDM";
  if (normalized === "djed") return "DJED";
  return unit.toUpperCase();
}

export function formatNetworkMode(mode: NetworkMode, cardanoNetwork: string): {
  label: string;
  detail: string;
} {
  const net = cardanoNetwork ? cardanoNetwork.charAt(0).toUpperCase() + cardanoNetwork.slice(1) : "Preprod";
  switch (mode) {
    case "demeter-preprod":
      return { label: `${net} Testnet`, detail: "Connected via Demeter cloud node" };
    case "yaci-devnet":
      return { label: "Local Devnet", detail: "Connected via Yaci local Cardano node" };
    case "demo":
      return { label: "Practice Mode", detail: "Simulated balances — no real funds moved" };
  }
}

export function formatOrderStatus(status: string): {
  label: string;
  tone: "ok" | "warn" | "bad" | "neutral";
  glyph: string;
} {
  switch (status.toUpperCase()) {
    case "EXECUTED":
      return { label: "Completed", tone: "ok", glyph: "✓" };
    case "OPEN":
      return { label: "Pending", tone: "warn", glyph: "◔" };
    case "CANCELLED":
      return { label: "Cancelled", tone: "neutral", glyph: "×" };
    case "EXPIRED":
      return { label: "Expired", tone: "bad", glyph: "!" };
    default:
      return { label: status, tone: "neutral", glyph: "•" };
  }
}

export type LoanPairKey = "ADA/USDM" | "ADA/DJED";

export type LoanPairOption = {
  value: LoanPairKey;
  label: string;
  poolId: string;
  collateralAsset: string;
  farmVaultId: string;
  farmNote: string;
};

export const LOAN_PAIR_OPTIONS: readonly LoanPairOption[] = [
  {
    value: "ADA/USDM",
    label: "ADA / USDM LP",
    poolId: "estuary_pool_ada_usdm",
    collateralAsset: "estuary_lp_ada_usdm",
    farmVaultId: "vault-ada-usdm-immediate",
    farmNote: "Immediate ESTUARY farm",
  },
  {
    value: "ADA/DJED",
    label: "ADA / DJED LP",
    poolId: "wingriders_pool_ada_djed",
    collateralAsset: "estuary_lp_ada_djed",
    farmVaultId: "vault-ada-djed-vested",
    farmNote: "14d Vesting ESTUARY farm",
  },
] as const;

export function formatLoanMode(mode: string): string {
  switch (mode) {
    case "LpCollateral":
      return "LP Collateral (#3)";
    case "FixedTermP2P":
      return "Fixed-Term P2P";
    default:
      return mode;
  }
}

export function formatLoanStatus(status: string): {
  label: string;
  tone: "ok" | "warn" | "bad" | "neutral";
  glyph: string;
} {
  switch (status.toUpperCase()) {
    case "ACTIVE":
      return { label: "Active", tone: "ok", glyph: "✓" };
    case "OPEN":
      return { label: "Open Request", tone: "warn", glyph: "◔" };
    case "REPAID":
      return { label: "Repaid", tone: "ok", glyph: "✓" };
    case "CANCELLED":
      return { label: "Cancelled", tone: "neutral", glyph: "×" };
    case "LIQUIDATED":
      return { label: "Liquidated", tone: "bad", glyph: "!" };
    default:
      return { label: status, tone: "neutral", glyph: "•" };
  }
}

export function formatStakeStatus(status: string): {
  label: string;
  tone: "ok" | "warn" | "bad" | "neutral";
  glyph: string;
} {
  switch (status.toUpperCase()) {
    case "ACTIVE":
      return { label: "Staked", tone: "ok", glyph: "✓" };
    case "UNSTAKED":
      return { label: "Unstaked", tone: "neutral", glyph: "•" };
    case "EMERGENCY_UNSTAKED":
      return { label: "Emergency Unstaked", tone: "warn", glyph: "!" };
    default:
      return { label: status, tone: "neutral", glyph: "•" };
  }
}

export function formatHealthFactor(hfBps: number | null): {
  label: string;
  tone: "ok" | "warn" | "bad" | "neutral";
  glyph: string;
} {
  if (hfBps === null) {
    return { label: "—", tone: "neutral", glyph: "" };
  }
  const ratio = `${(hfBps / 10_000).toFixed(2)}×`;
  if (hfBps < 10_000) {
    return { label: ratio, tone: "bad", glyph: "×" };
  }
  if (hfBps < 12_000) {
    return { label: ratio, tone: "warn", glyph: "!" };
  }
  return { label: ratio, tone: "ok", glyph: "✓" };
}

export function formatPayoutMode(vestingDurationMs: number): {
  label: string;
  tone: "ok" | "neutral";
} {
  if (vestingDurationMs > 0) {
    const days = Math.max(1, Math.round(vestingDurationMs / 86_400_000));
    return { label: `${days}d Linear Vesting`, tone: "neutral" };
  }
  return { label: "Immediate", tone: "ok" };
}

/**
 * Exact BigInt lovelace formatter with thousands separators (no float precision loss).
 */
export function formatAda(lovelace: string | bigint, decimals = 2): string {
  let raw: bigint;
  try {
    raw = typeof lovelace === "bigint" ? lovelace : BigInt(lovelace || "0");
  } catch {
    return "0.00";
  }

  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const whole = abs / 1_000_000n;
  const fracFull = (abs % 1_000_000n).toString().padStart(6, "0");
  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  if (decimals <= 0) {
    return `${negative ? "-" : ""}${wholeFormatted}`;
  }
  const frac = fracFull.slice(0, Math.min(6, decimals));
  return `${negative ? "-" : ""}${wholeFormatted}.${frac}`;
}

/**
 * Parses a decimal ADA string (e.g. "5.25") into exact lovelace BigInt.
 * Returns null if invalid or below the 2 ADA Cardano min-UTxO floor.
 */
export function parseAdaToLovelace(value: string, minAda = 2): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) return null;
  const [wholePart, fracPart = ""] = trimmed.split(".");
  const lovelace = BigInt(wholePart!) * 1_000_000n + BigInt(fracPart.padEnd(6, "0"));
  if (lovelace < BigInt(minAda) * 1_000_000n) return null;
  return lovelace;
}

/**
 * Parses a user-facing price tolerance percentage (e.g. "0.5" for 0.50%) into basis points (50).
 * Valid range: 0.05% (5 bps) to 15.00% (1500 bps).
 */
export function parseSlippagePercentToBps(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const pct = Number(trimmed);
  if (!Number.isFinite(pct) || pct < 0.05 || pct > 15) return null;
  return Math.round(pct * 100);
}

export function parseTriggerPrice(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,4})?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > 1000) return null;
  return num;
}

export function shortAddress(addr: string): string {
  if (addr.length <= 20) return addr;
  return `${addr.slice(0, 12)}…${addr.slice(-8)}`;
}

export function formatFriendlyError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    const msg = err.message.trim();
    if (/user declined|cancelled|rejected/i.test(msg)) {
      return "Request was cancelled in your wallet. No funds were moved.";
    }
    return msg;
  }
  return fallback;
}
