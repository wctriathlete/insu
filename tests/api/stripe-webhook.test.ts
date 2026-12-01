import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { mockConstructEvent, mockUpdate, mockRpc, mockCreateNotification, mockActivate } = vi.hoisted(() => ({
  mockConstructEvent: vi.fn(),
  mockUpdate: vi.fn(),
  mockRpc: vi.fn(),
  mockCreateNotification: vi.fn(),
  mockActivate: vi.fn(),
}))

// Activation itself (status guard, coverage stamp) is covered in
// tests/lib/positions/activate.test.ts; here we check what the webhook does
// with its result.
vi.mock('@/lib/positions/activate', () => ({ activateHedgerPosition: mockActivate }))

vi.mock('@/lib/notifications/create', () => ({
  createNotification: mockCreateNotification,
}))

vi.mock('stripe', () => ({
  default: vi.fn(function MockStripe() {
    return { webhooks: { constructEvent: mockConstructEvent } }
  }),
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => ({
      update: (...args: unknown[]) => mockUpdate(...args),
    })),
    rpc: mockRpc,
  })),
}))

function makeUpdateChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {}
  chain.eq = vi.fn().mockReturnValue(chain)
  chain.select = vi.fn().mockReturnValue(chain)
  chain.single = vi.fn().mockResolvedValue(result)
  return chain
}

async function makeRequest() {
  vi.resetModules()
  const { POST } = await import('@/app/api/stripe-webhook/route')
  return POST(new NextRequest('http://localhost/api/stripe-webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 'sig' },
    body: '{}',
  }))
}

describe('POST /api/stripe-webhook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key'
    process.env.STRIPE_SECRET_KEY = 'sk_test_key'
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
    mockConstructEvent.mockReturnValue({
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_test',
          metadata: { position_type: 'hedger', position_id: 'pos-1' },
        },
      },
    })
    mockRpc.mockResolvedValue({ data: null, error: null })
  })

  it('activates the pending position for this payment and increments contract volume', async () => {
    mockActivate.mockResolvedValue({ id: 'pos-1', tier_id: 't1', premium_paid_usd: 240.27, contract_id: 'c1', user_id: 'u1' })

    const res = await makeRequest()
    expect(res.status).toBe(200)
    // Matched on the payment too, so a replayed event for another intent
    // cannot activate this position.
    expect(mockActivate).toHaveBeenCalledWith(expect.anything(), { positionId: 'pos-1', paymentIntentId: 'pi_test' })
    expect(mockRpc).toHaveBeenCalledWith('increment_contract_volume', {
      p_contract_id: 'c1',
      p_amount: 240.27,
    })
  })

  it('does nothing when the position was already activated by the server action', async () => {
    mockActivate.mockResolvedValue(null)

    const res = await makeRequest()
    expect(res.status).toBe(200)
    expect(mockRpc).not.toHaveBeenCalled()
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('does not credit the premium to pool capacity', async () => {
    mockActivate.mockResolvedValue({ id: 'pos-1', tier_id: 't1', premium_paid_usd: 240.27, contract_id: 'c1', user_id: 'u1' })

    await makeRequest()
    // Pool capacity comes from provider deposits; the primary activation path
    // (the server action) never credits premiums to capacity, so the webhook
    // fallback must not either.
    expect(mockRpc).not.toHaveBeenCalledWith('increment_tier_capacity', expect.anything())
  })

  it('tells the buyer their protection is active when the webhook activates it', async () => {
    mockActivate.mockResolvedValue({ id: 'pos-1', tier_id: 't1', premium_paid_usd: 240.27, contract_id: 'c1', user_id: 'u1' })

    await makeRequest()
    // The buyer may have closed the tab before the server action ran, so this
    // fallback is the only path that can tell them they are covered.
    expect(mockCreateNotification).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: 'u1',
      type: 'protection_purchased',
      contractId: 'c1',
      body: expect.stringContaining('POS-1'),
    }))
  })

  describe('provider deposits', () => {
    beforeEach(() => {
      mockConstructEvent.mockReturnValue({
        type: 'payment_intent.succeeded',
        data: { object: { id: 'pi_test', metadata: { position_type: 'provider', position_id: 'prov-1' } } },
      })
    })

    it('activates a pending deposit and credits its capital to the pool', async () => {
      const chain = makeUpdateChain({ data: { tier_id: 't1', capital_deposited_usd: 10 }, error: null })
      mockUpdate.mockReturnValue(chain)

      const res = await makeRequest()
      expect(res.status).toBe(200)
      expect(chain.eq).toHaveBeenCalledWith('status', 'pending_payment')
      expect(mockRpc).toHaveBeenCalledWith('increment_tier_capacity', { p_tier_id: 't1', p_amount: 10 })
    })

    it('does not credit capacity when the deposit was already activated', async () => {
      mockUpdate.mockReturnValue(makeUpdateChain({ data: null, error: { message: 'no rows' } }))

      const res = await makeRequest()
      expect(res.status).toBe(200)
      expect(mockRpc).not.toHaveBeenCalled()
    })
  })
})
