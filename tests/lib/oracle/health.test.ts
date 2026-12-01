import { describe, it, expect } from 'vitest'
import { staleFeeds } from '@/lib/oracle/health'

// Market time = UTC-6. 14:30Z = 08:30 local (AM window 07–10 open 90 min).
const now = new Date('2026-12-01T14:30:00Z')
const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString()
const am = { window_start: '07:00:00', window_end: '10:00:00' }
const pm = { window_start: '17:00:00', window_end: '20:00:00' }

const corridor = (slug: string, corridor: typeof am, lastReadAt: string | null) =>
  ({ slug, trigger_type: 'urban', corridor, lastReadAt })

describe('staleFeeds', () => {
  it('flags a corridor whose window has been open an hour without a fresh reading', () => {
    expect(staleFeeds([corridor('am-ok', am, minsAgo(20)), corridor('am-dead', am, minsAgo(75))], now))
      .toEqual([{ slug: 'am-dead', lastReadAt: minsAgo(75), ageMinutes: 75, limitMinutes: 60 }])
  })

  it('does not flag a corridor in the first hour of its window (last reading is from yesterday)', () => {
    const early = new Date('2026-12-01T13:40:00Z') // 07:40 local
    const yesterday = new Date(early.getTime() - 22 * 3_600_000).toISOString()
    expect(staleFeeds([corridor('am', am, yesterday)], early)).toEqual([])
  })

  it('outside its window, flags a corridor only when it missed the last window', () => {
    expect(staleFeeds([corridor('pm-ok', pm, minsAgo(20 * 60))], now)).toEqual([])
    expect(staleFeeds([corridor('pm-dead', pm, minsAgo(27 * 60))], now).map((p) => p.slug)).toEqual(['pm-dead'])
  })

  it('holds flood to its hourly cadence and air to its overnight gap', () => {
    const flood = { slug: 'flood', trigger_type: 'flood', lastReadAt: minsAgo(95) }
    const air = { slug: 'air', trigger_type: 'air_quality', lastReadAt: minsAgo(11 * 60) }
    expect(staleFeeds([flood, air], now).map((p) => p.slug)).toEqual(['flood'])
  })

  it('uses daily (CDMX) and weekly (Guatemala) fuel cadences', () => {
    const mx = { slug: 'mx', trigger_type: 'fuel', trigger_condition: { metric: 'gas_price_mxn' }, lastReadAt: minsAgo(31 * 60) }
    const gt = { slug: 'gt', trigger_type: 'fuel', trigger_condition: { metric: 'gas_price_quetzales' }, lastReadAt: minsAgo(6 * 24 * 60) }
    expect(staleFeeds([mx, gt], now).map((p) => p.slug)).toEqual(['mx'])
  })

  it('flags a monitored feed that has never reported', () => {
    expect(staleFeeds([{ slug: 'new', trigger_type: 'flood', lastReadAt: null }], now))
      .toEqual([{ slug: 'new', lastReadAt: null, ageMinutes: null, limitMinutes: 90 }])
  })

  it('ignores products without an automatic feed', () => {
    expect(staleFeeds([{ slug: 'manual', trigger_type: 'manual', lastReadAt: null }], now)).toEqual([])
  })
})
