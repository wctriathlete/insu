import { describe, it, expect } from 'vitest'
import { computeHazards, refreshHazards, HAZARD_MODEL_VERSION } from '@/lib/pricing/v2/refresh'
import { compareTier } from '@/lib/pricing/v2/compare'
import { FakeDb } from '../../../helpers/fakeDb'

const now = new Date('2026-12-01T12:00:00Z')

/** Six readings across the 07–10 local window of `day`, trip `minutes` long. */
function window(contractId: string, day: string, minutes: number) {
  return Array.from({ length: 6 }, (_, i) => ({
    id: `${contractId}-${day}-${i}`,
    contract_id: contractId,
    read_at: new Date(Date.parse(`${day}T13:00:00Z`) + i * 30 * 60_000).toISOString(),
    trigger_met: false,
    value: { duration_s: minutes * 60 },
  }))
}

function db() {
  // 20 weekdays in Nov 2026; every 4th is jammed (50 min vs a 30 min baseline).
  const weekdays: string[] = []
  for (let d = 2; weekdays.length < 20; d++) {
    const day = `2026-11-${String(d).padStart(2, '0')}`
    const dow = new Date(`${day}T12:00:00Z`).getUTCDay()
    if (dow >= 1 && dow <= 5) weekdays.push(day)
  }
  return new FakeDb({
    contracts: [
      { id: 'peri', trigger_type: 'urban', status: 'active', launch_stage: 'live', corridor_id: 'cor', trigger_condition: { metric: 'traffic_index', operator: 'gt', threshold: 50 } },
      { id: 'flood', trigger_type: 'flood', status: 'active', launch_stage: 'calibrating', corridor_id: null, trigger_condition: {} },
    ],
    corridors: [{ id: 'cor', window_start: '07:00:00', window_end: '10:00:00', baseline_duration_s: 1800 }],
    coverage_tiers: [{ contract_id: 'peri', name: 'basic', base_probability: 0.1 }],
    oracle_readings: weekdays.flatMap((day, i) => window('peri', day, i % 4 === 0 ? 50 : 30)),
    contract_hazard: [],
  })
}

describe('computeHazards / refreshHazards', () => {
  it('estimates live corridors only, from weekday windows on the current strike', async () => {
    const h = await computeHazards(db() as never, now)
    expect([...h.keys()]).toEqual(['peri'])
    const peri = h.get('peri')!
    expect(peri.nDays).toBe(20)
    // 5 of 20 jammed, shrunk toward the 10% prior with strength 20
    expect(peri.p).toBeGreaterThan(0.1)
    expect(peri.p).toBeLessThan(0.25)
  })

  it('stores one row per contract with the model version', async () => {
    const d = db()
    expect(await refreshHazards(d as never, now)).toBe(1)
    expect(await refreshHazards(d as never, now)).toBe(1) // upsert, not duplicate
    expect(d.rows('contract_hazard')).toEqual([
      expect.objectContaining({ contract_id: 'peri', model_version: HAZARD_MODEL_VERSION, n_days: 20 }),
    ])
  })
})

describe('compareTier', () => {
  const tier = { id: 't', name: 'basic', payout_usd: 100, max_payouts: 1, base_probability: 0.084, current_capacity_usd: 0, max_capacity_usd: 50000 }

  it('quotes v1 on its calendar-day menu and v2 on the business-day menu', () => {
    const c = compareTier(tier, { p: 0.102, sigma: 0.026, phi: 0.2, nDays: 104 })
    expect(c.v1.map((x) => x.days)).toEqual([1, 3, 7, 30])
    expect(c.v2.map((x) => x.windows)).toEqual([1, 5, 10, 20])
    expect(c.v1[0].premiumUsd).toBeCloseTo(100 * 0.084 * 1.15, 2)
    expect(c.v2[0].premiumUsd).toBeGreaterThan(c.v1[0].premiumUsd)
  })
})
