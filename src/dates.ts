/** Xero sends dates two ways: ISO strings ("2026-11-27T00:00:00") and legacy "/Date(1796083200000+0000)/". We read both. */
export function parseXeroDate(v: unknown): string {
  if (typeof v !== "string" || !v) return "";
  const ms = /\/Date\((-?\d+)(?:[+-]\d{4})?\)\//.exec(v);
  if (ms) return new Date(Number(ms[1])).toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "";
}

/** Whole days from one YYYY-MM-DD date to another. Negative means `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoDay(d);
}

/** Xero's `where` syntax for a date: DateTime(2026,11,27). */
export function xeroDateTime(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `DateTime(${y},${m},${d})`;
}

/** The legacy wire format, used by the demo books so the parser is exercised. */
export const msDate = (day: string) => `/Date(${Date.parse(`${day}T00:00:00Z`)}+0000)/`;
