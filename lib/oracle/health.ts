import { productKind } from '@/lib/contracts/display'
import { isInWindow } from '@/lib/contracts/conditions'

const MIN = 60_000
const HOUR = 60 * MIN

/**
 * Oracle outage detection (advisory board B2): flag any live contract whose
 * feed has fallen behind its schedule, targeting detection within ~1 hour
 * where the schedule allows.
 *
 * - Corridors poll every 30 min inside their window: once a window has been
 *   open 60 min, the newest reading must be under 60 min old. Outside the
 *   window the newest reading must be from the last window (≤ 26 h).
 * - Flood is hourly (alert after 90 min). Air quality has a normal ~11 h
 *   overnight gap, CDMX fuel publishes daily and Guatemala fuel weekly, so
 *   those can only be held to their cadence.
 */
const LIMIT_MS = {
  trafficInWindow: 60 * MIN,
  trafficOutOfWindow: 26 * HOUR,
  flood: 90 * MIN,
  air_quality: 14 * HOUR,
  fuel_mx: 30 * HOUR,
  fuel_gt: 10 * 24 * HOUR,
} as const

export interface HealthContract {
  slug: string
  trigger_type: string
  trigger_condition?: unknown
  corridor?: { window_start: string; window_end: string } | null
}

export interface HealthProblem {
  slug: string
  lastReadAt: string | null
  ageMinutes: number | null
  limitMinutes: number
}

function toMinutes(t: string): number {
  const [h, m] = t.substring(0, 5).split(':').map(Number)
  return h * 60 + m
}

/** Minutes since local midnight, market time (permanently UTC-6). */
function marketMinutes(now: Date): number {
  const local = new Date(now.getTime() - 6 * HOUR)
  return local.getUTCHours() * 60 + local.getUTCMinutes()
}

/** The freshness limit for this contract right now, or null if it is not monitored. */
export function freshnessLimitMs(c: HealthContract, now: Date): number | null {
  const kind = productKind(c)
  switch (kind) {
    case 'traffic': {
      const w = c.corridor!
      if (!isInWindow(w.window_start, w.window_end, now)) return LIMIT_MS.trafficOutOfWindow
      const openFor = (marketMinutes(now) - toMinutes(w.window_start)) * MIN
      // Early in the window the newest reading is legitimately from the last one.
      return openFor >= LIMIT_MS.trafficInWindow ? LIMIT_MS.trafficInWindow : LIMIT_MS.trafficOutOfWindow
    }
    case 'flood':
      return LIMIT_MS.flood
    case 'air_quality':
      return LIMIT_MS.air_quality
    case 'fuel':
      return (c.trigger_condition as { metric?: string } | null)?.metric === 'gas_price_quetzales'
        ? LIMIT_MS.fuel_gt
        : LIMIT_MS.fuel_mx
    default:
      return null
  }
}

/** Live contracts whose newest reading is older than their schedule allows. */
export function staleFeeds(
  contracts: Array<HealthContract & { lastReadAt: string | null }>,
  now: Date = new Date(),
): HealthProblem[] {
  const problems: HealthProblem[] = []
  for (const c of contracts) {
    const limit = freshnessLimitMs(c, now)
    if (limit == null) continue
    const age = c.lastReadAt ? now.getTime() - new Date(c.lastReadAt).getTime() : null
    if (age == null || age > limit) {
      problems.push({
        slug: c.slug,
        lastReadAt: c.lastReadAt,
        ageMinutes: age == null ? null : Math.round(age / MIN),
        limitMinutes: Math.round(limit / MIN),
      })
    }
  }
  return problems
}
