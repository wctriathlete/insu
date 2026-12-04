import { describe, it, expect, vi, beforeEach } from 'vitest'
import { dailyHazard, priceTenor } from '@/lib/pricing/derivative'

// vi.hoisted ensures these are created before vi.mock factories run (which are hoisted)
const {
  mockGetUser,
  mockTierQuery,
  mockContractQuery,
  mockPositionInsert,
  mockPaymentIntentsCreate,
  mockPaymentIntentsUpdate,
  mockPaymentIntentsRetrieve,
  mockPendingCountQuery,
  mockOracleReadingsQuery,
  mockServiceHedgerUpdate,
  mockServiceHedgerSelect,
  mockServiceProviderUpdate,
  mockServiceProviderSelect,
  mockRpc,
  mockCreateNotification,
  mockActivate,
  mockExpireStaleCheckouts,
  mockCheckNewPosition,
  mockLoadCityPool,
  mockPricingV2Enabled,
  mockLoadHazard,
} = vi.hoisted(() => ({
  mockGetUser: vi.fn(),
  mockTierQuery: vi.fn(),
  mockContractQuery: vi.fn(),
  mockPositionInsert: vi.fn(),
  mockPaymentIntentsCreate: vi.fn(),
  mockPaymentIntentsUpdate: vi.fn(),
  mockPaymentIntentsRetrieve: vi.fn(),
  mockPendingCountQuery: vi.fn(),
  mockOracleReadingsQuery: vi.fn(),
  mockServiceHedgerUpdate: vi.fn(),
  mockServiceHedgerSelect: vi.fn(),
  mockServiceProviderUpdate: vi.fn(),
  mockServiceProviderSelect: vi.fn(),
  mockRpc: vi.fn(),
  mockCreateNotification: vi.fn(),
  mockActivate: vi.fn(),
  mockExpireStaleCheckouts: vi.fn(),
  mockCheckNewPosition: vi.fn(),
  mockLoadCityPool: vi.fn(),
  mockPricingV2Enabled: vi.fn(),
  mockLoadHazard: vi.fn(),
}))

// The pool loader and limits are covered in tests/lib/risk/exposure.test.ts.
vi.mock('@/lib/risk/exposure', () => ({
  loadCityPool: mockLoadCityPool,
  checkNewPosition: mockCheckNewPosition,
  corridorUtilization: vi.fn(() => 0),
}))

// The switch and hazard reads are covered in tests/lib/pricing/v2/sale.test.ts;
// v2Options stays real so the charged price is the engine's.
vi.mock('@/lib/pricing/v2/sale', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pricing/v2/sale')>()),
  pricingV2Enabled: mockPricingV2Enabled,
  loadHazard: mockLoadHazard,
}))

// Covered by tests/lib/positions/*.test.ts against an in-memory DB.
vi.mock('@/lib/positions/activate', () => ({ activateHedgerPosition: mockActivate }))
vi.mock('@/lib/positions/checkoutExpiry', () => ({ expireStaleCheckouts: mockExpireStaleCheckouts }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/notifications/create', () => ({ createNotification: mockCreateNotification }))

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      if (table === 'hedger_positions') {
        return {
          update: (...args: unknown[]) => mockServiceHedgerUpdate(...args),
          select: (...args: unknown[]) => mockServiceHedgerSelect(...args),
        }
      }
      if (table === 'provider_positions') {
        return {
          update: (...args: unknown[]) => mockServiceProviderUpdate(...args),
          select: (...args: unknown[]) => mockServiceProviderSelect(...args),
        }
      }
      return {}
    }),
    rpc: mockRpc,
  })),
  createClient: vi.fn(() => ({
    auth: { getUser: mockGetUser },
    from: vi.fn((table: string) => {
      if (table === 'coverage_tiers') return mockTierQuery()
      if (table === 'contracts') return mockContractQuery()
      if (table === 'oracle_readings') return mockOracleReadingsQuery()
      if (table === 'hedger_positions') {
        // mockPendingCountQuery handles the count-only guard query;
        // mockPositionInsert handles the insert chain.
        // Return an object that dispatches based on which method is called first.
        const countChain = mockPendingCountQuery()
        const insertChain = mockPositionInsert()
        return {
          select: (...args: unknown[]) => {
            // The pending-count guard calls .select('id', { count: 'exact', head: true })
            // i.e. the second argument is an object with head: true
            if (args[1] && typeof args[1] === 'object' && (args[1] as Record<string, unknown>).head === true) {
              return countChain.select(...args)
            }
            return insertChain.select(...args)
          },
          insert: (...args: unknown[]) => insertChain.insert(...args),
        }
      }
      return {}
    }),
  })),
}))

vi.mock('stripe', () => ({
  default: vi.fn(function MockStripe() {
    return {
      paymentIntents: {
        create: mockPaymentIntentsCreate,
        update: mockPaymentIntentsUpdate,
        retrieve: mockPaymentIntentsRetrieve,
      },
    }
  }),
}))

vi.mock('@/lib/utils/capacity', () => ({
  validateBuyerCapacity: vi.fn().mockReturnValue(null),
  validateProviderCapacity: vi.fn().mockReturnValue(null),
}))

// Non-recurring (one-time) tier and contract
const mockTier = {
  id: 'tier-basic',
  contract_id: 'c1',
  name: 'basic',
  premium_usd: 12,
  payout_usd: 500,
  premium_mxn: 204,
  payout_mxn: 8500,
  max_capacity_usd: 100000,
  current_capacity_usd: 0,
  max_payouts: 1,
  base_probability: 0.05,
}

const mockContract = {
  id: 'c1',
  city_slug: 'cdmx',
  trigger_type: 'events',
  status: 'active',
  launch_stage: 'live',
  is_recurring: false,
  trigger_condition: null,
  trigger_deadline: '2026-12-31T23:59:59Z',
  created_at: '2026-01-01T00:00:00Z',
}

// Recurring (urban) tier and contract
const mockRecurringTier = {
  id: 'tier-recurring',
  contract_id: 'c2',
  name: 'basic',
  premium_usd: 12,
  payout_usd: 500,
  premium_mxn: 204,
  payout_mxn: 8500,
  max_capacity_usd: 100000,
  current_capacity_usd: 0,
  max_payouts: 1,
  base_probability: 0.05,
}

const mockRecurringContract = {
  id: 'c2',
  city_slug: 'cdmx',
  trigger_type: 'urban',
  status: 'active',
  launch_stage: 'live',
  is_recurring: true,
  trigger_condition: { metric: 'aqi', threshold: 150, operator: 'gte' },
  trigger_deadline: null,
  created_at: '2026-01-01T00:00:00Z',
}

const mockOracleReading = { value: { aqi: 100 }, read_at: new Date().toISOString() }

// Serves both oracle_readings queries in the purchase flow:
//  - the trigger-fired gate (select id ... eq(trigger_met) [gte] limit) — no .order
//  - the pricing read (select value ... order(read_at desc) limit)
// Dispatch on whether .order was called before .limit.
function makeOracleChain(reading: unknown | null, firedRows: unknown[] = []) {
  const chain: Record<string, unknown> = {}
  let ordered = false
  chain.select = vi.fn().mockReturnValue(chain)
  chain.eq = vi.fn().mockReturnValue(chain)
  chain.gte = vi.fn().mockReturnValue(chain)
  chain.order = vi.fn(() => {
    ordered = true
    return chain
  })
  chain.limit = vi.fn(() =>
    Promise.resolve(
      ordered
        ? { data: reading ? [reading] : [], error: null }
        : { data: firedRows, error: null },
    ),
  )
  return chain
}

function makeContractChain(contract: unknown) {
  const chain = { select: vi.fn(), eq: vi.fn(), single: vi.fn() }
  chain.select.mockReturnValue(chain)
  chain.eq.mockReturnValue(chain)
  chain.single.mockResolvedValue({ data: contract, error: null })
  return chain
}

function setupMocks(opts: { recurring?: boolean; firedRows?: unknown[]; reading?: unknown } = {}) {
  mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } } })

  const tier = opts.recurring ? mockRecurringTier : mockTier
  const contract = opts.recurring ? mockRecurringContract : mockContract

  const tierChain = { select: vi.fn(), eq: vi.fn(), single: vi.fn() }
  tierChain.select.mockReturnValue(tierChain)
  tierChain.eq.mockReturnValue(tierChain)
  tierChain.single.mockResolvedValue({ data: tier, error: null })
  mockTierQuery.mockReturnValue(tierChain)

  const contractChain = { select: vi.fn(), eq: vi.fn(), single: vi.fn() }
  contractChain.select.mockReturnValue(contractChain)
  contractChain.eq.mockReturnValue(contractChain)
  contractChain.single.mockResolvedValue({ data: contract, error: null })
  mockContractQuery.mockReturnValue(contractChain)

  // Oracle readings mock: trigger-fired gate (both paths) + pricing read (recurring)
  mockOracleReadingsQuery.mockReturnValue(
    makeOracleChain(
      opts.reading !== undefined ? opts.reading : (opts.recurring ? mockOracleReading : null),
      opts.firedRows ?? [],
    ),
  )

  const posInsertChain = { insert: vi.fn(), select: vi.fn(), single: vi.fn() }
  posInsertChain.insert.mockReturnValue(posInsertChain)
  posInsertChain.select.mockReturnValue(posInsertChain)
  posInsertChain.single.mockResolvedValue({ data: { id: 'pos-1' }, error: null })
  mockPositionInsert.mockReturnValue(posInsertChain)

  // Default: 0 pending positions (guard does not trigger)
  // The full chain is: .select(...).eq(...).eq(...) and is then awaited.
  // Make the chain thenable so awaiting it resolves to the count result.
  const makeCountChain = (count: number) => {
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn().mockReturnValue(chain)
    chain.eq = vi.fn().mockReturnValue(chain)
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ count, error: null }).then(resolve)
    return chain
  }
  mockPendingCountQuery.mockReturnValue(makeCountChain(0))

  mockPaymentIntentsCreate.mockResolvedValue({ id: 'pi_test', client_secret: 'secret_test' })
  mockPaymentIntentsUpdate.mockResolvedValue({})
  mockLoadCityPool.mockResolvedValue({ collateralUsd: 10_000, positions: [] })
  mockCheckNewPosition.mockReturnValue(null)
  mockPricingV2Enabled.mockResolvedValue(false)
  mockLoadHazard.mockResolvedValue({ p: 0.12, sigma: 0.04, phi: 0.11, nDays: 104 })
}

describe('createHedgerPaymentIntent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock_key'
    setupMocks()
  })

  it('charges full premium when no period given (one-time contract)', async () => {
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-basic')
    // 12.00 USD = 1200 cents
    expect(mockPaymentIntentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 1200 }),
    )
  })

  it('charges live engine price for 7-day recurring contract', async () => {
    setupMocks({ recurring: true })
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-recurring', 7)

    // Compute expected premium using the real derivative engine
    const reading = mockOracleReading
    const condition = mockRecurringContract.trigger_condition as Parameters<typeof dailyHazard>[2]
    const p = dailyHazard(Number(mockRecurringTier.base_probability), reading, condition)
    // current_capacity_usd = 0, max_capacity_usd = 100000 → capacityFactor = 1.0
    const { premiumUsd: expectedPremium } = priceTenor(
      mockRecurringTier.payout_usd,
      7,
      p,
      mockRecurringTier.max_payouts,
      { capacityFactor: 1.0 },
    )
    const expectedCents = Math.max(50, Math.round(expectedPremium * 100))

    const call = mockPaymentIntentsCreate.mock.calls[0][0]
    expect(call.amount).toBe(expectedCents)
  })

  it('stores coverage_period_days on the position for recurring contract', async () => {
    setupMocks({ recurring: true })
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-recurring', 7)
    const posChain = mockPositionInsert()
    const insertArg = posChain.insert.mock.calls[0][0]
    expect(insertArg.coverage_period_days).toBe(7)
  })

  it('stores null coverage_period_days when no period given (one-time contract)', async () => {
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-basic')
    const posChain = mockPositionInsert()
    const insertArg = posChain.insert.mock.calls[0][0]
    expect(insertArg.coverage_period_days).toBeNull()
  })

  it('sets expires_at to trigger_deadline when no period given (one-time contract)', async () => {
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-basic')
    const posChain = mockPositionInsert()
    const insertArg = posChain.insert.mock.calls[0][0]
    // toISOString() normalises to .000Z; compare as Date to avoid format mismatch
    expect(new Date(insertArg.expires_at).getTime()).toBe(new Date(mockContract.trigger_deadline).getTime())
  })

  it('previews expires_at as the end of whole-day coverage for a windowless recurring contract', async () => {
    setupMocks({ recurring: true })
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const { coverageFor } = await import('@/lib/utils/coverageWindow')
    const before = coverageFor(new Date(), 7, null).end
    await createHedgerPaymentIntent('tier-recurring', 7)
    const insertArg = mockPositionInsert().insert.mock.calls[0][0]
    // 7 full market days starting tomorrow — not clamped to the deadline
    expect(insertArg.expires_at).toBe(before)
  })

  it('previews expires_at as the close of the T-th window for a corridor contract', async () => {
    setupMocks({ recurring: true })
    const corridorContract = { ...mockRecurringContract, corridor: { window_start: '07:00:00', window_end: '10:00:00' } }
    mockContractQuery.mockReturnValue(makeContractChain(corridorContract))
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const { coverageFor } = await import('@/lib/utils/coverageWindow')
    const expected = coverageFor(new Date(), 3, { start: '07:00:00', end: '10:00:00' }).end
    await createHedgerPaymentIntent('tier-recurring', 3)
    expect(mockPositionInsert().insert.mock.calls[0][0].expires_at).toBe(expected)
  })

  it('refuses to sell when the contract\'s data source has gone dark', async () => {
    setupMocks({ recurring: true, reading: { value: { aqi: 100 }, read_at: new Date(Date.now() - 30 * 3_600_000).toISOString() } })
    mockContractQuery.mockReturnValue(makeContractChain({ ...mockRecurringContract, trigger_type: 'flood' }))
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-recurring', 7)
    expect(result).toMatchObject({ code: 'sourcePaused' })
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
  })

  it('checks the sale against its city pool with the days it would cover', async () => {
    setupMocks({ recurring: true })
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-recurring', 7)
    expect(mockLoadCityPool).toHaveBeenCalledWith(expect.anything(), 'cdmx')
    expect(mockCheckNewPosition).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      contract_id: 'c2', payout_usd: 500, max_payouts: 1, days: expect.arrayContaining([expect.any(String)]),
    }))
    expect(mockCheckNewPosition.mock.calls[0][1].days).toHaveLength(7)
  })

  it('refuses a sale the exposure limits reject, before charging', async () => {
    setupMocks({ recurring: true })
    mockCheckNewPosition.mockReturnValue({ reason: 'corridorDayLimit', day: '2026-12-02', limitUsd: 2000 })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    expect(await createHedgerPaymentIntent('tier-recurring', 7)).toMatchObject({ code: 'capacityTooLow' })
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
    vi.mocked(console.warn).mockRestore()
  })

  it('reports an unfunded city as no capital yet', async () => {
    setupMocks({ recurring: true })
    mockCheckNewPosition.mockReturnValue({ reason: 'noCapital' })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    expect(await createHedgerPaymentIntent('tier-recurring', 7)).toMatchObject({ code: 'noCapital' })
    vi.mocked(console.warn).mockRestore()
  })

  it('refuses fuel Pro while it is being recalibrated', async () => {
    setupMocks({ recurring: true })
    mockContractQuery.mockReturnValue(makeContractChain({ ...mockRecurringContract, trigger_type: 'fuel' }))
    mockTierQuery.mockReturnValue(makeContractChain({ ...mockRecurringTier, max_payouts: 3 }))
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-recurring', 7)
    expect(result).toMatchObject({ code: 'tierPaused' })
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
  })

  it('refuses a contract withdrawn for calibration', async () => {
    mockContractQuery.mockReturnValue(makeContractChain({ ...mockContract, launch_stage: 'calibrating' }))
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    expect(await createHedgerPaymentIntent('tier-basic')).toMatchObject({ code: 'closed' })
  })

  it('refuses a Pro (multi-payout) tier for periods under 3 days', async () => {
    setupMocks({ recurring: true })
    mockTierQuery.mockReturnValue(makeContractChain({ ...mockRecurringTier, max_payouts: 3 }))
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-recurring', 1)
    expect(result).toMatchObject({ code: 'periodUnavailable' })
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
  })

  it('freezes the terms sold on the position (trigger, strike, payout, max payouts)', async () => {
    setupMocks({ recurring: true })
    const corridorContract = { ...mockRecurringContract, corridor: { window_start: '07:00:00', window_end: '10:00:00', baseline_duration_s: 1800 } }
    mockContractQuery.mockReturnValue(makeContractChain(corridorContract))
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-recurring', 7)
    expect(mockPositionInsert().insert.mock.calls[0][0]).toMatchObject({
      terms_version: 1,
      max_payouts: 1,
      payout_amount_usd: 500,
      trigger_condition: { metric: 'aqi', threshold: 150, operator: 'gte' },
      strike_baseline_s: 1800,
    })
  })

  it('inserts reserved_usd = max_payouts * payout_usd for recurring contract', async () => {
    setupMocks({ recurring: true })
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-recurring', 7)
    const posChain = mockPositionInsert()
    const insertArg = posChain.insert.mock.calls[0][0]
    expect(insertArg.reserved_usd).toBe(mockRecurringTier.max_payouts * mockRecurringTier.payout_usd)
  })

  it('inserts payouts_remaining = max_payouts for recurring contract', async () => {
    setupMocks({ recurring: true })
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-recurring', 7)
    const posChain = mockPositionInsert()
    const insertArg = posChain.insert.mock.calls[0][0]
    expect(insertArg.payouts_remaining).toBe(mockRecurringTier.max_payouts)
  })

  it('returns error when no periodDays given for recurring contract', async () => {
    setupMocks({ recurring: true })
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-recurring')
    expect(result).toEqual({ error: 'Choose a protection period', code: 'choosePeriod' })
  })

  it('returns clientSecret and the stored expires_at on success', async () => {
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-basic', 7)
    expect(result).toHaveProperty('clientSecret', 'secret_test')
    // expiresAt must match the position row so the UI shows the real window
    const posChain = mockPositionInsert()
    const insertArg = posChain.insert.mock.calls[0][0]
    expect((result as { expiresAt: string }).expiresAt).toBe(insertArg.expires_at)
  })

  it('expires this buyer\'s abandoned checkouts before counting pending ones', async () => {
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-basic')
    expect(mockExpireStaleCheckouts).toHaveBeenCalledWith(expect.anything(), expect.anything(), { userId: 'user-1' })
  })

  it('still sells when expiring stale checkouts fails', async () => {
    mockExpireStaleCheckouts.mockRejectedValueOnce(new Error('stripe down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-basic')
    expect(result).toHaveProperty('clientSecret')
    vi.mocked(console.error).mockRestore()
  })

  it('rejects when user has 5 or more pending_payment positions', async () => {
    // Override the count mock to return 5 pending positions
    // Re-use the same makeCountChain helper via the module-level setupMocks pattern
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn().mockReturnValue(chain)
    chain.eq = vi.fn().mockReturnValue(chain)
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ count: 5, error: null }).then(resolve)
    mockPendingCountQuery.mockReturnValue(chain)

    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-basic')
    expect(result).toEqual({
      error: 'You have too many pending purchases. Complete or cancel them before buying again.',
      code: 'tooManyPending',
    })
    // Stripe and position insert should not have been called
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
    expect(mockPositionInsert().insert).not.toHaveBeenCalled()
  })

  describe('live-contract gate', () => {
    // The market page hides these, but the server action is callable directly
    // with any tier id (tiers are publicly readable), so it must refuse too.
    it.each([
      ['coming soon', { launch_stage: 'coming_soon' }],
      ['cancelled', { status: 'cancelled' }],
      ['settled', { status: 'settled' }],
    ])('rejects a purchase on a %s contract', async (_label, override) => {
      setupMocks({ recurring: true })
      mockContractQuery.mockReturnValue(makeContractChain({ ...mockRecurringContract, ...override }))
      const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await createHedgerPaymentIntent('tier-recurring', 1)
      expect(result).toEqual(expect.objectContaining({ code: 'closed' }))
      expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
    })
  })

  describe('trigger-fired purchase gate', () => {
    it('rejects recurring purchase when the trigger already fired today', async () => {
      setupMocks({ recurring: true, firedRows: [{ id: 'r-fired' }] })
      const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await createHedgerPaymentIntent('tier-recurring', 7)
      expect(result).toHaveProperty('error')
      expect((result as { error: string }).error).toMatch(/triggered/i)
      expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
    })

    it('scopes the recurring gate to the current market-local day, not the UTC day', async () => {
      // 01:00 UTC on the 8th is 19:00 on the 7th in market time (UTC-6):
      // the gate must look back to the local day start (06:00Z), or an
      // evening trigger before UTC midnight would reopen purchases at 00:00Z.
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-07-08T01:00:00.000Z'))
      try {
        setupMocks({ recurring: true })
        const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
        await createHedgerPaymentIntent('tier-recurring', 7)
        const chain = mockOracleReadingsQuery.mock.results[0]?.value
        expect(chain.gte).toHaveBeenCalledWith('read_at', '2026-07-07T06:00:00Z')
      } finally {
        vi.useRealTimers()
      }
    })

    it('rejects recurring purchase when the latest reading shows the trigger active', async () => {
      // Cross-UTC-midnight case: no trigger_met reading yet "today", but the
      // most recent reading (late yesterday UTC) still has the trigger active.
      setupMocks({ recurring: true, reading: { value: { aqi: 200 }, trigger_met: true } })
      const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await createHedgerPaymentIntent('tier-recurring', 7)
      expect(result).toHaveProperty('error')
      expect((result as { error: string }).error).toMatch(/active/i)
      expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
    })

    it('rejects one-time purchase once the contract has triggered', async () => {
      setupMocks({ firedRows: [{ id: 'r-fired' }] })
      const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await createHedgerPaymentIntent('tier-basic')
      expect(result).toHaveProperty('error')
      expect((result as { error: string }).error).toMatch(/triggered/i)
      expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
    })

    it('allows recurring purchase when the trigger has not fired today and is not active', async () => {
      setupMocks({ recurring: true })
      const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await createHedgerPaymentIntent('tier-recurring', 7)
      expect(result).toHaveProperty('clientSecret')
    })
  })
})

describe('createHedgerPaymentIntent — pricing v2 switch on', () => {
  const corridorContract = {
    ...mockRecurringContract,
    trigger_condition: { metric: 'traffic_index', operator: 'gt', threshold: 50 },
    corridor: { window_start: '07:00:00', window_end: '10:00:00', baseline_duration_s: 1800 },
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock_key'
    setupMocks({ recurring: true })
    mockContractQuery.mockReturnValue(makeContractChain(corridorContract))
    mockPricingV2Enabled.mockResolvedValue(true)
  })

  it('sells business windows at the v2 price under terms v2', async () => {
    const { v2Options } = await import('@/lib/pricing/v2/sale')
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await createHedgerPaymentIntent('tier-recurring', 5)
    expect(result).toHaveProperty('clientSecret')
    const expected = v2Options({
      tier: mockRecurringTier,
      hazard: { p: 0.12, sigma: 0.04, phi: 0.11, nDays: 104 },
      contractId: 'c2',
      window: { start: '07:00:00', end: '10:00:00' },
    }).find((o) => o.windows === 5)!
    expect(mockPaymentIntentsCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: Math.round(expected.premiumUsd * 100) }))
    const inserted = mockPositionInsert.mock.results[0].value.insert.mock.calls[0][0]
    expect(inserted).toMatchObject({ terms_version: 2, coverage_period_days: 5, premium_paid_usd: expected.premiumUsd })
  })

  it('sells during a jam and after today\'s trigger (coverage starts at the next window)', async () => {
    setupMocks({ recurring: true, firedRows: [{ id: 'r-fired' }], reading: { value: { traffic_index: 90 }, trigger_met: true, read_at: new Date().toISOString() } })
    mockContractQuery.mockReturnValue(makeContractChain(corridorContract))
    mockPricingV2Enabled.mockResolvedValue(true)
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    expect(await createHedgerPaymentIntent('tier-recurring', 1)).toHaveProperty('clientSecret')
  })

  it('refuses periods off the {1,5,10,20} menu', async () => {
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    expect(await createHedgerPaymentIntent('tier-recurring', 7)).toEqual(expect.objectContaining({ code: 'periodUnavailable' }))
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
  })

  it('refuses periods the offer rule blocks', async () => {
    // 20 windows at p 0.12 is a near-certain payout (>80%)
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    expect(await createHedgerPaymentIntent('tier-recurring', 20)).toEqual(expect.objectContaining({ code: 'periodUnavailable' }))
  })

  it('pauses sales when the nightly hazard is missing or stale', async () => {
    mockLoadHazard.mockResolvedValue(null)
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    expect(await createHedgerPaymentIntent('tier-recurring', 5)).toEqual(expect.objectContaining({ code: 'sourcePaused' }))
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled()
  })

  it('leaves non-corridor recurring contracts on v1', async () => {
    mockContractQuery.mockReturnValue(makeContractChain(mockRecurringContract))
    const { createHedgerPaymentIntent } = await import('@/lib/actions/purchase')
    await createHedgerPaymentIntent('tier-recurring', 7)
    const inserted = mockPositionInsert.mock.results[0].value.insert.mock.calls[0][0]
    expect(inserted.terms_version).toBe(1)
  })
})

describe('activatePositionByPaymentIntent', () => {
  const activatedPosition = { tier_id: 'tier-basic', premium_paid_usd: 240.27, contract_id: 'c1' }

  function makeUpdateChain(result: { data: unknown; error: unknown }) {
    const chain: Record<string, unknown> = {}
    chain.eq = vi.fn().mockReturnValue(chain)
    chain.select = vi.fn().mockReturnValue(chain)
    chain.single = vi.fn().mockResolvedValue(result)
    return chain
  }

  function makeSelectChain(result: { data: unknown; error: unknown }) {
    const chain: Record<string, unknown> = {}
    chain.eq = vi.fn().mockReturnValue(chain)
    chain.single = vi.fn().mockResolvedValue(result)
    return chain
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock_key'
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } } })
    mockPaymentIntentsRetrieve.mockResolvedValue({
      status: 'succeeded',
      metadata: { position_type: 'hedger', position_id: 'pos-1' },
    })
    mockRpc.mockResolvedValue({ data: null, error: null })
    mockCreateNotification.mockResolvedValue(undefined)
  })

  it('activates the position and returns its id as the confirmation reference', async () => {
    mockActivate.mockResolvedValue({ id: 'pos-1', user_id: 'user-1', ...activatedPosition })

    const { activatePositionByPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await activatePositionByPaymentIntent('pi_test_secret_abc')

    expect(result).toEqual({ ok: true, positionId: 'pos-1' })
    // Only the buyer's own pending position can be activated.
    expect(mockActivate).toHaveBeenCalledWith(expect.anything(), { positionId: 'pos-1', userId: 'user-1' })
    expect(mockRpc).toHaveBeenCalledWith('increment_contract_volume', {
      p_contract_id: 'c1',
      p_amount: 240.27,
    })
  })

  it('treats a position already activated by the webhook as success, without double-counting volume', async () => {
    // No pending row matched because the Stripe webhook won the race.
    mockActivate.mockResolvedValue(null)
    mockServiceHedgerSelect.mockReturnValue(
      makeSelectChain({ data: { status: 'active', user_id: 'user-1', contract_id: 'c1' }, error: null }),
    )

    const { activatePositionByPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await activatePositionByPaymentIntent('pi_test_secret_abc')

    expect(result).toEqual({ ok: true, positionId: 'pos-1' })
    // The webhook already incremented volume when it activated the position.
    expect(mockRpc).not.toHaveBeenCalledWith('increment_contract_volume', expect.anything())
    // The webhook does not notify, so the action still must.
    expect(mockCreateNotification).toHaveBeenCalled()
  })

  it('returns an error when the payment is not confirmed', async () => {
    mockPaymentIntentsRetrieve.mockResolvedValue({
      status: 'requires_payment_method',
      metadata: { position_type: 'hedger', position_id: 'pos-1' },
    })

    const { activatePositionByPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await activatePositionByPaymentIntent('pi_test_secret_abc')

    expect(result).toEqual({ error: 'Payment not confirmed (status: requires_payment_method)' })
    expect(mockActivate).not.toHaveBeenCalled()
  })

  it('reports a still-processing payment as pending without activating anything', async () => {
    // 'processing' (e.g. bank debits) can still fail — the webhook activates on
    // payment_intent.succeeded instead.
    mockPaymentIntentsRetrieve.mockResolvedValue({
      status: 'processing',
      metadata: { position_type: 'hedger', position_id: 'pos-1' },
    })

    const { activatePositionByPaymentIntent } = await import('@/lib/actions/purchase')
    const result = await activatePositionByPaymentIntent('pi_test_secret_abc')

    expect(result).toEqual({ pending: true })
    expect(mockActivate).not.toHaveBeenCalled()
    expect(mockRpc).not.toHaveBeenCalled()
  })

  describe('provider deposits', () => {
    const activatedDeposit = { tier_id: 'tier-basic', capital_deposited_usd: 10, contract_id: 'c1' }

    beforeEach(() => {
      mockPaymentIntentsRetrieve.mockResolvedValue({
        status: 'succeeded',
        metadata: { position_type: 'provider', position_id: 'prov-1' },
      })
    })

    it('activates a pending deposit and credits its capital to the pool once', async () => {
      const chain = makeUpdateChain({ data: activatedDeposit, error: null })
      mockServiceProviderUpdate.mockReturnValue(chain)

      const { activatePositionByPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await activatePositionByPaymentIntent('pi_test_secret_abc')

      expect(result).toEqual({ ok: true, positionId: 'prov-1' })
      expect(chain.eq).toHaveBeenCalledWith('status', 'pending_payment')
      expect(mockRpc).toHaveBeenCalledTimes(1)
      expect(mockRpc).toHaveBeenCalledWith('increment_tier_capacity', { p_tier_id: 'tier-basic', p_amount: 10 })
    })

    it('does not credit capacity again when the same payment is replayed', async () => {
      // Already active (an earlier call or the webhook) — the guarded update matches nothing.
      mockServiceProviderUpdate.mockReturnValue(makeUpdateChain({ data: null, error: { message: 'no rows' } }))
      mockServiceProviderSelect.mockReturnValue(
        makeSelectChain({ data: { status: 'active', user_id: 'user-1', contract_id: 'c1' }, error: null }),
      )

      const { activatePositionByPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await activatePositionByPaymentIntent('pi_test_secret_abc')

      expect(result).toEqual({ ok: true, positionId: 'prov-1' })
      expect(mockRpc).not.toHaveBeenCalledWith('increment_tier_capacity', expect.anything())
    })

    it("rejects a deposit that belongs to someone else", async () => {
      mockServiceProviderUpdate.mockReturnValue(makeUpdateChain({ data: null, error: { message: 'no rows' } }))
      mockServiceProviderSelect.mockReturnValue(
        makeSelectChain({ data: { status: 'active', user_id: 'user-2', contract_id: 'c1' }, error: null }),
      )

      const { activatePositionByPaymentIntent } = await import('@/lib/actions/purchase')
      const result = await activatePositionByPaymentIntent('pi_test_secret_abc')

      expect(result).toMatchObject({ error: expect.stringContaining('Failed to activate position') })
      expect(mockRpc).not.toHaveBeenCalled()
    })
  })
})
