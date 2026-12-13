import {
  cip30HexToBech32,
  decodeCip30BalanceLovelace,
  type WalletAssociationDto,
  type WalletChallengeDto,
} from "@estuary/shared";

export type Cip30EnabledApi = {
  getNetworkId: () => Promise<number>;
  getChangeAddress: () => Promise<string>;
  getUsedAddresses?: () => Promise<string[]>;
  getUnusedAddresses?: () => Promise<string[]>;
  getBalance: () => Promise<string>;
  getUtxos?: () => Promise<string[] | undefined>;
  signTx: (tx: string, partialSign?: boolean) => Promise<string>;
  signData: (addr: string, payloadHex: string) => Promise<{ key: string; signature: string }>;
  submitTx?: (tx: string) => Promise<string>;
};

export type Cip30WalletProvider = {
  name?: string;
  icon?: string;
  apiVersion?: string;
  enable: () => Promise<Cip30EnabledApi>;
  isEnabled: () => Promise<boolean>;
};

export type DetectedWallet = {
  id: string;
  name: string;
  icon?: string;
  provider: Cip30WalletProvider;
};

export type ConnectedWalletSession = {
  walletId: string;
  api: Cip30EnabledApi;
  rawHexAddress: string;
  association: WalletAssociationDto;
  utxoCount: number;
};

const PRIORITY_WALLET_IDS = [
  "lace",
  "eternl",
  "vespr",
  "nami",
  "typhoncip30",
  "gerowallet",
  "begin",
  "nufi",
];

export const WALLET_STORAGE_KEY = "estuary_cip30_wallet_id";

export function detectInstalledWallets(): DetectedWallet[] {
  const cardano = (window as unknown as { cardano?: Record<string, Cip30WalletProvider> })
    .cardano;
  if (!cardano) return [];

  const seen = new Set<string>();
  const detected: DetectedWallet[] = [];

  const addIfValid = (id: string) => {
    if (seen.has(id)) return;
    const prov = cardano[id];
    if (prov && typeof prov.enable === "function") {
      seen.add(id);
      detected.push({
        id,
        name: prov.name || (id === "lace" ? "Lace" : id),
        icon: prov.icon,
        provider: prov,
      });
    }
  };

  for (const id of PRIORITY_WALLET_IDS) addIfValid(id);
  for (const key of Object.keys(cardano)) addIfValid(key);

  return detected;
}

export async function connectAndAssociateWallet(
  walletId: string,
  apiBase: string,
  options: { verifyOwnership: boolean } = { verifyOwnership: true },
): Promise<ConnectedWalletSession> {
  const wallets = detectInstalledWallets();
  const target = wallets.find((w) => w.id === walletId);
  if (!target) {
    throw new Error(`CIP-30 wallet "${walletId}" not found in window.cardano`);
  }

  const api = await target.provider.enable();
  const [networkId, rawHexAddress, balanceCbor, utxos] = await Promise.all([
    api.getNetworkId(),
    api.getChangeAddress().then(async (addr) => {
      if (addr) return addr;
      const used = (await api.getUsedAddresses?.()) ?? [];
      return used[0] ?? "";
    }),
    api.getBalance(),
    api.getUtxos ? api.getUtxos().catch(() => []) : Promise.resolve([]),
  ]);

  if (!rawHexAddress) {
    throw new Error(`${target.name} returned no address`);
  }

  // Decode locally first so UI works even if API challenge fails
  cip30HexToBech32(rawHexAddress);
  const balanceLovelace = decodeCip30BalanceLovelace(balanceCbor).toString();

  let nonce: string | undefined;
  let cip8Signature: { key: string; signature: string } | undefined;

  if (options.verifyOwnership && typeof api.signData === "function") {
    const chRes = await fetch(`${apiBase}/api/v1/wallets/challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawHexAddress, walletName: target.id }),
    });
    if (chRes.ok) {
      const ch = (await chRes.json()) as WalletChallengeDto;
      try {
        cip8Signature = await api.signData(rawHexAddress, ch.payloadHex);
        nonce = ch.nonce;
      } catch {
        // User declined CIP-8 signData prompt: continue as unverified CIP-30 session.
      }
    }
  }

  const assocRes = await fetch(`${apiBase}/api/v1/wallets/associate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      rawHexAddress,
      walletName: target.id,
      networkId,
      balanceLovelace,
      nonce,
      cip8Signature,
    }),
  });
  if (!assocRes.ok) {
    throw new Error(`Wallet association failed (HTTP ${assocRes.status})`);
  }
  const association = (await assocRes.json()) as WalletAssociationDto;
  try {
    localStorage.setItem(WALLET_STORAGE_KEY, target.id);
  } catch {
    // ignore storage errors
  }

  return {
    walletId: target.id,
    api,
    rawHexAddress,
    association,
    utxoCount: utxos?.length ?? 0,
  };
}

export async function verifyConnectedWalletOwnership(
  session: ConnectedWalletSession,
  apiBase: string,
): Promise<WalletAssociationDto> {
  const chRes = await fetch(`${apiBase}/api/v1/wallets/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      rawHexAddress: session.rawHexAddress,
      walletName: session.walletId,
    }),
  });
  if (!chRes.ok) {
    throw new Error(`Challenge failed (HTTP ${chRes.status})`);
  }
  const ch = (await chRes.json()) as WalletChallengeDto;
  const cip8Signature = await session.api.signData(session.rawHexAddress, ch.payloadHex);

  const assocRes = await fetch(`${apiBase}/api/v1/wallets/associate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      rawHexAddress: session.rawHexAddress,
      walletName: session.walletId,
      networkId: session.association.networkId,
      balanceLovelace: session.association.balanceLovelace,
      nonce: ch.nonce,
      cip8Signature,
    }),
  });
  if (!assocRes.ok) {
    throw new Error(`Verification failed (HTTP ${assocRes.status})`);
  }
  return (await assocRes.json()) as WalletAssociationDto;
}
