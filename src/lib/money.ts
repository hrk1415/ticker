export type Direction = "up" | "down" | "flat";

export function direction(change24h: number): Direction {
  if (change24h > 0.0001) return "up";
  if (change24h < -0.0001) return "down";
  return "flat";
}

export function convertUsd(amount: number, usdPrice: number): number {
  if (!Number.isFinite(amount) || !Number.isFinite(usdPrice)) return 0;
  return amount * usdPrice;
}

function fractionDigits(price: number): number {
  if (price >= 1) return 2;
  if (price >= 0.01) return 4;
  return 6;
}

export function formatUsd(value: number): string {
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: fractionDigits(value),
    maximumFractionDigits: fractionDigits(value),
  });
}

export function formatPct(change: number): string {
  const sign = change > 0 ? "+" : "";
  return `${sign}${change.toFixed(2)}%`;
}

export function formatUpdatedAt(unixSeconds: number): string {
  if (!unixSeconds) return "—";
  return new Date(unixSeconds * 1000).toISOString().replace("T", " ").slice(11, 19) + " UTC";
}
