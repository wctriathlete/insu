import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { mockPoll } = vi.hoisted(() => ({
  // Simulates a run where 3 contracts were due and all 3 got readings.
  mockPoll: vi.fn(async (_db: unknown, _f: unknown, _t: unknown, stats: { due: number }) => {
    stats.due = 3
    return 3
  }),
}))

vi.mock('@/lib/oracle/poll', () => ({
  pollContracts: mockPoll,
  POLLABLE_TRIGGER_TYPES: ['weather', 'urban', 'fuel'],
}))

async function makeRequest(secret: string, query = '') {
  vi.resetModules()
  const { POST } = await import('@/app/api/oracle-poll/route')
  return POST(new NextRequest(`http://localhost/api/oracle-poll${query}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}` },
  }))
}

describe('POST /api/oracle-poll', () => {
  beforeEach(() => {
    process.env.CRON_SECRET = 'test-secret'
  })

  it('returns 401 with wrong secret', async () => {
    const res = await makeRequest('wrong')
    expect(res.status).toBe(401)
  })

  it('returns readings count with correct secret', async () => {
    const res = await makeRequest('test-secret')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ readings: 3, due: 3 })
  })

  it('forwards ?types= to pollContracts as a trigger-type filter', async () => {
    const res = await makeRequest('test-secret', '?types=urban')
    expect(res.status).toBe(200)
    const { pollContracts } = await import('@/lib/oracle/poll')
    expect(pollContracts).toHaveBeenCalledWith(undefined, undefined, ['urban'], expect.anything())
  })

  it('passes no filter (undefined) when ?types= is absent', async () => {
    await makeRequest('test-secret')
    const { pollContracts } = await import('@/lib/oracle/poll')
    expect(pollContracts).toHaveBeenCalledWith(undefined, undefined, undefined, expect.anything())
  })

  it('returns 503 when contracts were due but no readings were written', async () => {
    mockPoll.mockImplementationOnce(async (_db, _f, _t, stats) => {
      stats.due = 16
      return 0
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await makeRequest('test-secret', '?types=urban')
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ readings: 0, due: 16 })
    vi.restoreAllMocks()
  })

  it('returns 200 for an idle run with nothing due (outside every window)', async () => {
    mockPoll.mockImplementationOnce(async () => 0)
    const res = await makeRequest('test-secret', '?types=urban')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ readings: 0, due: 0 })
  })
})
