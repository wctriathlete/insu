/**
 * Canonical corridor backtest (advisory board B1, pricing proposal §2.1).
 *
 * One observation per corridor per market-local day: did a valid in-window
 * reading breach the CURRENT strike (today's corridor baseline and trigger
 * condition), replayed through the live trigger code? Recorded trigger_met
 * values were written against whatever baseline was in force at poll time —
 * including none, or older ones up to 16% lower — so they can't be used
 * directly to price today's contracts.
 *
 * Report-only: nothing here writes or reprices.
 */
import { marketDay } from '@/lib/utils/marketDay'
import { triggeredUnderTerms, SALE_TERMS_VERSION, type SettlementReading } from '@/lib/positions/terms'

/** Corridor polling moved from every 15 to every 30 minutes on this day. */
export const CADENCE_CHANGE_DAY = '2026-08-01'
export const POLL_CADENCE_MIN = 30
/** A window needs this share of its expected readings to count. */
export const MIN_WINDOW_COVERAGE = 0.6
/** Readings closer together than this are thinned to one (cadence normalization). */
const MIN_SPACING_MS = 25 * 60_000

export interface CorridorSpec {
  window_start: string
  window_end: string
  baseline_duration_s: number | null
  trigger_condition: Record<string, unknown>
}

export interface DayOutcome {
  day: string
  weekday: boolean
  /** Readings kept after thinning to the 30-min cadence. */
  readings: number
  expected: number
  /** False = too few readings (outage, partial window): excluded, not a zero. */
  valid: boolean
  /** Breached the current strike (canonical). */
  triggered: boolean
  /** What the poller recorded at the time (any in-window trigger_met). */
  recordedTriggered: boolean
}

function minutesOf(t: string): number {
  const [h, m] = t.substring(0, 5).split(':').map(Number)
  return h * 60 + m
}

function localMinutes(iso: string): number {
  const local = new Date(new Date(iso).getTime() - 6 * 3_600_000)
  return local.getUTCHours() * 60 + local.getUTCMinutes()
}

export function isWeekday(day: string): boolean {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay()
  return dow >= 1 && dow <= 5
}

/** Per-day outcomes for one corridor, oldest first. Readings must be sorted by time. */
export function corridorDays(readings: SettlementReading[], spec: CorridorSpec): DayOutcome[] {
  const ws = minutesOf(spec.window_start)
  const we = minutesOf(spec.window_end)
  const expected = Math.floor((we - ws) / POLL_CADENCE_MIN)
  const terms = {
    terms_version: SALE_TERMS_VERSION,
    trigger_condition: spec.trigger_condition,
    strike_baseline_s: spec.baseline_duration_s,
  }

  const byDay = new Map<string, SettlementReading[]>()
  for (const r of readings) {
    const m = localMinutes(r.read_at)
    if (m < ws || m >= we) continue
    const day = marketDay(r.read_at)
    const list = byDay.get(day) ?? []
    list.push(r)
    byDay.set(day, list)
  }

  const out: DayOutcome[] = []
  for (const [day, list] of [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // Thin to the 30-min cadence so the 15-min era (more chances to catch a
    // spike) is comparable with today's.
    const kept: SettlementReading[] = []
    let last = -Infinity
    for (const r of list) {
      const t = new Date(r.read_at).getTime()
      if (t - last >= MIN_SPACING_MS) {
        kept.push(r)
        last = t
      }
    }
    out.push({
      day,
      weekday: isWeekday(day),
      readings: kept.length,
      expected,
      valid: kept.length >= Math.ceil(MIN_WINDOW_COVERAGE * expected),
      triggered: kept.some((r) => triggeredUnderTerms(terms, 'urban', r)),
      recordedTriggered: list.some((r) => r.trigger_met),
    })
  }
  return out
}

export interface RateEstimate {
  days: number
  triggers: number
  rate: number | null
}

function rateOf(days: DayOutcome[], pick: (d: DayOutcome) => boolean): RateEstimate {
  const triggers = days.filter(pick).length
  return { days: days.length, triggers, rate: days.length ? triggers / days.length : null }
}

export interface CorridorSummary {
  weekday: RateEstimate
  weekend: RateEstimate
  /** Weekday rate over the most recent `recentDays` calendar days. */
  recentWeekday: RateEstimate
  /** Recorded (at-the-time) weekday rate on the same valid days. */
  recordedWeekday: RateEstimate
  invalidDays: number
  /** Beta-Binomial posterior on the weekday rate, prior = model p with strength m. */
  posterior: { mean: number; low: number; high: number }
  /** Lag-1 autocorrelation of consecutive valid weekdays (clustering φ̂). */
  phi: number | null
  /** observed weekday rate ÷ model p. */
  ratio: number | null
  flag: 'ok' | 'under' | 'over' | 'thin'
}

/** Days needed before a corridor's observed rate can flag it. */
export const MIN_DAYS_TO_FLAG = 20

export function summarizeCorridor(
  days: DayOutcome[],
  modelP: number,
  opts: { asOf: string; priorStrength?: number; recentDays?: number },
): CorridorSummary {
  const m = opts.priorStrength ?? 20
  const valid = days.filter((d) => d.valid)
  const weekdays = valid.filter((d) => d.weekday)
  const weekends = valid.filter((d) => !d.weekday)
  const cutoff = new Date(new Date(`${opts.asOf}T12:00:00Z`).getTime() - (opts.recentDays ?? 60) * 86_400_000)
    .toISOString()
    .slice(0, 10)

  const weekday = rateOf(weekdays, (d) => d.triggered)
  const a = m * modelP + weekday.triggers
  const b = m * (1 - modelP) + (weekday.days - weekday.triggers)
  const mean = a / (a + b)
  const sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)))

  // φ̂ over runs of consecutive weekdays (a weekend gap doesn't break a run).
  const pairs: Array<[number, number]> = []
  for (let i = 1; i < weekdays.length; i++) {
    const gap = (Date.parse(weekdays[i].day) - Date.parse(weekdays[i - 1].day)) / 86_400_000
    if (gap === 1 || (gap === 3 && new Date(`${weekdays[i].day}T12:00:00Z`).getUTCDay() === 1)) {
      pairs.push([Number(weekdays[i - 1].triggered), Number(weekdays[i].triggered)])
    }
  }
  let phi: number | null = null
  if (pairs.length >= 10) {
    const mx = pairs.reduce((s, [x]) => s + x, 0) / pairs.length
    const my = pairs.reduce((s, [, y]) => s + y, 0) / pairs.length
    const cov = pairs.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0)
    const vx = pairs.reduce((s, [x]) => s + (x - mx) ** 2, 0)
    const vy = pairs.reduce((s, [, y]) => s + (y - my) ** 2, 0)
    phi = vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null
  }

  const ratio = weekday.rate != null && modelP > 0 ? weekday.rate / modelP : null
  const flag: CorridorSummary['flag'] =
    weekday.days < MIN_DAYS_TO_FLAG || ratio == null ? 'thin' : ratio > 2 ? 'under' : ratio < 0.5 ? 'over' : 'ok'

  return {
    weekday,
    weekend: rateOf(weekends, (d) => d.triggered),
    recentWeekday: rateOf(weekdays.filter((d) => d.day >= cutoff), (d) => d.triggered),
    recordedWeekday: rateOf(weekdays, (d) => d.recordedTriggered),
    invalidDays: days.length - valid.length,
    posterior: { mean, low: Math.max(0, mean - 1.645 * sd), high: Math.min(1, mean + 1.645 * sd) },
    phi,
    ratio,
    flag,
  }
}
