import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  COINS,
  convertUsd,
  createPrimusServer,
  findCoin,
  priceDirection,
  type PricePayload,
} from "../server/api";
import { PrimusService } from "../server/primus";

const FIXED_NOW = 1_767_268_800_000;
let clock = FIXED_NOW;
const now = () => clock;
const HITS = { count: 0 };

let fixture: Server;
let fixtureUrl: string;
let primus: PrimusService;
let api: Server;
let apiUrl: string;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function shutdown(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function get(pathname: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${apiUrl}${pathname}`, { headers: { accept: "application/json" } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  fixture = createServer((req, res) => {
    HITS.count += 1;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const id = url.searchParams.get("ids") ?? "bitcoin";
    const table: Record<string, { usd: number; usd_24h_change: number; last_updated_at: number }> = {
      bitcoin: { usd: 48959, usd_24h_change: -1.31, last_updated_at: 1767268800 },
      ethereum: { usd: 3120.55, usd_24h_change: 2.44, last_updated_at: 1767268795 },
      solana: { usd: 152.33, usd_24h_change: 3.1, last_updated_at: 1767268790 },
    };
    const quote =
      id === "dogecoin"
        ? undefined
        : (table[id] ?? { usd: 2.5, usd_24h_change: 0.42, last_updated_at: 1767268780 });
    res.writeHead(quote ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(quote ? { [id]: quote } : { error: "not found" }));
  });
  fixtureUrl = `${await listen(fixture)}/simple/price`;
  primus = new PrimusService({ scope: "ticker-test", now });
  api = createPrimusServer({
    primus,
    priceUrl: (coin) => `${fixtureUrl}?ids=${coin.id}`,
    now,
  });
  apiUrl = await listen(api);
});

afterAll(async () => {
  await shutdown(api);
  await shutdown(fixture);
  await primus.close();
});

describe("ticker helpers", () => {
  it("resolves the supported coin list", () => {
    expect(COINS.length).toBeGreaterThanOrEqual(8);
    expect(findCoin("bitcoin")).toEqual({ id: "bitcoin", symbol: "BTC", name: "Bitcoin" });
    expect(findCoin("avalanche-2")?.symbol).toBe("AVAX");
    expect(findCoin("nope")).toBeUndefined();
  });

  it("classifies 24h movement and converts amounts", () => {
    expect(priceDirection(1.2)).toBe("up");
    expect(priceDirection(-1.31)).toBe("down");
    expect(priceDirection(0.00001)).toBe("flat");
    expect(convertUsd(2, 48959)).toBe(97918);
    expect(convertUsd(Number.NaN, 10)).toBe(0);
  });
});

describe("GET /api/primus/price", () => {
  it("returns an attested quote matching the fixture", async () => {
    HITS.count = 0;
    const res = await get("/api/primus/price?coin=bitcoin");
    expect(res.status).toBe(200);
    const body = res.body as PricePayload & {
      attestation: { data: string; signatures: string[]; request: { url: string; method: string }; timestamp: number };
      verification: { valid: boolean; signer: string | null; signerKind: string };
    };
    expect(body.ok).toBe(true);
    expect(body.coin).toEqual({ id: "bitcoin", symbol: "BTC", name: "Bitcoin" });
    expect(body.quote).toEqual({ usd: 48959, change24h: -1.31, updatedAt: 1767268800 });
    expect(body.mode).toBe("local");
    expect(body.verification.valid).toBe(true);
    expect(body.verification.signerKind).toBe("local");
    expect(body.verification.signer).toBe(body.attestorAddress);
    expect(body.attestation.request.url).toContain("ids=bitcoin");
    expect(body.attestation.request.url.startsWith(fixtureUrl)).toBe(true);
    expect(body.attestation.signatures[0]).toMatch(/^0x[0-9a-f]{130}$/i);
    const signed = JSON.parse(body.attestation.data) as Record<string, unknown>;
    expect(signed).toEqual({ usd: 48959, change24h: -1.31, updatedAt: 1767268800 });
    expect(primus.verify(body.attestation as never).valid).toBe(true);
    expect(HITS.count).toBe(1);
  });

  it("serves per-coin quotes and caches them for the TTL", async () => {
    const eth = (await get("/api/primus/price?coin=ethereum")).body as PricePayload;
    expect(eth.coin.symbol).toBe("ETH");
    expect(eth.quote.usd).toBe(3120.55);
    expect((eth.verification as { valid: boolean }).valid).toBe(true);

    HITS.count = 0;
    const first = (await get("/api/primus/price?coin=solana")).body as PricePayload;
    expect(first.coin.id).toBe("solana");
    expect(HITS.count).toBe(1);
  });

  it("re-attests after the TTL or with fresh=1", async () => {
    HITS.count = 0;
    const first = (await get("/api/primus/price?coin=cardano")).body as PricePayload;
    const cached = (await get("/api/primus/price?coin=cardano")).body as PricePayload;
    expect(HITS.count).toBe(1);
    expect(JSON.stringify(cached.attestation)).toBe(JSON.stringify(first.attestation));

    clock += 31_000;
    const stale = (await get("/api/primus/price?coin=cardano")).body as PricePayload;
    expect(HITS.count).toBe(2);
    expect(JSON.stringify(stale.attestation)).not.toBe(JSON.stringify(first.attestation));

    clock += 100;
    const fresh = (await get("/api/primus/price?coin=cardano&fresh=1")).body as PricePayload;
    expect(HITS.count).toBe(3);
    expect((fresh.verification as { valid: boolean }).valid).toBe(true);
  });

  it("rejects unknown coins without hitting the upstream", async () => {
    HITS.count = 0;
    const res = await get("/api/primus/price?coin=atlantiscoin");
    expect(res.status).toBe(404);
    expect((res.body as { error: { code: string } }).error.code).toBe("unknown_coin");
    expect(HITS.count).toBe(0);
  });

  it("reports upstream failures as 404 and wrong methods as 405", async () => {
    const missing = await get("/api/primus/price?coin=dogecoin");
    expect(missing.status).toBe(404);
    expect((missing.body as { error: { code: string } }).error.code).toBe("upstream_not_found");

    const post = await fetch(`${apiUrl}/api/primus/price?coin=bitcoin`, { method: "POST" });
    expect(post.status).toBe(405);

    const unknown = await get("/api/nope");
    expect(unknown.status).toBe(404);
    expect((unknown.body as { error: { code: string } }).error.code).toBe("not_found");
  });
});
