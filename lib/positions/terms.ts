import { evaluateTrigger, type TriggerCondition } from '@/lib/oracle/trigger'
import { trafficIndex } from '@/lib/oracle/trafficIndex'
import type { HedgerPosition } from '@/lib/types'

/**
 * Version of the terms snapshot written at checkout. Positions with a
 * version settle on their own frozen trigger, strike and payout; positions
 * without one (sold before 2026-11-30) settle on live terms as they always
 * did.
 */
export const SALE_TERMS_VERSION = 1

/**
 * Terms v2 (pricing v2): a corridor position sold on the v2 price covers
 * `coverage_period_days` business windows — weekday windows only, for
 * coverage, settlement and exposure alike. Otherwise the same frozen terms
 * as v1.
 */
export const BUSINESS_WINDOW_TERMS_VERSION = 2

/** Does a position with this terms version count weekday windows only? */
export function coversBusinessDaysOnly(termsVersion: number | null | undefined): boolean {
  return (termsVersion ?? 0) >= BUSINESS_WINDOW_TERMS_VERSION
}

export interface SettlementReading {
  id: string
  read_at: string
  trigger_met: boolean
  value: Record<string, unknown> | null
}

/**
 * Did this reading breach the position's terms?
 *
 * The poller evaluates each reading once, against the corridor baseline and
 * trigger in force at poll time (`trigger_met`). A recalibration after the
 * sale would silently move the strike under the buyer, so frozen positions
 * re-evaluate the raw reading: traffic is re-indexed from the stored trip
 * duration against the baseline frozen at sale.
 */
export function triggeredUnderTerms(
  position: Pick<HedgerPosition, 'terms_version' | 'trigger_condition' | 'strike_baseline_s'>,
  triggerType: string,
  reading: SettlementReading,
): boolean {
  if (!position.terms_version) return reading.trigger_met

  const condition = position.trigger_condition as unknown as TriggerCondition | null
  if (!condition?.metric || !reading.value) return false

  if (triggerType === 'urban') {
    // Same rule as the poller: no trigger without a rush-hour baseline.
    const baseline = position.strike_baseline_s ?? 0
    if (baseline <= 0) return false
    const durationS = Number(reading.value.duration_s)
    // A manual admin reading may carry only the index; take it as entered.
    if (reading.value.duration_s == null || !Number.isFinite(durationS)) return evaluateTrigger(condition, reading.value)
    return evaluateTrigger(condition, { ...reading.value, traffic_index: trafficIndex(durationS, baseline) })
  }
  return evaluateTrigger(condition, reading.value)
}
