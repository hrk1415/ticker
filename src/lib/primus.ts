/** Client-side access to Ticker's Primus zkTLS API. */

export interface Coin {
  id: string;
  symbol: string;
  name: string;
}

export interface PriceQuote {
  usd: number;
  change24h: number;
  updatedAt: number;
}

export interface PrimusStatus {
  scope: string;
  networkConfigured: boolean;
  strict: boolean;
  algoMode: "auto" | "native" | "wasm";
  localAttestorAddress: string;
  padoAddress: string;
  padoTestAddress: string;
  fallbackReason: string | null;
}

export interface PriceAttestation {
  ok: true;
  coin: Coin;
  quote: PriceQuote;
  attestation: {
    data: string;
    timestamp: number;
    signatures: string[];
    request: { url: string; method: string };
    additionParams: string;
  };
  verification: { valid: boolean; signer?: string | null };
  mode: "primus-network" | "local";
  modeLabel: string;
  attestorAddress: string;
  fallbackReason: string | null;
  cachedAt: string;
}

export const COINS: Coin[] = [
  { id: "bitcoin", symbol: "BTC", name: "Bitcoin" },
  { id: "ethereum", symbol: "ETH", name: "Ethereum" },
  { id: "solana", symbol: "SOL", name: "Solana" },
  { id: "cardano", symbol: "ADA", name: "Cardano" },
  { id: "dogecoin", symbol: "DOGE", name: "Dogecoin" },
  { id: "chainlink", symbol: "LINK", name: "Chainlink" },
  { id: "ripple", symbol: "XRP", name: "XRP" },
  { id: "litecoin", symbol: "LTC", name: "Litecoin" },
  { id: "polkadot", symbol: "DOT", name: "Polkadot" },
  { id: "avalanche-2", symbol: "AVAX", name: "Avalanche" },
];

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(pathname: string): Promise<T> {
  const response = await fetch(pathname, { headers: { Accept: "application/json" } });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // handled below
  }
  if (!response.ok) {
    const record = (body && typeof body === "object" ? body : {}) as {
      error?: { code?: string; message?: string };
    };
    throw new ApiError(
      response.status,
      record.error?.code ?? "request_failed",
      record.error?.message ?? `Request failed with HTTP ${response.status}`,
    );
  }
  return body as T;
}

export function fetchPrimusStatus(): Promise<PrimusStatus> {
  return requestJson<PrimusStatus>("/api/primus/status");
}

export function fetchPrice(coin: string, fresh = false): Promise<PriceAttestation> {
  const query = new URLSearchParams({ coin });
  if (fresh) query.set("fresh", "1");
  return requestJson<PriceAttestation>(`/api/primus/price?${query.toString()}`);
}
