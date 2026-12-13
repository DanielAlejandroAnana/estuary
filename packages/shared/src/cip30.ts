// Browser- and Node-safe CIP-30 Bech32 address & CBOR balance decoders (no Buffer / WASM).

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= GEN[i]!;
    }
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const res: number[] = [];
  for (let i = 0; i < hrp.length; i++) res.push(hrp.charCodeAt(i) >>> 5);
  res.push(0);
  for (let i = 0; i < hrp.length; i++) res.push(hrp.charCodeAt(i) & 31);
  return res;
}

function createChecksum(hrp: string, data: number[]): number[] {
  const values = hrpExpand(hrp).concat(data).concat([0, 0, 0, 0, 0, 0]);
  const mod = polymod(values) ^ 1;
  const ret: number[] = [];
  for (let p = 0; p < 6; p++) ret.push((mod >>> (5 * (5 - p))) & 31);
  return ret;
}

function convertBits(data: Uint8Array, fromBits: number, toBits: number, pad = true): number[] {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >>> bits) & maxv);
    }
  }
  if (pad && bits > 0) {
    ret.push((acc << (toBits - bits)) & maxv);
  }
  return ret;
}

export function encodeBech32(hrp: string, bytes: Uint8Array): string {
  const data = convertBits(bytes, 8, 5, true);
  const combined = data.concat(createChecksum(hrp, data));
  let out = `${hrp}1`;
  for (const d of combined) out += BECH32_CHARSET[d];
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error(`Invalid hex string: "${hex.slice(0, 24)}"`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function utf8ToHex(text: string): string {
  return bytesToHex(new TextEncoder().encode(text));
}

/**
 * Decodes a CIP-30 hex-encoded Shelley address into Bech32 (`addr_test1...` / `addr1...`
 * or `stake_test1...` / `stake1...`), `networkId`, and 28-byte payment key hash when present.
 */
export function cip30HexToBech32(hexAddress: string): {
  bech32: string;
  networkId: 0 | 1;
  paymentKeyHash: string | null;
} {
  const bytes = hexToBytes(hexAddress);
  if (bytes.length < 29) {
    throw new Error(`CIP-30 address too short (${bytes.length} bytes)`);
  }
  const header = bytes[0]!;
  const addrType = (header >>> 4) & 0x0f;
  const networkNibble = header & 0x0f;
  const networkId: 0 | 1 = networkNibble === 1 ? 1 : 0;

  const isReward = addrType === 0x0e || addrType === 0x0f;
  const hrp = isReward
    ? networkId === 1
      ? "stake"
      : "stake_test"
    : networkId === 1
      ? "addr"
      : "addr_test";

  const paymentKeyHash = !isReward ? bytesToHex(bytes.slice(1, 29)) : null;
  return {
    bech32: encodeBech32(hrp, bytes),
    networkId,
    paymentKeyHash,
  };
}

/**
 * Decodes CIP-30 `wallet.getBalance()` CBOR hex (`Value = coin | [coin, multiasset]`)
 * and returns the Lovelace quantity as `bigint`.
 */
export function decodeCip30BalanceLovelace(cborHex: string): bigint {
  const bytes = hexToBytes(cborHex);
  if (bytes.length === 0) return 0n;

  let offset = 0;
  // Array of 2: [coin, multiasset] -> 0x82
  if (bytes[0] === 0x82) {
    offset = 1;
  }

  const head = bytes[offset];
  if (head === undefined) return 0n;
  const major = (head >>> 5) & 0x07;
  const info = head & 0x1f;
  if (major !== 0) {
    throw new Error(`Unexpected CBOR major type ${major} for balance coin`);
  }

  if (info < 24) return BigInt(info);
  const readUint = (byteCount: number): bigint => {
    let val = 0n;
    for (let i = 0; i < byteCount; i++) {
      const b = bytes[offset + 1 + i];
      if (b === undefined) throw new Error("Truncated CBOR unsigned int");
      val = (val << 8n) | BigInt(b);
    }
    return val;
  };
  if (info === 24) return readUint(1);
  if (info === 25) return readUint(2);
  if (info === 26) return readUint(4);
  if (info === 27) return readUint(8);
  throw new Error(`Unsupported CBOR additional info ${info} for balance coin`);
}

// ------------------------- PHASE 3 WALLET & NETWORK DTOs -------------------------

export type WalletChallengeDto = {
  bech32Address: string;
  nonce: string;
  message: string;
  payloadHex: string;
};

export type WalletAssociationDto = {
  bech32Address: string;
  rawHexAddress: string;
  paymentKeyHash: string | null;
  walletName: string;
  networkId: number;
  expectedNetworkId: number;
  networkMismatch: boolean;
  balanceLovelace: string;
  verified: boolean;
  connectedAt: string;
  updatedAt: string;
};

export type NetworkMode = "yaci-devnet" | "demeter-preprod" | "demo";

export type NetworkStatusDto = {
  mode: NetworkMode;
  cardanoNetwork: string;
  expectedNetworkId: 0 | 1;
  reachable: boolean;
  httpStatus: number | null;
  latestBlock: { slot: number; height: number; hash: string } | null;
  blueprintReady: boolean;
  settingsDeployed: boolean;
  diagnostic: string;
};
