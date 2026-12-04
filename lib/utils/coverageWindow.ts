/**
 * What a position covers, in whole units (advisory board A4).
 *
 * - Corridor contracts cover exactly T rush-hour windows, starting with the
 *   first window that opens at least SALES_CUTOFF_MS after payment. Buying
 *   during a jam (or just before one) protects the next window — "protección
 *   para mañana" — because a buyer watching live traffic knows more than the
 *   30-minute oracle priced in.
 * - Contracts without a window (flood, air, fuel) cover exactly T full
 *   market-local days starting the day after payment.
 *
 * Before this, coverage was [purchase, purchase + T×24h] and settlement paid
 * any trigger day touching it, so a "1-day" buy covered two windows.
 *
 * Under terms v2 (pricing v2, 2026-12) corridor positions count business
 * windows only: Saturday and Sunday windows are neither covered nor counted,
 * matching the weekday hazard they are priced on. Public holidays are not
 * excluded.
 *
 * All math uses the fixed UTC-6 market zone (see marketDay.ts) — never the
 * browser's zone. Windows are assumed not to cross local midnight (all live
 * corridors are 07–10 or 17–20 local).
 */

const TZ_OFFSET_MS = 6 * 60 * 60 * 1000 // market local = UTC-6, permanently
const DAY_MS = 24 * 60 * 60 * 1000

/** A window opening sooner than this after payment is not sold. */
export const SALES_CUTOFF_MS = 60 * 60 * 1000

export interface Coverage {
  /** ISO instant coverage begins (a window opening, or local midnight). */
  start: string
  /** ISO instant coverage ends, exclusive. */
  end: string
  /** Market-local YYYY-MM-DD of each covered window or day, in order. */
  days: string[]
}

export interface CoverageOptions {
  /** Count Monday–Friday only (terms v2 corridor positions). */
  businessDays?: boolean
}

/** Is the market-local YYYY-MM-DD a Monday–Friday? */
export function isBusinessDay(day: string): boolean {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay()
  return dow !== 0 && dow !== 6
}

/** 'HH:MM' or 'HH:MM:SS' → ms since local midnight. */
function timeOfDayMs(time: string): number {
  const [h, m] = time.split(':').map(Number)
  return (h * 60 + m) * 60_000
}

/** UTC instant of the market-local midnight that starts the day containing `ms`. */
function localMidnight(ms: number): number {
  const local = new Date(ms - TZ_OFFSET_MS)
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) + TZ_OFFSET_MS
}

/** YYYY-MM-DD of the local day that begins at the given UTC instant. */
function dayKey(localMidnightMs: number): string {
  return new Date(localMidnightMs - TZ_OFFSET_MS).toISOString().slice(0, 10)
}

/**
 * Coverage for a position of `periodDays` paid at `paidAt` — windows for a
 * corridor, otherwise whole days. With `businessDays`, `periodDays` counts
 * weekday windows/days and weekends are skipped.
 */
export function coverageFor(
  paidAt: Date | string,
  periodDays: number,
  window: { start: string; end: string } | null,
  opts: CoverageOptions = {},
): Coverage {
  const paidMs = new Date(paidAt).getTime()
  const counts = (m: number) => !opts.businessDays || isBusinessDay(dayKey(m))
  let first = localMidnight(paidMs)
  if (window) {
    const opens = timeOfDayMs(window.start)
    while (first + opens - paidMs < SALES_CUTOFF_MS || !counts(first)) first += DAY_MS
  } else {
    first += DAY_MS
    while (!counts(first)) first += DAY_MS
  }

  const covered: number[] = []
  for (let m = first; covered.length < periodDays; m += DAY_MS) if (counts(m)) covered.push(m)
  const last = covered[covered.length - 1]
  return window
    ? {
        start: new Date(first + timeOfDayMs(window.start)).toISOString(),
        end: new Date(last + timeOfDayMs(window.end)).toISOString(),
        days: covered.map(dayKey),
      }
    : {
        start: new Date(first).toISOString(),
        end: new Date(last + DAY_MS).toISOString(),
        days: covered.map(dayKey),
      }
}

/**
 * Market-local days a stored coverage interval [start, end) covers. With a
 * window, only days whose window overlaps the interval count — which also
 * reads pre-A4 rows (24h blocks) correctly. With `businessDays`, weekends
 * inside the interval are not covered.
 */
export function coverageDays(
  start: string,
  end: string,
  window: { start: string; end: string } | null = null,
  opts: CoverageOptions = {},
): string[] {
  const startMs = new Date(start).getTime()
  const endMs = new Date(end).getTime()
  const out: string[] = []
  for (let m = localMidnight(startMs); m < endMs; m += DAY_MS) {
    if (window && !(m + timeOfDayMs(window.start) < endMs && m + timeOfDayMs(window.end) > startMs)) continue
    if (opts.businessDays && !isBusinessDay(dayKey(m))) continue
    out.push(dayKey(m))
  }
  return out
}
