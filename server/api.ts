/** Pure Node.js HTTP handler for Ticker's Primus zkTLS API. Mounted on `/api`.
 *
 * Endpoints:
 *   GET /api/primus/status                       -> attestor mode & configuration
 *   GET /api/primus/price?coin=bitcoin&fresh=1   -> attested USD spot price snapshot
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  AttestorError,
  createPrimusServiceFromEnv,
  PrimusService,
  type AttestOutcome,
} from "./primus";
import { buildOnchainCalldata } from "./onchain";

export interface Coin {
  id: string;
  symbol: string;
  name: string;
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

export const DEFAULT_COIN = "bitcoin";
export const CACHE_TTL_MS = 30_000;

export function findCoin(id: string): Coin | undefined {
  return COINS.find((coin) => coin.id === id);
}

export function priceUrlFor(coin: Coin): string {
  const params = new URLSearchParams({
    ids: coin.id,
    vs_currencies: "usd",
    include_24hr_change: "true",
    include_last_updated_at: "true",
  });
  return `https://api.coingecko.com/api/v3/simple/price?${params.toString()}`;
}

export type PriceDirection = "up" | "down" | "flat";

export function priceDirection(change24h: number): PriceDirection {
  if (change24h > 0.0001) return "up";
  if (change24h < -0.0001) return "down";
  return "flat";
}

export function convertUsd(amount: number, usdPrice: number): number {
  if (!Number.isFinite(amount) || !Number.isFinite(usdPrice)) return 0;
  return amount * usdPrice;
}

export interface PriceQuote {
  usd: number;
  change24h: number;
  updatedAt: number;
}

export interface PricePayload {
  ok: true;
  coin: Coin;
  quote: PriceQuote;
  attestation: unknown;
  verification: unknown;
  mode: "primus-network" | "local";
  modeLabel: string;
  attestorAddress: string;
  fallbackReason: string | null;
  cachedAt: string;
}

export interface PrimusApiHandlerOptions {
  primus?: PrimusService;
  /** Override the per-coin upstream URL (tests point this at a loopback fixture). */
  priceUrl?: (coin: Coin) => string;
  now?: () => number;
  ttlMs?: number;
}

export interface PrimusApiHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<void>;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    "cache-control": "no-store",
  });
  res.end(payload);
}

export function createPrimusApiHandler(options: PrimusApiHandlerOptions = {}): PrimusApiHandler {
  const primus = options.primus ?? createPrimusServiceFromEnv("ticker");
  const priceUrl = options.priceUrl ?? priceUrlFor;
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS;
  const cache = new Map<string, { expiresAt: number; payload: PricePayload }>();

  async function attestCoinGecko(coin: Coin): Promise<AttestOutcome> {
    return primus.attest({
      request: { url: priceUrl(coin), method: "GET", headers: { accept: "application/json" } },
      resolves: [
        { keyName: "usd", parseType: "json", parsePath: `$.${coin.id}.usd` },
        { keyName: "change24h", parseType: "json", parsePath: `$.${coin.id}.usd_24h_change` },
        { keyName: "updatedAt", parseType: "json", parsePath: `$.${coin.id}.last_updated_at` },
      ],
      conditions: [[{ field: "usd", op: ">", value: "0" }]],
      recipient: "0x00000000000000000000000000000000000000aa",
      additionParams: { app: "ticker", purpose: "spot-price", coin: coin.id },
    });
  }

const PAPRIKA_IDS: Record<string, string> = {
  bitcoin: "btc-bitcoin",
  ethereum: "eth-ethereum",
  solana: "sol-solana",
  cardano: "ada-cardano",
  dogecoin: "doge-dogecoin",
  chainlink: "link-chainlink",
  ripple: "xrp-xrp",
  litecoin: "ltc-litecoin",
  polkadot: "dot-polkadot",
  "avalanche-2": "avax-avalanche",
};

function parseUpdatedAt(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return Math.floor(fallbackMs / 1000);
}

  async function attestCoinPaprika(coin: Coin): Promise<AttestOutcome> {
    const paprikaId = PAPRIKA_IDS[coin.id] ?? `${coin.symbol.toLowerCase()}-${coin.id}`;
    const fallbackUrl = `https://api.coinpaprika.com/v1/tickers/${encodeURIComponent(paprikaId)}`;
    return primus.attest({
      request: { url: fallbackUrl, method: "GET", headers: { accept: "application/json" } },
      resolves: [
        { keyName: "usd", parseType: "json", parsePath: "$.quotes.USD.price" },
        { keyName: "change24h", parseType: "json", parsePath: "$.quotes.USD.percent_change_24h" },
        { keyName: "updatedAt", parseType: "json", parsePath: "$.last_updated" },
      ],
      conditions: [[{ field: "usd", op: ">", value: "0" }]],
      recipient: "0x00000000000000000000000000000000000000aa",
      additionParams: { app: "ticker", purpose: "spot-price-paprika", coin: coin.id },
    });
  }

  async function attestCoinbase(coin: Coin): Promise<AttestOutcome> {
    const sym = coin.symbol.toUpperCase();
    const fallbackUrl = `https://api.coinbase.com/v2/prices/${encodeURIComponent(sym)}-USD/spot`;
    return primus.attest({
      request: { url: fallbackUrl, method: "GET", headers: { accept: "application/json" } },
      resolves: [{ keyName: "usd", parseType: "json", parsePath: "$.data.amount" }],
      conditions: [[{ field: "usd", op: ">", value: "0" }]],
      recipient: "0x00000000000000000000000000000000000000aa",
      additionParams: { app: "ticker", purpose: "spot-price-coinbase", coin: coin.id },
    });
  }

  async function buildPrice(coin: Coin, fresh: boolean): Promise<PricePayload> {
    const cached = cache.get(coin.id);
    if (!fresh && cached && cached.expiresAt > now()) return cached.payload;

    let outcome: AttestOutcome;
    try {
      outcome = await attestCoinGecko(coin);
    } catch (error) {
      if (cached) return cached.payload;
      if (!options.priceUrl) {
        try {
          outcome = await attestCoinPaprika(coin);
        } catch {
          outcome = await attestCoinbase(coin);
        }
      } else {
        throw error;
      }
    }

    const parsed = (() => {
      try {
        return JSON.parse(String(outcome.attestation.data ?? "{}")) as Record<string, unknown>;
      } catch {
        return {} as Record<string, unknown>;
      }
    })();

    const payload: PricePayload = {
      ok: true,
      coin,
      quote: {
        usd: Number(parsed.usd ?? 0),
        change24h: Number(parsed.change24h ?? 0),
        updatedAt: parseUpdatedAt(parsed.updatedAt, now()),
      },
      attestation: outcome.attestation,
      verification: outcome.verification,
      mode: outcome.mode,
      modeLabel: outcome.modeLabel,
      attestorAddress: outcome.attestorAddress,
      fallbackReason: outcome.fallbackReason,
      cachedAt: new Date(now()).toISOString(),
    };
    cache.set(coin.id, { expiresAt: now() + ttlMs, payload });
    return payload;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (pathname === "/api/primus/status") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "Use GET." } });
        return;
      }
      sendJson(res, 200, primus.status());
      return;
    }

    if (pathname === "/api/primus/price") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "Use GET." } });
        return;
      }
      const coin = findCoin(url.searchParams.get("coin") ?? DEFAULT_COIN);
      if (!coin) {
        sendJson(res, 404, {
          error: { code: "unknown_coin", message: "Ticker does not cover that coin." },
        });
        return;
      }
      try {
        const fresh = url.searchParams.get("fresh") === "1";
        sendJson(res, 200, await buildPrice(coin, fresh));
      } catch (error) {
        const status = error instanceof AttestorError && error.code === "upstream_not_found" ? 404 : 502;
        sendJson(res, status, {
          error: {
            code: error instanceof AttestorError ? error.code : "attestation_failed",
            message:
              error instanceof Error ? error.message : "The price attestation could not be created.",
          },
        });
      }
      return;
    }

    if (pathname === "/api/primus/onchain-calldata") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "Use GET." } });
        return;
      }
      const coin = findCoin(url.searchParams.get("coin") ?? DEFAULT_COIN);
      if (!coin) {
        sendJson(res, 404, {
          error: { code: "unknown_coin", message: "Ticker does not cover that coin." },
        });
        return;
      }
      try {
        const fresh = url.searchParams.get("fresh") === "1";
        const pricePayload = await buildPrice(coin, fresh);
        const onchain = buildOnchainCalldata(
          pricePayload.attestation as AttestOutcome["attestation"],
          "TickerPriceOracle",
          "contracts/TickerPriceOracle.sol",
        );
        sendJson(res, 200, { ok: true, coin: pricePayload.coin, quote: pricePayload.quote, onchain });
      } catch (error) {
        const status = error instanceof AttestorError && error.code === "upstream_not_found" ? 404 : 502;
        sendJson(res, status, {
          error: {
            code: error instanceof AttestorError ? error.code : "attestation_failed",
            message: error instanceof Error ? error.message : "Could not encode on-chain calldata.",
          },
        });
      }
      return;
    }

    sendJson(res, 404, { error: { code: "not_found", message: "Unknown Primus API endpoint." } });
  }

  return Object.assign(handle, {
    close: async () => {
      await primus.close();
    },
  });
}

export function createPrimusServer(options: PrimusApiHandlerOptions = {}): ReturnType<typeof createServer> {
  const handle = createPrimusApiHandler(options);
  return createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.writableEnded) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "internal_error", message: "Internal server error." } }));
      }
    });
  });
}
