import { describe, it, expect } from 'vitest'
import { sourceIsDark, tierSuspended } from '@/lib/contracts/saleGate'

const now = new Date('2026-12-01T18:00:00Z')
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString()

const corridor = { trigger_type: 'urban', corridor: { window_start: '07:00:00', window_end: '10:00:00' } }
const flood = { trigger_type: 'flood', trigger_condition: { metric: 'rain_mm_h' } }
const air = { trigger_type: 'air_quality', trigger_condition: { metric: 'imeca' } }
const fuelMx = { trigger_type: 'fuel', trigger_condition: { metric: 'gas_price_mxn' } }
const fuelGt = { trigger_type: 'fuel', trigger_condition: { metric: 'gas_price_quetzales' } }

describe('sourceIsDark', () => {
  it('tolerates the normal gap between corridor windows, not a missed window', () => {
    expect(sourceIsDark(corridor, hoursAgo(21.5), now)).toBe(false)
    expect(sourceIsDark(corridor, hoursAgo(27), now)).toBe(true)
  })

  it('tolerates the overnight air-quality gap', () => {
    expect(sourceIsDark(air, hoursAgo(11), now)).toBe(false)
    expect(sourceIsDark(air, hoursAgo(15), now)).toBe(true)
  })

  it('flags an hourly flood feed after three quiet hours', () => {
    expect(sourceIsDark(flood, hoursAgo(1), now)).toBe(false)
    expect(sourceIsDark(flood, hoursAgo(4), now)).toBe(true)
  })

  it('uses the daily CDMX and weekly Guatemala fuel cadences', () => {
    expect(sourceIsDark(fuelMx, hoursAgo(48), now)).toBe(false)
    expect(sourceIsDark(fuelMx, hoursAgo(4 * 24), now)).toBe(true)
    expect(sourceIsDark(fuelGt, hoursAgo(8 * 24), now)).toBe(false)
    // GT fuel's last reading was 2026-11-09
    expect(sourceIsDark(fuelGt, '2026-11-09T16:00:00Z', now)).toBe(true)
  })

  it('treats a product with no readings at all as dark', () => {
    expect(sourceIsDark(flood, null, now)).toBe(true)
  })

  it('never gates products without an automatic source', () => {
    expect(sourceIsDark({ trigger_type: 'manual' }, null, now)).toBe(false)
  })
})

describe('tierSuspended', () => {
  it('withdraws fuel Pro only', () => {
    expect(tierSuspended('fuel', 3)).toBe(true)
    expect(tierSuspended('fuel', 1)).toBe(false)
    expect(tierSuspended('urban', 3)).toBe(false)
  })
})
