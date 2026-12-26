import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Coins,
  Minus,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import {
  ApiError,
  COINS,
  fetchPrice,
  fetchPrimusStatus,
  type PriceAttestation,
  type PrimusStatus,
} from "./lib/primus";
import {
  convertUsd,
  direction,
  formatPct,
  formatUpdatedAt,
  formatUsd,
} from "./lib/money";

function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export default function App() {
  const [coinId, setCoinId] = useState("bitcoin");
  const [data, setData] = useState<PriceAttestation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<PrimusStatus | null>(null);
  const [amount, setAmount] = useState("1");
  const requestId = useRef(0);

  useEffect(() => {
    fetchPrimusStatus()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const load = useCallback(async (id: string, fresh: boolean) => {
    const ticket = ++requestId.current;
    setLoading(true);
    setError(null);
    try {
      const next = await fetchPrice(id, fresh);
      if (ticket === requestId.current) setData(next);
    } catch (err) {
      if (ticket === requestId.current) {
        setError(err instanceof ApiError ? err.message : "Could not reach the attestor.");
      }
    } finally {
      if (ticket === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(coinId, false);
  }, [coinId, load]);

  const attested = data?.verification?.valid === true;
  const parsedAmount = Number(amount);
  const safeAmount = Number.isFinite(parsedAmount) && parsedAmount >= 0 ? parsedAmount : 0;
  const converted = data ? convertUsd(safeAmount, data.quote.usd) : 0;
  const dir = data ? direction(data.quote.change24h) : "flat";

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <TrendingUp size={19} />
          </span>
          <div>
            <h1>Ticker</h1>
            <p>Attested price snapshots</p>
          </div>
        </div>
        <span className="primus-pill" title={status?.fallbackReason ?? "Primus zkTLS"}>
          <ShieldCheck size={14} aria-hidden="true" />
          {status?.networkConfigured && !status.fallbackReason
            ? "Primus Network"
            : "Primus zkTLS · demo attestor"}
        </span>
      </header>

      <main className="main">
        <section className="hero">
          <p className="eyebrow">Primus zkTLS · market data</p>
          <h2>Prices you can take to the bank.</h2>
          <p className="lede">
            Ticker&rsquo;s attestor fetches a live USD quote from CoinGecko and signs the exact
            numbers it saw. The card below shows the verified snapshot, its age, and who sealed
            it.
          </p>
        </section>

        <section className="coin-bar" role="group" aria-label="Coins">
          {COINS.map((coin) => (
            <button
              key={coin.id}
              type="button"
              className={`coin-chip${coin.id === coinId ? " is-active" : ""}`}
              onClick={() => setCoinId(coin.id)}
              aria-pressed={coin.id === coinId}
            >
              <span className="coin-sym">{coin.symbol}</span>
              <span className="coin-name">{coin.name}</span>
            </button>
          ))}
        </section>

        <section className="panel" aria-live="polite">
          {loading && !data && (
            <div className="state">
              <span className="spinner" aria-hidden="true" />
              <p>Attesting today&rsquo;s quote…</p>
            </div>
          )}

          {error && (
            <div className="state state-error" role="alert">
              <p className="state-title">Quote unavailable</p>
              <p className="state-detail">{error}</p>
              <button type="button" className="btn" onClick={() => void load(coinId, true)}>
                Try again
              </button>
            </div>
          )}

          {data && !error && (
            <>
              <div className="quote-top">
                <div className="quote-id">
                  <span className="quote-symbol" aria-hidden="true">
                    <Coins size={20} />
                  </span>
                  <div>
                    <div className="quote-name">{data.coin.name}</div>
                    <div className="quote-ticker">
                      {data.coin.symbol} / USD · {data.coin.id}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void load(coinId, true)}
                  disabled={loading}
                >
                  <RefreshCw size={14} className={loading ? "spin" : ""} aria-hidden="true" />
                  Fresh attestation
                </button>
              </div>

              <div className="quote-main">
                <div>
                  <div className="big-price">{formatUsd(data.quote.usd)}</div>
                  <div className="quote-meta">
                    <span className={`delta delta-${dir}`}>
                      {dir === "up" ? (
                        <ArrowUpRight size={15} aria-hidden="true" />
                      ) : dir === "down" ? (
                        <ArrowDownRight size={15} aria-hidden="true" />
                      ) : (
                        <Minus size={15} aria-hidden="true" />
                      )}
                      {formatPct(data.quote.change24h)} <small>24h</small>
                    </span>
                    <span className="quote-updated">
                      Market updated {formatUpdatedAt(data.quote.updatedAt)}
                    </span>
                  </div>
                </div>

                <div className="converter">
                  <label className="converter-label" htmlFor="amount">
                    Convert at the attested price
                  </label>
                  <div className="converter-row">
                    <div className="converter-field">
                      <input
                        id="amount"
                        type="number"
                        min="0"
                        step="any"
                        inputMode="decimal"
                        value={amount}
                        onChange={(event) => setAmount(event.target.value)}
                      />
                      <span>{data.coin.symbol}</span>
                    </div>
                    <ArrowRight size={16} className="converter-arrow" aria-hidden="true" />
                    <output className="converter-out" htmlFor="amount">
                      {formatUsd(converted)}
                    </output>
                  </div>
                </div>
              </div>

              <div className="proof">
                <div className="proof-head">
                  <span className={`seal${attested ? " is-valid" : ""}`}>
                    <ShieldCheck size={15} aria-hidden="true" />
                    {attested ? "Verified by Primus zkTLS" : "Verification failed"}
                  </span>
                  <span className="mode-tag" title={data.modeLabel}>
                    {data.mode === "primus-network" ? "Primus Network" : "Local demo attestor"}
                  </span>
                </div>
                <dl className="proof-grid">
                  <div>
                    <dt>Attestor</dt>
                    <dd title={data.attestorAddress}>{shortAddress(data.attestorAddress)}</dd>
                  </div>
                  <div>
                    <dt>Attested at</dt>
                    <dd>{new Date(data.attestation.timestamp).toLocaleTimeString()}</dd>
                  </div>
                  <div>
                    <dt>Source</dt>
                    <dd title={data.attestation.request.url}>coingecko.com</dd>
                  </div>
                  <div>
                    <dt>Snapshot</dt>
                    <dd>{new Date(data.cachedAt).toLocaleTimeString()}</dd>
                  </div>
                </dl>
                <details className="proof-details">
                  <summary>Inspect the signed quote</summary>
                  <pre>{JSON.stringify(JSON.parse(data.attestation.data), null, 2)}</pre>
                </details>
              </div>
            </>
          )}
        </section>

        <footer className="footnote">
          <span>Quotes from CoinGecko&rsquo;s public API, sealed server-side by the Primus zkTLS attestor.</span>
          <span>
            Developer: <strong>Hasinur</strong> · X:{" "}
            <a href="https://x.com/hasinur1995" target="_blank" rel="noreferrer noopener">
              @hasinur1995
            </a>{" "}
            · GitHub:{" "}
            <a href="https://github.com/hrk1415" target="_blank" rel="noreferrer noopener">
              github.com/hrk1415
            </a>
          </span>
        </footer>
      </main>
    </div>
  );
}
