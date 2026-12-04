import { describe, it, expect } from 'vitest'
import { activateHedgerPosition } from '@/lib/positions/activate'
import { FakeDb } from '../../helpers/fakeDb'

const paidAt = new Date('2026-12-01T15:00:00.000Z')

function db(overrides: Record<string, unknown> = {}, contract: Record<string, unknown> = { id: 'c1', corridor_id: null }) {
  return new FakeDb({
    contracts: [contract],
    corridors: [{ id: 'cor-am', window_start: '07:00:00', window_end: '10:00:00' }],
    hedger_positions: [{
      id: 'pos-1',
      user_id: 'user-1',
      contract_id: 'c1',
      tier_id: 't1',
      premium_paid_usd: 12,
      payment_intent_id: 'pi_1',
      status: 'pending_payment',
      purchased_at: '2026-12-01T14:50:00.000Z', // checkout opened 10 min before paying
      expires_at: '2026-12-08T14:50:00.000Z',
      coverage_period_days: 7,
      ...overrides,
    }],
  })
}

describe('activateHedgerPosition', () => {
  it('activates and anchors coverage to payment, not checkout start (day product: 7 days from tomorrow)', async () => {
    // Paid 09:00 local Dec 1 → Dec 2 00:00 local .. Dec 9 00:00 local
    const d = db()
    const activated = await activateHedgerPosition(d as never, { positionId: 'pos-1', userId: 'user-1', paidAt })
    expect(activated).toMatchObject({ id: 'pos-1', contract_id: 'c1', premium_paid_usd: 12 })
    expect(d.rows('hedger_positions')[0]).toMatchObject({
      status: 'active',
      coverage_start: '2026-12-02T06:00:00.000Z',
      coverage_end: '2026-12-09T06:00:00.000Z',
      expires_at: '2026-12-09T06:00:00.000Z',
      purchased_at: '2026-12-01T14:50:00.000Z',
    })
  })

  it('corridor product paid mid-window covers the next T windows', async () => {
    // 09:00 local is inside the 07–10 window → starts Dec 2 07:00 local
    const d = db({ coverage_period_days: 2 }, { id: 'c1', corridor_id: 'cor-am' })
    await activateHedgerPosition(d as never, { positionId: 'pos-1', paidAt })
    expect(d.rows('hedger_positions')[0]).toMatchObject({
      coverage_start: '2026-12-02T13:00:00.000Z',
      coverage_end: '2026-12-03T16:00:00.000Z',
    })
  })

  it('terms v2 corridor product counts weekday windows only', async () => {
    // Paid Thu Dec 3 09:00 local, mid-window → Fri Dec 4, then Mon Dec 7
    const d = db({ coverage_period_days: 2, terms_version: 2 }, { id: 'c1', corridor_id: 'cor-am' })
    await activateHedgerPosition(d as never, { positionId: 'pos-1', paidAt: new Date('2026-12-03T15:00:00.000Z') })
    expect(d.rows('hedger_positions')[0]).toMatchObject({
      coverage_start: '2026-12-04T13:00:00.000Z',
      coverage_end: '2026-12-07T16:00:00.000Z',
    })
  })

  it('refuses to activate a corridor product whose corridor is missing', async () => {
    const d = db({}, { id: 'c1', corridor_id: 'cor-gone' })
    await expect(activateHedgerPosition(d as never, { positionId: 'pos-1', paidAt })).rejects.toThrow('cor-gone')
    expect(d.rows('hedger_positions')[0].status).toBe('pending_payment')
  })

  it('keeps the contract deadline as coverage end for one-time contracts', async () => {
    const d = db({ coverage_period_days: null, expires_at: '2026-12-31T23:59:59.000Z' })
    await activateHedgerPosition(d as never, { positionId: 'pos-1', paidAt })
    expect(d.rows('hedger_positions')[0]).toMatchObject({ coverage_start: paidAt.toISOString(), coverage_end: '2026-12-31T23:59:59.000Z' })
  })

  it('activates exactly once', async () => {
    const d = db()
    expect(await activateHedgerPosition(d as never, { positionId: 'pos-1', paidAt })).not.toBeNull()
    expect(await activateHedgerPosition(d as never, { positionId: 'pos-1', paidAt })).toBeNull()
  })

  it("does not activate someone else's position or a mismatched payment", async () => {
    const d = db()
    expect(await activateHedgerPosition(d as never, { positionId: 'pos-1', userId: 'intruder', paidAt })).toBeNull()
    expect(await activateHedgerPosition(d as never, { positionId: 'pos-1', paymentIntentId: 'pi_other', paidAt })).toBeNull()
    expect(d.rows('hedger_positions')[0].status).toBe('pending_payment')
  })

  it('does not revive a cancelled checkout', async () => {
    const d = db({ status: 'cancelled' })
    expect(await activateHedgerPosition(d as never, { positionId: 'pos-1', paidAt })).toBeNull()
    expect(d.rows('hedger_positions')[0].status).toBe('cancelled')
  })
})
