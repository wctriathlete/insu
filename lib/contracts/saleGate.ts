import { productKind } from './display'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/**
 * How long a source may go quiet before it is "dark" and nothing on it may be
 * sold. Each limit sits above that feed's normal longest gap (measured over
 * 14 days of production readings on 2026-11-30): corridors poll only inside
 * their window (21.5 h between windows), air quality has an overnight gap of
 * ~11 h, flood is hourly, CDMX fuel daily, Guatemala fuel weekly.
 *
 * This is a sale gate, separate from the "última lectura" display staleness in
 * conditions.ts: selling on a dead feed prices a stale hazard and can never
 * settle honestly.
 */
const DARK_AFTER_MS = {
  traffic: 26 * HOUR_MS,
  air_quality: 14 * HOUR_MS,
  flood: 3 * HOUR_MS,
  fuel_mx: 3 * DAY_MS,
  fuel_gt: 10 * DAY_MS,
} as const

interface GateContract {
  trigger_type: string
  trigger_condition?: unknown
  corridor?: unknown
}

/** True when the contract's data source has gone quiet past its limit. */
export function sourceIsDark(contract: GateContract, lastReadAt: string | null | undefined, now: Date = new Date()): boolean {
  const kind = productKind(contract)
  if (kind === 'other') return false
  const limit =
    kind === 'fuel'
      ? (contract.trigger_condition as { metric?: string } | null)?.metric === 'gas_price_quetzales'
        ? DARK_AFTER_MS.fuel_gt
        : DARK_AFTER_MS.fuel_mx
      : DARK_AFTER_MS[kind]
  if (!lastReadAt) return true
  return now.getTime() - new Date(lastReadAt).getTime() > limit
}

/**
 * Tiers withdrawn from sale pending recalibration. Fuel Pro pays per trigger
 * day, but a fuel price that crosses its strike stays crossed, so Pro pays 3
 * days running — about 2.5–3× underpriced against its own Basic (advisory
 * board, 2026-11-16). Basic fuel stays on sale.
 */
export function tierSuspended(triggerType: string, maxPayouts: number): boolean {
  return triggerType === 'fuel' && maxPayouts > 1
}
