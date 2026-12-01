import { describe, it, expect, vi, beforeEach } from 'vitest'
import { FakeDb } from '../../helpers/fakeDb'

const { state } = vi.hoisted(() => ({ state: { db: null as unknown, admin: { ok: true, userId: 'admin-1' } as unknown } }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth/admin', () => ({ checkAdmin: vi.fn(async () => state.admin) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => state.db }))

const valid = { backstopUsd: 5000, corridorDayPct: 0.2, cityDayPct: 0.4, positionPct: 0.05 }

describe('updateCityPool', () => {
  let db: FakeDb
  beforeEach(() => {
    db = new FakeDb({ city_pools: [{ city: 'cdmx', backstop_usd: 0, corridor_day_pct: 0.2, city_day_pct: 0.4, position_pct: 0.05 }], admin_audit_log: [] })
    state.db = db
    state.admin = { ok: true, userId: 'admin-1' }
  })

  it('saves the backstop and limits and writes an audit entry with before/after', async () => {
    const { updateCityPool } = await import('@/lib/actions/adminCapital')
    expect(await updateCityPool('cdmx', valid)).toEqual({ ok: true })
    expect(db.rows('city_pools')[0]).toMatchObject({ backstop_usd: 5000, corridor_day_pct: 0.2 })
    expect(db.rows('admin_audit_log')[0]).toMatchObject({
      admin_id: 'admin-1',
      action: 'city_pool_updated',
      metadata: { city: 'cdmx', before: expect.objectContaining({ backstop_usd: 0 }), after: expect.objectContaining({ backstop_usd: 5000 }) },
    })
  })

  it('refuses without admin + MFA', async () => {
    state.admin = { ok: false, reason: 'MFA_REQUIRED' }
    const { updateCityPool } = await import('@/lib/actions/adminCapital')
    expect(await updateCityPool('cdmx', valid)).toEqual({ ok: false, error: 'MFA_REQUIRED' })
    expect(db.rows('city_pools')[0].backstop_usd).toBe(0)
  })

  it.each([
    [{ ...valid, backstopUsd: -1 }, /Backstop/],
    [{ ...valid, cityDayPct: 1.5 }, /City-day/],
    [{ ...valid, positionPct: 0 }, /Per-position/],
    [{ ...valid, corridorDayPct: 0.5, cityDayPct: 0.4 }, /cannot exceed/],
  ])('rejects invalid settings %#', async (input, msg) => {
    const { updateCityPool } = await import('@/lib/actions/adminCapital')
    const r = await updateCityPool('cdmx', input)
    expect(r.ok).toBe(false)
    expect((r as { error: string }).error).toMatch(msg)
    expect(db.rows('admin_audit_log')).toHaveLength(0)
  })
})
