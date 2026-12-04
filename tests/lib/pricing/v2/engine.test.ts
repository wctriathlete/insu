import { describe, it, expect } from 'vitest'
import { cappedPayouts } from '@/lib/pricing/v2/markov'
import { estimateHazard } from '@/lib/pricing/v2/hazard'
import { quoteV2, zForDays, V2_PARAMS } from '@/lib/pricing/v2/premium'
import type { DayOutcome } from '@/lib/backtest/canonical'

describe('cappedPayouts', () => {
  it('reduces to the Binomial when days are independent (φ = 0)', () => {
    const r = cappedPayouts(5, 0.1, 0, 1)
    expect(r.pAtLeastOne).toBeCloseTo(1 - 0.9 ** 5, 10)
    expect(r.mean).toBeCloseTo(1 - 0.9 ** 5, 10) // Basic: E[min(N,1)] = P(N≥1)
    const uncapped = cappedPayouts(10, 0.2, 0, 10)
    expect(uncapped.mean).toBeCloseTo(2, 10)
    expect(uncapped.sd).toBeCloseTo(Math.sqrt(10 * 0.2 * 0.8), 10)
  })

  it('matches the board\'s derivatives seat: p 0.15, T 7, φ 0.3 → Pro/Basic 1.53 → 1.74', () => {
    // Seat 3 (2026-11-16): φ = 0.3 cuts Basic P(N≥1) 0.679 → 0.563 and
    // E[min(N,3)] 1.037 → 0.982. (The chair's summary misattributed this to φ 0.2.)
    const ratio = (phi: number) => cappedPayouts(7, 0.15, phi, 3).mean / cappedPayouts(7, 0.15, phi, 1).mean
    expect(ratio(0)).toBeCloseTo(1.53, 2)
    expect(ratio(0.3)).toBeCloseTo(1.74, 2)
    expect(cappedPayouts(7, 0.15, 0.3, 1).pAtLeastOne).toBeCloseTo(0.563, 3)
    expect(cappedPayouts(7, 0.15, 0.3, 3).mean).toBeCloseTo(0.982, 3)
  })

  it('a single window is a coin flip with probability p', () => {
    const r = cappedPayouts(1, 0.3, 0.5, 3)
    expect(r.mean).toBeCloseTo(0.3, 12)
    expect(r.pAtLeastOne).toBeCloseTo(0.3, 12)
  })
})

describe('estimateHazard', () => {
  const asOf = '2026-12-01'
  const day = (daysAgo: number, triggered: boolean): DayOutcome => {
    const d = new Date(Date.parse(`${asOf}T12:00:00Z`) - daysAgo * 86_400_000).toISOString().slice(0, 10)
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay()
    return { day: d, weekday: wd >= 1 && wd <= 5, readings: 6, expected: 6, valid: true, triggered, recordedTriggered: false }
  }

  it('shrinks toward the prior with little data', () => {
    expect(estimateHazard([], 0.1, { asOf }).p).toBeCloseTo(0.1, 10)
  })

  it('weights recent windows more: a corridor that got worse is priced on now', () => {
    // 120 days: quiet before the last 40, then triggering 1 in 3.
    const days = Array.from({ length: 120 }, (_, i) => day(i, i < 40 && i % 3 === 0))
    const weighted = estimateHazard(days, 0.05, { asOf })
    const flat = estimateHazard(days, 0.05, { asOf, halfLifeDays: 1e9 })
    expect(weighted.p).toBeGreaterThan(flat.p)
  })

  it('ignores weekends and invalid windows', () => {
    const days = [day(1, true), day(2, true), day(3, true)].map((d) => ({ ...d, weekday: false }))
    const invalid = [{ ...day(4, true), valid: false }]
    expect(estimateHazard([...days, ...invalid], 0.1, { asOf }).nDays).toBe(0)
  })

  it('keeps persistence within [0, 0.9] and near the traffic prior on thin data', () => {
    expect(estimateHazard([], 0.1, { asOf }).phi).toBe(0.2)
  })
})

describe('quoteV2', () => {
  const hazard = { p: 0.1, sigma: 0.025, phi: 0.2, nDays: 104 }

  it('prices with the decided waterfall: 10% Insu fee, costs, parameter and risk loads', () => {
    const q = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 1, hazard })
    const pU = 0.1 + 0.25 * 0.025
    const expected = (100 * pU + 0.1 * 100 * Math.sqrt(pU * (1 - pU)) + 0.5) / (1 - 0.06 - 0.1)
    expect(q.premiumUsd).toBeCloseTo(expected, 2)
    expect(q.breakdown.insuFeeUsd).toBeCloseTo(0.1 * q.premiumUsd, 6)
    expect(q.chanceOfPayout).toBeCloseTo(0.1, 10)
    expect(q.offered).toBe(true)
  })

  it('lands near the ~62% buyer return on a mature corridor', () => {
    const q = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 5, hazard })
    expect(q.expectedReturn).toBeGreaterThan(0.58)
    expect(q.expectedReturn).toBeLessThan(0.7)
  })

  it('loads thin data more heavily (z shrinks with days observed)', () => {
    expect([zForDays(10), zForDays(60), zForDays(120)]).toEqual([1, 0.5, 0.25])
    const thin = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 1, hazard: { ...hazard, nDays: 10 } })
    const mature = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 1, hazard })
    expect(thin.premiumUsd).toBeGreaterThan(mature.premiumUsd)
  })

  it('withdraws lottery tickets: a $5 floor on a 1% window is poor value and too unlikely', () => {
    const q = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 1, hazard: { ...hazard, p: 0.01, sigma: 0.005 } })
    expect(q.premiumUsd).toBe(V2_PARAMS.floorUsd)
    expect(q.blocks).toEqual(expect.arrayContaining(['tooUnlikely', 'poorValue']))
    expect(q.offered).toBe(false)
  })

  it('withdraws near-certain payouts (prepayment, not protection)', () => {
    const q = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 10, hazard: { ...hazard, p: 0.3 } })
    expect(q.blocks).toContain('tooLikely')
  })

  it('keeps quiet single windows and long passes on sale (offer rule loosened 2026-12-04)', () => {
    const quiet = { p: 0.042, sigma: 0.025, phi: 0.01, nDays: 105 }
    expect(quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 1, hazard: quiet }).offered).toBe(true)
    const busy = { p: 0.12, sigma: 0.04, phi: 0.11, nDays: 104 }
    expect(quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 10, hazard: busy }).offered).toBe(true)
  })

  it('offers Pro only for 3+ windows', () => {
    expect(quoteV2({ payoutUsd: 100, maxPayouts: 3, windows: 1, hazard }).blocks).toContain('proTooShort')
  })

  it('charges more as the corridor-day fills up (utilization surcharge, not deposits)', () => {
    const empty = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 1, hazard, utilization: 0 })
    const full = quoteV2({ payoutUsd: 100, maxPayouts: 1, windows: 1, hazard, utilization: 1 })
    expect(full.breakdown.surcharge).toBe(1.5)
    expect(full.premiumUsd).toBeCloseTo(empty.premiumUsd * 1.5, 1)
  })
})
