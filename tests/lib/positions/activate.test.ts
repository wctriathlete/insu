import { describe, it, expect } from 'vitest'
import { activateHedgerPosition } from '@/lib/positions/activate'
import { FakeDb } from '../../helpers/fakeDb'

const paidAt = new Date('2026-12-01T15:00:00.000Z')

function db(overrides: Record<string, unknown> = {}) {
  return new FakeDb({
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
  it('activates and starts coverage at payment, not at checkout start', async () => {
    const d = db()
    const activated = await activateHedgerPosition(d as never, { positionId: 'pos-1', userId: 'user-1', paidAt })
    expect(activated).toMatchObject({ id: 'pos-1', contract_id: 'c1', premium_paid_usd: 12 })
    expect(d.rows('hedger_positions')[0]).toMatchObject({
      status: 'active',
      coverage_start: '2026-12-01T15:00:00.000Z',
      coverage_end: '2026-12-08T15:00:00.000Z',
      expires_at: '2026-12-08T15:00:00.000Z',
      purchased_at: '2026-12-01T14:50:00.000Z',
    })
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
