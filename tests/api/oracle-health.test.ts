import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { state } = vi.hoisted(() => ({
  state: { contracts: [] as unknown[], lastRead: {} as Record<string, string | null> },
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      let contractId = ''
      for (const m of ['select', 'in', 'order']) q[m] = () => q
      q.eq = (col: string, v: string) => {
        if (col === 'contract_id') contractId = v
        return q
      }
      q.limit = async () => {
        const at = state.lastRead[contractId]
        return { data: at ? [{ read_at: at }] : [], error: null }
      }
      q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: table === 'contracts' ? state.contracts : [], error: null }).then(res)
      return q
    },
  })),
}))

async function call(secret = 'test-secret') {
  vi.resetModules()
  const { GET } = await import('@/app/api/oracle-health/route')
  return GET(new NextRequest('http://localhost/api/oracle-health', { headers: { authorization: `Bearer ${secret}` } }))
}

describe('GET /api/oracle-health', () => {
  beforeEach(() => {
    process.env.CRON_SECRET = 'test-secret'
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key'
    state.contracts = [{ id: 'f1', slug: 'flood-heavy-rain-cdmx', trigger_type: 'flood', corridor: null }]
  })

  it('rejects calls without the cron secret', async () => {
    expect((await call('wrong')).status).toBe(401)
  })

  it('returns 200 when every live feed is on schedule', async () => {
    state.lastRead = { f1: new Date().toISOString() }
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, checked: 1 })
  })

  it('returns 503 naming the feeds that fell behind', async () => {
    state.lastRead = { f1: new Date(Date.now() - 3 * 3_600_000).toISOString() }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await call()
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.problems).toEqual([expect.objectContaining({ slug: 'flood-heavy-rain-cdmx', limitMinutes: 90 })])
    vi.restoreAllMocks()
  })
})
