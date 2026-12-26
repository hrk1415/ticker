# Ticker

A spot-price card with a receipt. Pick one of ten coins and Ticker's server-side **Primus zkTLS** attestor fetches the live USD quote from CoinGecko and signs the exact price, 24-hour change and market update time it saw. A built-in converter multiplies any amount by the attested price, and the proof panel lets anyone inspect the signed numbers later.

Local demo attestor works out of the box (no keys). Real Primus Network mode activates when `PRIMUS_APP_ID` + `PRIMUS_APP_SECRET` are configured.

## Run it

```bash
npm install
npm run dev        # http://localhost:5186 (Vite + /api mounted)
```

```bash
npm test           # 7 unit tests (price/direction/conversion helpers + API handler)
npm run build      # tsc --noEmit && vite build -> dist/
npm start          # tsx server/serve.ts: built dist + API on :5186 (override with PORT)
npm run preview    # Vite preview of dist on :5186
```

## How it works

- **Ten coins**: Bitcoin (BTC), Ethereum (ETH), Solana (SOL), Cardano (ADA), Dogecoin (DOGE), Chainlink (LINK), XRP, Litecoin (LTC), Polkadot (DOT) and Avalanche (AVAX), keyed by CoinGecko ids (`bitcoin`, `ethereum`, `solana`, `cardano`, `dogecoin`, `chainlink`, `ripple`, `litecoin`, `polkadot`, `avalanche-2`). Bitcoin is the default.
- **Upstream request**: `GET https://api.coingecko.com/api/v3/simple/price?ids=<id>&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`.
- **Cache**: one attested quote per coin, kept for 30 seconds. `?fresh=1` (the **Fresh attestation** button) bypasses the cache and creates a new attestation with a new timestamp/signature.
- **Display helpers** (`src/lib/money.ts`): USD formatting, signed percentage formatting, absolute market-update time formatting, direction (`up` / `down` / `flat` with a small epsilon) and amount conversion (`amount × usd`).
- **Converter**: enter any non-negative amount of the selected coin to see its USD value at the attested price; invalid or negative input is treated as 0.
- **Proof panel**: attestor address, attested-at time, source (`coingecko.com`), snapshot time, mode and the decoded signed JSON fields.
- **Errors**: unknown coin ids return `404 unknown_coin` without calling CoinGecko; upstream missing → `404 upstream_not_found`; other upstream/attestation failures return `502` with the attestor error code.

## Primus zkTLS

| Endpoint | Purpose |
| --- | --- |
| `GET /api/primus/status` | Attestor scope, configured mode, strict flag, PADO addresses, fallback reason. |
| `GET /api/primus/price?coin=<id>&fresh=1` | Attested USD spot quote for a coin (`coin` defaults to `bitcoin`). |

**Signed fields** (JSONPath resolves against the CoinGecko response, where `<id>` is the coin id): `usd` ← `$.<id>.usd`, `change24h` ← `$.<id>.usd_24h_change`, `updatedAt` ← `$.<id>.last_updated_at`. Condition: `usd > 0`. `additionParams`: `{ app: "ticker", purpose: "spot-price", coin }`.

**Response shape**: `{ ok, coin: { id, symbol, name }, quote: { usd, change24h, updatedAt }, attestation, verification, mode, modeLabel, attestorAddress, fallbackReason, cachedAt }`.

### Attestor modes

| Mode | When | Signer |
| --- | --- | --- |
| `local` | Default — no Primus credentials | Deterministic demo key derived from `keccak256("primus-local-demo-attestor:v1:ticker")`; performs the real HTTPS fetch, JSONPath extraction and verification. |
| `primus-network` | `PRIMUS_APP_ID` + `PRIMUS_APP_SECRET` set | Real `@primuslabs/zktls-core-sdk`; signed by the PADO attestor address. |

Environment variables read by `createPrimusServiceFromEnv("ticker")`:

| Variable | Meaning |
| --- | --- |
| `PRIMUS_APP_ID`, `PRIMUS_APP_SECRET` | Primus Network credentials; both required for network mode. |
| `PRIMUS_STRICT=1` | Disable fallback to the local attestor (network errors become HTTP 502). |
| `PRIMUS_ALGO_MODE` | `wasm` (default), `native` or `auto` for the SDK prover. |
| `PRIMUS_TIMEOUT_MS` | Attestation timeout in milliseconds (SDK default otherwise). |
| `PRIMUS_LOCAL_PRIVATE_KEY` | Optional EVM key for the local demo attestor (hex, with or without `0x`). |

Both modes use the same verification path (`verification.valid`, `signer`, `signerKind`); the top pill and proof panel label the signer as **Local demo attestor** or **Primus Network**.

## Project layout

```
server/
  primus.ts      Primus-format core: local + network attestors, ECDSA signing, verification
  api.ts         /api/primus/* handler (CoinGecko attestation, coin list, cache, errors)
  serve.ts       production server: dist/ + API on PORT (default 5186)
src/
  lib/primus.ts  typed client + COINS list for the UI
  lib/money.ts   USD/percent/time formatting, direction, conversion
  App.tsx        coin chips, price card, 24h delta, converter, proof panel
  styles.css     graphite / lime-gold market aesthetic
tests/
  api.test.ts    helper tests + handler tests against a loopback CoinGecko fixture
```

Price source: [CoinGecko](https://www.coingecko.com/en/api) public simple/price API (no key required for demo traffic). No client-side persistence.
