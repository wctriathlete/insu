import { describe, it, expect, vi } from 'vitest'
import { processPayouts, expireContracts, runSettlement } from '@/lib/payout/processor'
import type { Contract, HedgerPosition, ProviderPosition } from '@/lib/types'
import { FakeDb, fakeStripe } from '../../helpers/fakeDb'

const HOUR = 3_600_000
const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

const oneTimeContract: Contract = {
  id: 'c1',
  slug: 'rain-cdmx',
  title: 'Rain CDMX',
  description: null,
  category_id: 'cat-1',
  status: 'active',
  trigger_type: 'weather',
  trigger_condition: {},
  trigger_deadline: iso(Date.now() + DAY),
  is_recurring: false,
  location: { lat: 19.4, lng: -99.1, city: 'CDMX', country: 'MX' },
  icon_url: null,
  total_volume_usd: 0,
  total_volume_mxn: 0,
  is_featured: false,
  settled_outcome: null,
  created_by: 'admin',
  created_at: iso(Date.now() - 30 * DAY),
  settled_at: null,
}

const basePosition: HedgerPosition = {
  id: 'pos-1',
  user_id: 'user-1',
  contract_id: 'c1',
  tier_id: 'tier-1',
  premium_paid_usd: 50,
  payout_amount_usd: 500,
  premium_paid_mxn: 850,
  payout_amount_mxn: 8500,
  currency: 'USD',
  payment_provider: 'stripe',
  payment_intent_id: 'pi_test',
  status: 'active',
  purchased_at: iso(Date.now() - 2 * HOUR),
  expires_at: iso(Date.now() + DAY),
}

const providerPosition: ProviderPosition = {
  id: 'pp-1',
  user_id: 'provider-1',
  contract_id: 'c1',
  tier_id: 'tier-1',
  capital_deposited_usd: 10000,
  capital_deposited_mxn: 0,
  currency: 'USD',
  payment_provider: 'stripe',
  payment_intent_id: 'pi_prov',
  expected_return_usd: 500,
  actual_return_usd: null,
  expected_return_mxn: 0,
  actual_return_mxn: null,
  status: 'active',
  deposited_at: iso(Date.now() - 10 * DAY),
  settled_at: null,
}

let readingSeq = 0
function reading(contractId: string, readAt: string, triggerMet = true) {
  readingSeq++
  return { id: `r-${String(readingSeq).padStart(6, '0')}`, contract_id: contractId, read_at: readAt, trigger_met: triggerMet, value: {} }
}

function makeDb(opts: {
  contracts?: Contract[]
  positions?: HedgerPosition[]
  providers?: ProviderPosition[]
  readings?: ReturnType<typeof reading>[]
  stripeCustomerId?: string | null
  payouts?: Record<string, unknown>[]
} = {}) {
  return new FakeDb({
    contracts: (opts.contracts ?? [oneTimeContract]) as never,
    hedger_positions: (opts.positions ?? [basePosition]) as never,
    provider_positions: (opts.providers ?? [providerPosition]) as never,
    oracle_readings: opts.readings ?? [reading('c1', iso(Date.now() - HOUR))],
    profiles: [
      { id: 'user-1', stripe_customer_id: opts.stripeCustomerId === undefined ? 'cus_test123' : opts.stripeCustomerId, notification_prefs: null },
      { id: 'provider-1', stripe_customer_id: null, notification_prefs: null },
    ],
    coverage_tiers: [{ id: 'tier-1', payout_usd: 500, payout_mxn: 8500 }],
    payouts: opts.payouts ?? [],
    notifications: [],
  })
}

const position = (db: FakeDb, id: string) => db.rows('hedger_positions').find((p) => p.id === id)!

describe('processPayouts — one-time contracts', () => {
  it('returns 0 when no triggered readings exist', async () => {
    const db = makeDb({ readings: [] })
    const stripe = fakeStripe()
    expect(await processPayouts(db as never, stripe as never)).toBe(0)
    expect(stripe.balanceCalls).toHaveLength(0)
  })

  it('returns 0 when the triggered contract is already settled', async () => {
    const db = makeDb({ contracts: [{ ...oneTimeContract, settled_outcome: true, status: 'settled' }] })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })

  it('marks the contract settled', async () => {
    const db = makeDb()
    await processPayouts(db as never, fakeStripe() as never)
    expect(db.rows('contracts')[0]).toMatchObject({ status: 'settled', settled_outcome: true })
  })

  it('does not settle a triggered contract that has no active hedger positions', async () => {
    // No buyers → nothing to pay out → the contract must stay live, not settle.
    const db = makeDb({ positions: [] })
    const stripe = fakeStripe()
    expect(await processPayouts(db as never, stripe as never)).toBe(0)
    expect(db.rows('contracts')[0]).toMatchObject({ status: 'active', settled_outcome: null })
    expect(stripe.balanceCalls).toHaveLength(0)
  })

  it('credits Stripe Customer Balance with negative cents', async () => {
    const db = makeDb()
    const stripe = fakeStripe()
    await processPayouts(db as never, stripe as never)
    expect(stripe.balanceCalls).toEqual([{ customerId: 'cus_test123', amount: -50000 }])
  })

  it('marks the hedger position paid_out', async () => {
    const db = makeDb()
    await processPayouts(db as never, fakeStripe() as never)
    expect(position(db, 'pos-1').status).toBe('paid_out')
  })

  it('records a completed payout for the tier amount', async () => {
    const db = makeDb()
    await processPayouts(db as never, fakeStripe() as never)
    expect(db.rows('payouts')).toEqual([
      expect.objectContaining({ hedger_position_id: 'pos-1', amount_usd: 500, status: 'completed', transfer_id: expect.any(String) }),
    ])
  })

  it('creates a Stripe customer when the profile has none and saves it', async () => {
    const db = makeDb({ stripeCustomerId: null })
    const stripe = fakeStripe()
    await processPayouts(db as never, stripe as never)
    const saved = db.rows('profiles').find((p) => p.id === 'user-1')!.stripe_customer_id as string
    expect(saved).toMatch(/^cus_new_/)
    expect(stripe.balanceCalls).toEqual([{ customerId: saved, amount: -50000 }])
  })

  it('settles provider positions with the correct loss share', async () => {
    const db = makeDb()
    await processPayouts(db as never, fakeStripe() as never)
    // payout 500 against 10000 capital → 9500 returned
    expect(db.rows('provider_positions')[0]).toMatchObject({ status: 'settled', actual_return_usd: 9500 })
  })

  it('returns the number of hedger positions paid out', async () => {
    const db = makeDb({ positions: [basePosition, { ...basePosition, id: 'pos-2' }] })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(2)
  })

  it('skips a position whose coverage period expired before the trigger fired', async () => {
    const db = makeDb({
      positions: [{ ...basePosition, coverage_period_days: 7, purchased_at: iso(Date.now() - 8 * DAY), expires_at: iso(Date.now() - 2 * HOUR) }],
    })
    const stripe = fakeStripe()
    expect(await processPayouts(db as never, stripe as never)).toBe(0)
    expect(stripe.balanceCalls).toHaveLength(0)
  })

  it('pays a position whose coverage is still active when the trigger fires', async () => {
    const db = makeDb({ positions: [{ ...basePosition, coverage_period_days: 7 }] })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
  })

  it('does not pay a position purchased after the trigger fired', async () => {
    const db = makeDb({ positions: [{ ...basePosition, purchased_at: iso(Date.now() - 30 * 60_000) }] })
    const stripe = fakeStripe()
    expect(await processPayouts(db as never, stripe as never)).toBe(0)
    expect(stripe.balanceCalls).toHaveLength(0)
  })

  it('settles on the FIRST trigger ever, not a later one', async () => {
    // First trigger 5h ago precedes the purchase (2h ago); a later trigger
    // must not make the late buyer eligible.
    const db = makeDb({ readings: [reading('c1', iso(Date.now() - 5 * HOUR)), reading('c1', iso(Date.now() - HOUR))] })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })

  it('always pays a position with null coverage_period_days (full duration)', async () => {
    const db = makeDb({ positions: [{ ...basePosition, coverage_period_days: undefined }] })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
  })

  it('marks the payout failed when the Stripe balance transaction throws', async () => {
    const db = makeDb()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await processPayouts(db as never, fakeStripe({ failBalance: true }) as never)).toBe(0)
    expect(db.rows('payouts')[0]).toMatchObject({ status: 'failed' })
    vi.restoreAllMocks()
  })

  it('does not create a second payout when a non-failed payout already exists', async () => {
    const db = makeDb({ payouts: [{ id: 'payout-existing', hedger_position_id: 'pos-1', status: 'processing' }] })
    await processPayouts(db as never, fakeStripe() as never)
    expect(db.rows('payouts')).toHaveLength(1)
  })

  it('marks the contract settled only after the payout is recorded', async () => {
    const db = makeDb()
    await processPayouts(db as never, fakeStripe() as never)
    const payoutIdx = db.log.findIndex((e) => e.table === 'payouts' && e.op === 'insert')
    const settleIdx = db.log.findIndex((e) => e.table === 'contracts' && e.row.status === 'settled')
    expect(payoutIdx).toBeGreaterThanOrEqual(0)
    expect(settleIdx).toBeGreaterThan(payoutIdx)
  })

  it('notifies the buyer (coverage_paid) and the provider (provider_settled)', async () => {
    const db = makeDb()
    await processPayouts(db as never, fakeStripe() as never)
    const types = db.rows('notifications').map((n) => n.type)
    expect(types).toContain('coverage_paid')
    expect(types).toContain('provider_settled')
  })
})

// ---------------------------------------------------------------------------
// Recurring settlement
// ---------------------------------------------------------------------------

describe('processPayouts — recurring contracts', () => {
  const recurring: Contract = { ...oneTimeContract, id: 'rc-1', slug: 'rain-cdmx-recurring', is_recurring: true }

  const day1 = '2026-06-15'
  const day2 = '2026-06-16'
  const day3 = '2026-06-17'
  const day4 = '2026-06-18'
  const windowStart = '2026-06-14T00:00:00.000Z'
  const windowEnd = '2026-06-19T23:59:59.000Z'
  const at = (day: string, utcTime = '12:00:00') => `${day}T${utcTime}.000Z`

  function recurringPosition(overrides: Partial<HedgerPosition> = {}): HedgerPosition {
    return {
      ...basePosition,
      id: 'rpos-1',
      contract_id: 'rc-1',
      purchased_at: windowStart,
      expires_at: windowEnd,
      payouts_remaining: 1,
      payouts_made: 0,
      last_payout_date: null,
      ...overrides,
    }
  }

  function recurringDb(positions: HedgerPosition[], readingTimes: string[]) {
    return makeDb({
      contracts: [recurring],
      positions,
      providers: [],
      readings: readingTimes.map((t) => reading('rc-1', t)),
    })
  }

  it('basic position (1 payout) pays once and ends paid_out; the contract never settles', async () => {
    const db = recurringDb([recurringPosition()], [at(day1), at(day2)])
    const stripe = fakeStripe()

    expect(await processPayouts(db as never, stripe as never)).toBe(1)
    expect(stripe.balanceCalls).toHaveLength(1)
    // The fake enforces the hedger_positions status CHECK, so a status the DB
    // rejects (the old 'knocked_out') fails this assertion.
    expect(position(db, 'rpos-1')).toMatchObject({ status: 'paid_out', payouts_remaining: 0, payouts_made: 1, last_payout_date: day1 })
    expect(db.rows('contracts')[0]).toMatchObject({ status: 'active', settled_outcome: null })
  })

  it('pro position (3 payouts) + 4 trigger days → exactly 3 payouts, then paid_out', async () => {
    const db = recurringDb([recurringPosition({ payouts_remaining: 3 })], [at(day1), at(day2), at(day3), at(day4)])
    const stripe = fakeStripe()
    expect(await processPayouts(db as never, stripe as never)).toBe(3)
    expect(stripe.balanceCalls).toHaveLength(3)
    expect(position(db, 'rpos-1')).toMatchObject({ status: 'paid_out', payouts_remaining: 0, payouts_made: 3 })
  })

  it('logs when the position update is rejected instead of failing silently', async () => {
    const db = recurringDb([recurringPosition()], [at(day1)])
    const rejected = { message: 'violates check constraint' }
    vi.spyOn(db, 'violation').mockImplementation((table: string) => (table === 'hedger_positions' ? rejected : null))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await processPayouts(db as never, fakeStripe() as never)

    expect(errSpy).toHaveBeenCalledWith('Failed to update recurring position', 'rpos-1', rejected)
    vi.restoreAllMocks()
  })

  it('a second run pays nothing new', async () => {
    const db = recurringDb([recurringPosition({ payouts_remaining: 3 })], [at(day1), at(day2)])
    const stripe = fakeStripe()
    await processPayouts(db as never, stripe as never)
    expect(await processPayouts(db as never, stripe as never)).toBe(0)
    expect(stripe.balanceCalls).toHaveLength(2)
  })

  it('two readings on the same day → only ONE payout', async () => {
    const db = recurringDb([recurringPosition({ payouts_remaining: 3 })], [at(day1, '08:00:00'), at(day1, '20:00:00')])
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
  })

  it('does NOT pay for a same-day trigger that fired before the purchase', async () => {
    const db = recurringDb([recurringPosition({ purchased_at: at(day1, '15:00:00') })], [at(day1, '14:00:00')])
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })

  it('does NOT pay a day whose first trigger preceded the purchase, even if it fired again after', async () => {
    // 08:00 and 10:00 local triggers; bought at 09:00 local. The day's event
    // started before the buyer was covered.
    const db = recurringDb([recurringPosition({ purchased_at: at(day1, '15:00:00') })], [at(day1, '14:00:00'), at(day1, '16:00:00')])
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })

  it('pays for a same-day trigger that fired after the purchase', async () => {
    const db = recurringDb([recurringPosition({ purchased_at: at(day1, '08:00:00') })], [at(day1, '13:00:00')])
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
  })

  it('a pre-purchase same-day trigger does not block payouts on later days', async () => {
    const db = recurringDb(
      [recurringPosition({ purchased_at: at(day1, '16:00:00'), payouts_remaining: 3 })],
      [at(day1, '14:00:00'), at(day2)],
    )
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
    expect(db.rows('payouts')[0].trigger_day).toBe(day2)
  })

  it('an evening window straddling UTC midnight pays only ONCE (one local trigger-day)', async () => {
    // 17:00–20:00 local = 23:00–02:00 UTC: readings either side of UTC
    // midnight are the same jam.
    const db = recurringDb([recurringPosition({ payouts_remaining: 3 })], [at(day1, '23:30:00'), at(day2, '00:15:00')])
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
  })

  it('triggers on two distinct local days pay twice', async () => {
    const db = recurringDb([recurringPosition({ payouts_remaining: 3 })], [at(day1, '23:30:00'), at(day2, '23:30:00')])
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(2)
  })

  it('a trigger day outside the position window → no payout', async () => {
    const db = recurringDb(
      [recurringPosition({ expires_at: '2026-06-16T23:59:59.000Z', payouts_remaining: 3 })],
      [at(day4)],
    )
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })

  it('settles from coverage_start (payment), not purchased_at (checkout opened)', async () => {
    // Checkout opened 08:00 local, trigger 08:30, paid 09:00. The trigger
    // fired before coverage began, so the day is not covered.
    const db = recurringDb(
      [recurringPosition({ purchased_at: at(day1, '14:00:00'), coverage_start: at(day1, '15:00:00'), coverage_end: windowEnd })],
      [at(day1, '14:30:00')],
    )
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })

  it('stops paying at coverage_end', async () => {
    const db = recurringDb(
      [recurringPosition({ coverage_start: windowStart, coverage_end: '2026-06-16T23:59:59.000Z', payouts_remaining: 3 })],
      [at(day3)],
    )
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })

  it('day-based coverage end is exclusive (no extra day at the closing midnight)', async () => {
    // Covers Jun 15 only: local midnight Jun 15 → local midnight Jun 16.
    const db = recurringDb(
      [recurringPosition({ coverage_start: '2026-06-15T06:00:00.000Z', coverage_end: '2026-06-16T06:00:00.000Z', payouts_remaining: 3 })],
      [at(day1), at(day2)],
    )
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
    expect(db.rows('payouts')[0].trigger_day).toBe(day1)
  })

  it('terms v2: a weekend trigger is not covered; the next weekday one pays', async () => {
    // 2026-06-14 is a Sunday, 06-15 a Monday.
    const terms = { terms_version: 2, trigger_condition: { metric: 'x', operator: 'gte', threshold: 1 } }
    const db = recurringDb([recurringPosition({ ...terms, payouts_remaining: 3 })], [])
    for (const t of [at('2026-06-14'), at(day1)]) db.rows('oracle_readings').push({ ...reading('rc-1', t), value: { x: 2 } })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
    expect(db.rows('payouts')[0].trigger_day).toBe(day1)
  })

  it('terms v1 still pays a weekend trigger', async () => {
    const terms = { terms_version: 1, trigger_condition: { metric: 'x', operator: 'gte', threshold: 1 } }
    const db = recurringDb([recurringPosition({ ...terms, payouts_remaining: 3 })], [])
    db.rows('oracle_readings').push({ ...reading('rc-1', at('2026-06-14')), value: { x: 2 } })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
  })

  it('frozen terms: pays the amount sold, not a later tier edit', async () => {
    // Sold at $500; the tier was later lowered to $100.
    const db = recurringDb([recurringPosition({ terms_version: 1, trigger_condition: { metric: 'x', operator: 'gte', threshold: 1 }, payout_amount_usd: 500 })], [])
    db.rows('oracle_readings').push({ ...reading('rc-1', at(day1)), value: { x: 2 } })
    db.rows('coverage_tiers')[0].payout_usd = 100
    const stripe = fakeStripe()
    expect(await processPayouts(db as never, stripe as never)).toBe(1)
    expect(stripe.balanceCalls[0].amount).toBe(-50000)
  })

  it('frozen terms: settles on the strike sold, ignoring trigger_met written under a recalibrated strike', async () => {
    const urban: Contract = { ...recurring, trigger_type: 'urban' }
    const terms = { terms_version: 1, trigger_condition: { metric: 'traffic_index', operator: 'gt', threshold: 50 }, strike_baseline_s: 1800 }
    const db = makeDb({ contracts: [urban], positions: [recurringPosition({ ...terms, payouts_remaining: 3 })], providers: [], readings: [] })
    db.rows('oracle_readings').push(
      // day1: 50-min trip, recalibrated baseline 40 min → stored false; +67% vs sold 30 min → pays
      { ...reading('rc-1', at(day1)), trigger_met: false, value: { traffic_index: 25, duration_s: 3000 } },
      // day2: 40-min trip, loosened baseline 25 min → stored true; +33% vs sold → no pay
      { ...reading('rc-1', at(day2)), trigger_met: true, value: { traffic_index: 60, duration_s: 2400 } },
    )
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
    expect(db.rows('payouts').map((p) => p.trigger_day)).toEqual([day1])
  })

  it('frozen terms: enforces the cap from payouts made even if the counter is stale', async () => {
    // Basic, already paid on day1, but the position update was lost so the
    // counter still says 1 remaining.
    const terms = { terms_version: 1, max_payouts: 1, trigger_condition: { metric: 'x', operator: 'gte', threshold: 1 } }
    const db = makeDb({
      contracts: [recurring],
      positions: [recurringPosition({ ...terms, payouts_remaining: 1 })],
      providers: [],
      readings: [],
      payouts: [{ id: 'p-day1', hedger_position_id: 'rpos-1', trigger_day: day1, status: 'completed' }],
    })
    db.rows('oracle_readings').push({ ...reading('rc-1', at(day1)), value: { x: 2 } }, { ...reading('rc-1', at(day2)), value: { x: 2 } })
    const stripe = fakeStripe()
    expect(await processPayouts(db as never, stripe as never)).toBe(0)
    expect(stripe.balanceCalls).toHaveLength(0)
    expect(position(db, 'rpos-1')).toMatchObject({ status: 'paid_out', payouts_remaining: 0 })
  })

  it('reads past the 1000-row response cap (no trigger day silently dropped)', async () => {
    // 1,050 triggered readings early on day1 before the purchase, then one
    // payable trigger on day3. A single capped select ordered by time never
    // reaches day3.
    const early = Array.from({ length: 1050 }, (_, i) => iso(Date.parse(at(day1, '12:00:00')) + i * 10_000))
    const db = recurringDb([recurringPosition({ purchased_at: at(day1, '16:00:00') })], [...early, at(day3)])
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(1)
    expect(db.rows('payouts')[0].trigger_day).toBe(day3)
  })

  it('ignores readings on contracts with no active positions', async () => {
    const other = { ...recurring, id: 'rc-2', slug: 'other' }
    const db = makeDb({
      contracts: [recurring, other],
      positions: [recurringPosition()],
      providers: [],
      readings: [reading('rc-2', at(day1))],
    })
    expect(await processPayouts(db as never, fakeStripe() as never)).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Expiry and the settlement run
// ---------------------------------------------------------------------------

describe('expireContracts', () => {
  const expiredOneTime: Contract = { ...oneTimeContract, id: 'c-onetime', slug: 'bad-bunny', trigger_type: 'event', trigger_deadline: iso(Date.now() - DAY) }

  function expireDb(opts: { contracts?: Contract[]; positions?: HedgerPosition[]; providers?: ProviderPosition[] } = {}) {
    return makeDb({
      contracts: opts.contracts ?? [expiredOneTime],
      positions: opts.positions ?? [],
      providers: opts.providers ?? [],
      readings: [],
    })
  }

  it('returns 0 when no one-time contract has passed its deadline', async () => {
    expect(await expireContracts(expireDb({ contracts: [] }) as never)).toBe(0)
  })

  it('settles an expired one-time contract with settled_outcome=false', async () => {
    const db = expireDb()
    expect(await expireContracts(db as never)).toBe(1)
    expect(db.rows('contracts')[0]).toMatchObject({ status: 'settled', settled_outcome: false })
  })

  it('returns full capital to providers when the contract expires untriggered', async () => {
    const db = expireDb({ providers: [{ ...providerPosition, id: 'pp-event', contract_id: 'c-onetime', capital_deposited_usd: 5000 }] })
    await expireContracts(db as never)
    expect(db.rows('provider_positions')[0]).toMatchObject({ status: 'settled', actual_return_usd: 5000 })
  })

  it('expires and notifies active positions on an expired one-time contract', async () => {
    const db = expireDb({ positions: [{ ...basePosition, id: 'hp-1', contract_id: 'c-onetime' }] })
    await expireContracts(db as never)
    expect(position(db, 'hp-1').status).toBe('expired')
    expect(db.rows('notifications').map((n) => n.type)).toContain('coverage_expired')
  })

  it('expires recurring positions past expires_at and leaves live ones', async () => {
    const recurring = { ...oneTimeContract, id: 'rc-1', is_recurring: true, trigger_deadline: null }
    const db = expireDb({
      contracts: [recurring as Contract],
      positions: [
        { ...basePosition, id: 'old', contract_id: 'rc-1', expires_at: iso(Date.now() - HOUR) },
        { ...basePosition, id: 'live', contract_id: 'rc-1', expires_at: iso(Date.now() + HOUR) },
      ],
    })
    await expireContracts(db as never)
    expect(position(db, 'old').status).toBe('expired')
    expect(position(db, 'live').status).toBe('active')
  })
})

describe('runSettlement', () => {
  const recurring: Contract = { ...oneTimeContract, id: 'rc-1', is_recurring: true, trigger_deadline: null }

  it('pays a position on its last covered day before expiring it', async () => {
    // Coverage ended an hour ago; the trigger landed inside it. Run in
    // parallel, expiry could flip the position first and the payout was lost.
    const db = makeDb({
      contracts: [recurring],
      positions: [{ ...basePosition, contract_id: 'rc-1', purchased_at: iso(Date.now() - 2 * DAY), expires_at: iso(Date.now() - HOUR), payouts_remaining: 3 }],
      providers: [],
      readings: [reading('rc-1', iso(Date.now() - 3 * HOUR))],
    })
    const result = await runSettlement(db as never, fakeStripe() as never)
    expect(result).toEqual({ paid: 1, expired: 0 })
    expect(position(db, 'pos-1')).toMatchObject({ status: 'expired', payouts_made: 1 })
  })

  it('records the run with the readings that caused payouts', async () => {
    const r = reading('rc-1', iso(Date.now() - 3 * HOUR))
    const db = makeDb({
      contracts: [recurring],
      positions: [{ ...basePosition, contract_id: 'rc-1', purchased_at: iso(Date.now() - 2 * DAY), payouts_remaining: 1 }],
      providers: [],
      readings: [r],
    })
    await runSettlement(db as never, fakeStripe() as never)
    expect(db.rows('settlement_runs')).toEqual([
      expect.objectContaining({ payouts_made: 1, readings_scanned: 1, trigger_reading_ids: [r.id], error: null }),
    ])
  })

  it('skips expiry and records the error when payouts fail', async () => {
    const db = makeDb({
      contracts: [recurring],
      positions: [{ ...basePosition, contract_id: 'rc-1', expires_at: iso(Date.now() - HOUR) }],
      providers: [],
      readings: [],
    })
    const from = db.from.bind(db)
    vi.spyOn(db, 'from').mockImplementation((table: string) => {
      if (table === 'contracts') throw new Error('db down')
      return from(table)
    })

    await expect(runSettlement(db as never, fakeStripe() as never)).rejects.toThrow('db down')
    expect(position(db, 'pos-1').status).toBe('active')
    expect(db.rows('settlement_runs')[0]).toMatchObject({ error: 'db down' })
    vi.restoreAllMocks()
  })
})
