import { describe, it, expect } from 'vitest'
import { corridorDays, summarizeCorridor, isWeekday, type CorridorSpec } from '@/lib/backtest/canonical'

// AM window 07:00–10:00 local = 13:00–16:00Z. Baseline 30 min; trigger: index > 50.
const spec: CorridorSpec = {
  window_start: '07:00:00',
  window_end: '10:00:00',
  baseline_duration_s: 1800,
  trigger_condition: { metric: 'traffic_index', operator: 'gt', threshold: 50 },
}

/** Readings every `everyMin` minutes across the window of `day`, trip `minutes` long. */
function windowReadings(day: string, minutes: number | ((i: number) => number), everyMin = 30, recorded = false) {
  const out = []
  for (let i = 0, t = Date.parse(`${day}T13:00:00Z`); t < Date.parse(`${day}T16:00:00Z`); t += everyMin * 60_000, i++) {
    const m = typeof minutes === 'function' ? minutes(i) : minutes
    out.push({ id: `${day}-${i}`, read_at: new Date(t).toISOString(), trigger_met: recorded, value: { duration_s: m * 60 } })
  }
  return out
}

describe('corridorDays', () => {
  it('replays readings against the CURRENT baseline, not what was recorded', () => {
    // 50-min trip = +67% vs today's 30-min baseline → triggered, even though
    // the poller (older, higher baseline) recorded no trigger.
    const [d] = corridorDays(windowReadings('2026-11-02', 50), spec)
    expect(d).toMatchObject({ day: '2026-11-02', weekday: true, valid: true, triggered: true, recordedTriggered: false })
  })

  it('ignores readings outside the window', () => {
    const outside = [{ id: 'x', read_at: '2026-11-02T18:00:00Z', trigger_met: true, value: { duration_s: 6000 } }]
    expect(corridorDays(outside, spec)).toEqual([])
  })

  it('marks a window with under 60% of its readings invalid (an outage, not a zero)', () => {
    const partial = windowReadings('2026-11-02', 50).slice(0, 3) // 3 of 6
    expect(corridorDays(partial, spec)[0]).toMatchObject({ valid: false, readings: 3, expected: 6 })
  })

  it('thins the 15-min era to the 30-min cadence', () => {
    // 12 readings at 15-min spacing; only the odd ones (15, 45 …) spike. At
    // 30-min cadence the spike is never sampled.
    const r = windowReadings('2026-07-15', (i) => (i % 2 === 1 ? 60 : 30), 15)
    const [d] = corridorDays(r, spec)
    expect(d.readings).toBe(6)
    expect(d.triggered).toBe(false)
  })

  it('never triggers a corridor without a baseline', () => {
    const [d] = corridorDays(windowReadings('2026-11-02', 90), { ...spec, baseline_duration_s: null })
    expect(d.triggered).toBe(false)
  })
})

describe('summarizeCorridor', () => {
  const day = (i: number) => new Date(Date.parse('2026-09-01T12:00:00Z') + i * 86_400_000).toISOString().slice(0, 10)
  const weekdays = Array.from({ length: 70 }, (_, i) => day(i)).filter(isWeekday).slice(0, 40)

  function days(triggerEvery: number) {
    return weekdays.map((d, i) => ({
      day: d, weekday: true, readings: 6, expected: 6, valid: true, triggered: i % triggerEvery === 0, recordedTriggered: false,
    }))
  }

  it('flags a corridor triggering far more often than the model (underpriced)', () => {
    const s = summarizeCorridor(days(2), 0.1, { asOf: '2026-11-30' }) // 50% vs 10%
    expect(s.weekday).toMatchObject({ days: 40, triggers: 20, rate: 0.5 })
    expect(s.flag).toBe('under')
    // posterior shrinks toward the model with m = 20: (2 + 20) / 60
    expect(s.posterior.mean).toBeCloseTo(22 / 60, 5)
  })

  it('flags a corridor triggering far less often than the model (overpriced)', () => {
    expect(summarizeCorridor(days(20), 0.2, { asOf: '2026-11-30' }).flag).toBe('over')
  })

  it('does not flag on thin data', () => {
    expect(summarizeCorridor(days(2).slice(0, 10), 0.1, { asOf: '2026-11-30' }).flag).toBe('thin')
  })

  it('excludes invalid days and keeps weekends separate', () => {
    const mixed = [
      ...days(1).slice(0, 25),
      { day: '2026-11-07', weekday: false, readings: 6, expected: 6, valid: true, triggered: true, recordedTriggered: true },
      { day: '2026-11-09', weekday: true, readings: 1, expected: 6, valid: false, triggered: true, recordedTriggered: true },
    ]
    const s = summarizeCorridor(mixed, 0.5, { asOf: '2026-11-30' })
    expect(s.weekday.days).toBe(25)
    expect(s.weekend).toMatchObject({ days: 1, triggers: 1 })
    expect(s.invalidDays).toBe(1)
  })

  it('measures clustering: alternating days are anti-correlated, streaks positively', () => {
    expect(summarizeCorridor(days(2), 0.5, { asOf: '2026-11-30' }).phi).toBeLessThan(0)
    const streaky = weekdays.map((d, i) => ({
      day: d, weekday: true, readings: 6, expected: 6, valid: true, triggered: Math.floor(i / 5) % 2 === 0, recordedTriggered: false,
    }))
    expect(summarizeCorridor(streaky, 0.5, { asOf: '2026-11-30' }).phi).toBeGreaterThan(0.3)
  })
})
