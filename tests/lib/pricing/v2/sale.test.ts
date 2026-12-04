import { describe, it, expect } from 'vitest'
import { pricingV2Enabled, isV2Contract, loadHazard, v2Options, v2Sticker } from '@/lib/pricing/v2/sale'
import { FakeDb } from '../../../helpers/fakeDb'

const AM = { start: '07:00:00', end: '10:00:00' }
const hazard = { p: 0.12, sigma: 0.04, phi: 0.11, nDays: 104 }
// Wed 2026-12-02 05:00 local
const now = new Date('2026-12-02T11:00:00Z')

describe('pricing v2 switch', () => {
  it('is off unless the setting is exactly true', async () => {
    expect(await pricingV2Enabled(new FakeDb({ app_settings: [] }) as never)).toBe(false)
    expect(await pricingV2Enabled(new FakeDb({ app_settings: [{ key: 'pricing_v2_corridors', value: false }] }) as never)).toBe(false)
    expect(await pricingV2Enabled(new FakeDb({ app_settings: [{ key: 'pricing_v2_corridors', value: true }] }) as never)).toBe(true)
  })

  it('falls back to v1 when the setting cannot be read', async () => {
    const broken = { from: () => { throw new Error('down') } }
    expect(await pricingV2Enabled(broken as never)).toBe(false)
  })

  it('applies to recurring corridor contracts only', () => {
    expect(isV2Contract({ trigger_type: 'urban', is_recurring: true, corridor_id: 'c' })).toBe(true)
    expect(isV2Contract({ trigger_type: 'fuel', is_recurring: true, corridor_id: null })).toBe(false)
    expect(isV2Contract({ trigger_type: 'urban', is_recurring: true, corridor_id: null })).toBe(false)
  })
})

describe('loadHazard', () => {
  const row = { contract_id: 'c1', p_hat: 0.1, sigma: 0.03, phi: 0.2, n_days: 100, computed_at: '2026-12-02T00:06:00Z' }

  it('reads the nightly hazard', async () => {
    const h = await loadHazard(new FakeDb({ contract_hazard: [row] }) as never, 'c1', now)
    expect(h).toEqual({ p: 0.1, sigma: 0.03, phi: 0.2, nDays: 100 })
  })

  it('refuses a hazard more than 72h old (the refresh stopped)', async () => {
    const later = new Date('2026-12-05T01:00:00Z')
    expect(await loadHazard(new FakeDb({ contract_hazard: [row] }) as never, 'c1', later)).toBeNull()
  })
})

describe('v2Options + sticker', () => {
  const opts = v2Options({ tier: { payout_usd: 100, max_payouts: 1 }, hazard, contractId: 'c1', window: AM, now })

  it('prices the {1,5,10,20} menu over weekday windows', () => {
    expect(opts.map((o) => o.windows)).toEqual([1, 5, 10, 20])
    expect(opts[1].days).toEqual(['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08'])
  })

  it('sticker is the cheapest per-window price on sale', () => {
    const offered = opts.filter((o) => o.offered)
    const s = v2Sticker(opts)
    expect(s.perWindowUsd).toBe(Math.min(...offered.map((o) => o.perWindowUsd)))
  })

  it('sticker falls back to the 1-window price when nothing is on sale', () => {
    const none = opts.map((o) => ({ ...o, offered: false }))
    expect(v2Sticker(none)).toEqual({ perWindowUsd: opts[0].perWindowUsd, windows: 1 })
  })
})
