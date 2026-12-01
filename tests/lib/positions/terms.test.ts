import { describe, it, expect } from 'vitest'
import { triggeredUnderTerms, SALE_TERMS_VERSION } from '@/lib/positions/terms'

const trafficTerms = {
  terms_version: SALE_TERMS_VERSION,
  trigger_condition: { metric: 'traffic_index', operator: 'gt', threshold: 50 },
  strike_baseline_s: 1800, // 30 min typical at sale
}

// 50 min trip: +67% vs the 30-min baseline frozen at sale, but only +25%
// against a 40-min baseline a later recalibration wrote to the corridor —
// so the poller stored trigger_met = false.
const reading = (value: Record<string, unknown> | null, trigger_met = false) => ({
  id: 'r1', read_at: '2026-12-02T14:00:00Z', trigger_met, value,
})
const recalibrated = reading({ traffic_index: 25, duration_s: 3000, baseline_duration_s: 2400 })

describe('triggeredUnderTerms', () => {
  it('positions sold before frozen terms keep the poller\'s verdict', () => {
    expect(triggeredUnderTerms({ terms_version: null }, 'urban', reading({}, true))).toBe(true)
    expect(triggeredUnderTerms({ terms_version: null }, 'urban', recalibrated)).toBe(false)
  })

  it('re-indexes traffic against the baseline frozen at sale, not the live one', () => {
    expect(triggeredUnderTerms(trafficTerms, 'urban', recalibrated)).toBe(true)
  })

  it('does not fire on a reading the live strike counted, when the frozen strike is higher', () => {
    // 40 min trip: +60% vs a recalibrated 25-min baseline (stored true), but
    // only +33% vs the 30-min baseline sold.
    const loosened = reading({ traffic_index: 60, duration_s: 2400, baseline_duration_s: 1500 }, true)
    expect(triggeredUnderTerms(trafficTerms, 'urban', loosened)).toBe(false)
  })

  it('never fires a corridor sold without a baseline', () => {
    expect(triggeredUnderTerms({ ...trafficTerms, strike_baseline_s: null }, 'urban', recalibrated)).toBe(false)
  })

  it('takes a manual reading that carries only the index as entered', () => {
    expect(triggeredUnderTerms(trafficTerms, 'urban', reading({ traffic_index: 80 }))).toBe(true)
    expect(triggeredUnderTerms(trafficTerms, 'urban', reading({ traffic_index: 20 }, true))).toBe(false)
  })

  it('uses the frozen condition for non-traffic products', () => {
    const floodTerms = { terms_version: 1, trigger_condition: { metric: 'rain_mm_h', operator: 'gte', threshold: 30 }, strike_baseline_s: null }
    expect(triggeredUnderTerms(floodTerms, 'flood', reading({ rain_mm_h: 31 }))).toBe(true)
    expect(triggeredUnderTerms(floodTerms, 'flood', reading({ rain_mm_h: 29 }, true))).toBe(false)
  })

  it('is false without a usable condition or value', () => {
    expect(triggeredUnderTerms({ ...trafficTerms, trigger_condition: null }, 'urban', recalibrated)).toBe(false)
    expect(triggeredUnderTerms(trafficTerms, 'urban', reading(null, true))).toBe(false)
  })
})
