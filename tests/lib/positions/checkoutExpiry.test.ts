import { describe, it, expect, vi } from 'vitest'
import { expireStaleCheckouts } from '@/lib/positions/checkoutExpiry'
import { FakeDb } from '../../helpers/fakeDb'

const now = new Date('2026-12-01T15:00:00.000Z')
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString()

function pending(id: string, openedMinutesAgo: number, extra: Record<string, unknown> = {}) {
  return { id, user_id: 'user-1', status: 'pending_payment', payment_intent_id: `pi_${id}`, purchased_at: minutesAgo(openedMinutesAgo), ...extra }
}

function stripe(statuses: Record<string, string>, opts: { cancelFails?: boolean } = {}) {
  const cancel = vi.fn(async (id: string) => {
    if (opts.cancelFails) throw new Error('payment_intent_unexpected_state')
    statuses[id] = 'canceled'
    return {}
  })
  return {
    cancel,
    paymentIntents: {
      retrieve: vi.fn(async (id: string) => ({ id, status: statuses[id] ?? 'requires_payment_method' })),
      cancel,
    },
  }
}

const status = (db: FakeDb, id: string) => db.rows('hedger_positions').find((r) => r.id === id)!.status

describe('expireStaleCheckouts', () => {
  it('cancels the Stripe intent, then the position, for checkouts older than 15 minutes', async () => {
    const db = new FakeDb({ hedger_positions: [pending('old', 20), pending('fresh', 5)] })
    const s = stripe({})
    expect(await expireStaleCheckouts(db as never, s as never, { now })).toBe(1)
    expect(s.cancel).toHaveBeenCalledWith('pi_old')
    expect(status(db, 'old')).toBe('cancelled')
    expect(status(db, 'fresh')).toBe('pending_payment')
  })

  it('clears the 5-pending lockout for that buyer only', async () => {
    const mine = Array.from({ length: 5 }, (_, i) => pending(`m${i}`, 60))
    const db = new FakeDb({ hedger_positions: [...mine, pending('theirs', 60, { user_id: 'user-2' })] })
    expect(await expireStaleCheckouts(db as never, stripe({}) as never, { userId: 'user-1', now })).toBe(5)
    expect(status(db, 'theirs')).toBe('pending_payment')
  })

  it('leaves paid and still-processing intents for the activation paths', async () => {
    const db = new FakeDb({ hedger_positions: [pending('paid', 60), pending('slow', 60)] })
    const s = stripe({ pi_paid: 'succeeded', pi_slow: 'processing' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await expireStaleCheckouts(db as never, s as never, { now })).toBe(0)
    expect(s.cancel).not.toHaveBeenCalled()
    expect(status(db, 'paid')).toBe('pending_payment')
    vi.restoreAllMocks()
  })

  it('keeps the position when Stripe refuses the cancel (payment raced in)', async () => {
    const db = new FakeDb({ hedger_positions: [pending('race', 60)] })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await expireStaleCheckouts(db as never, stripe({}, { cancelFails: true }) as never, { now })).toBe(0)
    expect(status(db, 'race')).toBe('pending_payment')
    vi.restoreAllMocks()
  })

  it('cancels rows whose intent is already cancelled or that never got one', async () => {
    const db = new FakeDb({ hedger_positions: [pending('gone', 60), pending('none', 60, { payment_intent_id: null })] })
    const s = stripe({ pi_gone: 'canceled' })
    expect(await expireStaleCheckouts(db as never, s as never, { now })).toBe(2)
    expect(s.cancel).not.toHaveBeenCalled()
  })
})
