import { describe, it, expect } from 'vitest'
import { checkNewPosition, loadCityPool, reservedUsd, corridorUtilization, DEFAULT_POOL_SETTINGS, type PoolState, type ExposurePosition } from '@/lib/risk/exposure'
import { FakeDb } from '../../helpers/fakeDb'

const settings = { city: 'cdmx' as const, ...DEFAULT_POOL_SETTINGS, ledger_started_at: '2026-12-01T00:00:00Z' }
const pool = (collateralUsd: number, positions: ExposurePosition[] = []): PoolState => ({
  settings, backstopUsd: collateralUsd, depositsUsd: 0, payoutsUsd: 0, collateralUsd, positions,
})
const pos = (contract_id: string, days: string[], payout_usd = 100, payouts_remaining = 1): ExposurePosition =>
  ({ contract_id, days, payout_usd, payouts_remaining })
const candidate = (contract_id: string, days: string[], max_payouts = 1) =>
  ({ contract_id, payout_usd: 100, max_payouts, days })

describe('checkNewPosition (pilot limits: 20% corridor-day, 40% city-day, 5% per position)', () => {
  it('refuses everything when the city has no collateral', () => {
    expect(checkNewPosition(pool(0), candidate('a', ['2026-12-02']))).toEqual({ reason: 'noCapital' })
  })

  it('never sells more max payouts than the collateral can pay', () => {
    // $10,000 pool, $9,950 already reserved → a $100 position doesn't fit
    const reserved = Array.from({ length: 199 }, (_, i) => pos(`c${i}`, [`2026-12-${String((i % 28) + 1).padStart(2, '0')}`], 50))
    expect(reservedUsd(reserved)).toBe(9950)
    expect(checkNewPosition(pool(10_000, reserved), candidate('new', ['2026-12-30']))).toMatchObject({ reason: 'fullCollateral' })
  })

  it('caps a single position at 5% of the pool', () => {
    // Pro $100 × 3 = $300 > 5% of $4,000 = $200
    expect(checkNewPosition(pool(4_000), candidate('a', ['2026-12-02'], 3))).toEqual({ reason: 'positionLimit', limitUsd: 200 })
    expect(checkNewPosition(pool(4_000), candidate('a', ['2026-12-02'], 1))).toBeNull()
  })

  it('caps one corridor on one day at 20% of the pool', () => {
    // $10,000 pool → $2,000 per corridor-day = 20 Basic positions on the same day
    const sameDay = Array.from({ length: 20 }, () => pos('peri', ['2026-12-02']))
    expect(checkNewPosition(pool(10_000, sameDay), candidate('peri', ['2026-12-02']))).toEqual({
      reason: 'corridorDayLimit', day: '2026-12-02', limitUsd: 2000,
    })
    // Another corridor the same day, or the same corridor another day, still fits
    expect(checkNewPosition(pool(10_000, sameDay), candidate('viaducto', ['2026-12-02']))).toBeNull()
    expect(checkNewPosition(pool(10_000, sameDay), candidate('peri', ['2026-12-03']))).toBeNull()
  })

  it('caps the whole city on one day at 40% of the pool', () => {
    // 40 positions across 4 corridors, same day = $4,000 = the city-day limit
    const city = Array.from({ length: 40 }, (_, i) => pos(`c${i % 4}`, ['2026-12-02']))
    expect(checkNewPosition(pool(10_000, city), candidate('c9', ['2026-12-02']))).toEqual({
      reason: 'cityDayLimit', day: '2026-12-02', limitUsd: 4000,
    })
  })

  it('checks every day a multi-day position covers', () => {
    const full = Array.from({ length: 20 }, () => pos('peri', ['2026-12-04']))
    expect(checkNewPosition(pool(10_000, full), candidate('peri', ['2026-12-02', '2026-12-03', '2026-12-04'])))
      .toMatchObject({ reason: 'corridorDayLimit', day: '2026-12-04' })
  })

  it('ignores positions that have used up their payouts', () => {
    const spent = Array.from({ length: 20 }, () => pos('peri', ['2026-12-02'], 100, 0))
    expect(checkNewPosition(pool(10_000, spent), candidate('peri', ['2026-12-02']))).toBeNull()
  })
})

describe('loadCityPool', () => {
  const now = new Date('2026-12-02T18:00:00Z')

  function db(over: Record<string, Record<string, unknown>[]> = {}) {
    return new FakeDb({
      city_pools: [{ city: 'cdmx', backstop_usd: 5000, corridor_day_pct: 0.2, city_day_pct: 0.4, position_pct: 0.05, ledger_started_at: '2026-12-01T00:00:00Z' }],
      contracts: [
        { id: 'peri', city_slug: 'cdmx', corridor_id: 'cor-am' },
        { id: 'flood', city_slug: 'cdmx', corridor_id: null },
        { id: 'gt', city_slug: 'guatemala_city', corridor_id: null },
      ],
      corridors: [{ id: 'cor-am', window_start: '07:00:00', window_end: '10:00:00' }],
      provider_positions: [
        { contract_id: 'peri', status: 'active', is_test: false, capital_deposited_usd: 2000 },
        { contract_id: 'peri', status: 'active', is_test: true, capital_deposited_usd: 50000 }, // test deposit
        { contract_id: 'peri', status: 'pending_payment', is_test: false, capital_deposited_usd: 9999 },
        { contract_id: 'gt', status: 'active', is_test: false, capital_deposited_usd: 20000 },
      ],
      payouts: [
        { contract_id: 'peri', amount_usd: 100, status: 'completed', created_at: '2026-12-01T12:00:00Z' },
        { contract_id: 'peri', amount_usd: 500, status: 'completed', created_at: '2026-07-10T12:00:00Z' }, // before the ledger
        { contract_id: 'peri', amount_usd: 100, status: 'failed', created_at: '2026-12-01T13:00:00Z' },
      ],
      hedger_positions: [
        // Active corridor position: 3 mornings, Dec 3–5
        { contract_id: 'peri', status: 'active', payout_amount_usd: 100, payouts_remaining: 1, purchased_at: '2026-12-02T15:00:00Z', expires_at: '2026-12-05T16:00:00Z', coverage_start: '2026-12-03T13:00:00Z', coverage_end: '2026-12-05T16:00:00Z' },
        // Checkout opened 5 min ago: reserves capacity
        { contract_id: 'flood', status: 'pending_payment', payout_amount_usd: 100, payouts_remaining: 1, purchased_at: '2026-12-02T17:55:00Z', expires_at: '2026-12-04T06:00:00Z', coverage_start: null, coverage_end: null },
        // Abandoned checkout: does not
        { contract_id: 'flood', status: 'pending_payment', payout_amount_usd: 100, payouts_remaining: 1, purchased_at: '2026-12-02T16:00:00Z', expires_at: '2026-12-04T06:00:00Z', coverage_start: null, coverage_end: null },
        { contract_id: 'gt', status: 'active', payout_amount_usd: 100, payouts_remaining: 1, purchased_at: '2026-12-02T15:00:00Z', expires_at: '2026-12-05T06:00:00Z', coverage_start: null, coverage_end: null },
        ...(over.hedger_positions ?? []),
      ],
    })
  }

  it('collateral = backstop + active real deposits − payouts since the ledger started, for this city only', async () => {
    const p = await loadCityPool(db() as never, 'cdmx', now)
    expect(p).toMatchObject({ backstopUsd: 5000, depositsUsd: 2000, payoutsUsd: 100, collateralUsd: 6900 })
  })

  it('reserves active positions and live checkouts, with their covered days', async () => {
    const p = await loadCityPool(db() as never, 'cdmx', now)
    expect(p.positions).toHaveLength(2)
    expect(p.positions[0]).toMatchObject({ contract_id: 'peri', days: ['2026-12-03', '2026-12-04', '2026-12-05'] })
    expect(reservedUsd(p.positions)).toBe(200)
  })

  it('a terms v2 position reserves only the weekday windows it spans', async () => {
    const v2 = { contract_id: 'peri', status: 'active', payout_amount_usd: 100, payouts_remaining: 1, terms_version: 2, purchased_at: '2026-12-03T15:00:00Z', expires_at: '2026-12-07T16:00:00Z', coverage_start: '2026-12-04T13:00:00Z', coverage_end: '2026-12-07T16:00:00Z' }
    const p = await loadCityPool(db({ hedger_positions: [v2] }) as never, 'cdmx', now)
    expect(p.positions.map((x) => x.days)).toContainEqual(['2026-12-04', '2026-12-07'])
  })

  it('falls back to the pilot defaults with no backstop when the city has no settings row', async () => {
    const d = db()
    d.tables.city_pools = []
    const p = await loadCityPool(d as never, 'cdmx', now)
    expect(p.settings).toMatchObject({ backstop_usd: 0, corridor_day_pct: 0.2, city_day_pct: 0.4, position_pct: 0.05 })
  })
})

describe('corridorUtilization', () => {
  it('is the fullest covered day as a share of the corridor-day cap', () => {
    // $10,000 pool → $2,000 corridor-day cap; 10 Basic on Dec 3 = 50%
    const p = pool(10_000, Array.from({ length: 10 }, () => pos('peri', ['2026-12-03'])))
    expect(corridorUtilization(p, 'peri', ['2026-12-02', '2026-12-03'])).toBe(0.5)
    expect(corridorUtilization(p, 'other', ['2026-12-03'])).toBe(0)
    expect(corridorUtilization(pool(0), 'peri', ['2026-12-03'])).toBe(1)
  })
})
