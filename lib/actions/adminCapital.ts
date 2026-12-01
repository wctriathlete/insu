'use server'

import { revalidatePath } from 'next/cache'
import { createServiceClient } from '@/lib/supabase/server'
import { checkAdmin } from '@/lib/auth/admin'
import { loadCityPool, reservedUsd } from '@/lib/risk/exposure'
import type { CitySlug } from '@/lib/types'

const CITIES: CitySlug[] = ['cdmx', 'guatemala_city']

export interface CityPoolSummary {
  city: CitySlug
  backstopUsd: number
  depositsUsd: number
  payoutsUsd: number
  collateralUsd: number
  reservedUsd: number
  openPositions: number
  corridorDayPct: number
  cityDayPct: number
  positionPct: number
  ledgerStartedAt: string
}

export async function getCityPools(): Promise<CityPoolSummary[]> {
  const admin = await checkAdmin()
  if (!admin.ok) throw new Error(admin.reason)
  const db = createServiceClient()
  return Promise.all(
    CITIES.map(async (city) => {
      const p = await loadCityPool(db, city)
      return {
        city,
        backstopUsd: p.backstopUsd,
        depositsUsd: p.depositsUsd,
        payoutsUsd: p.payoutsUsd,
        collateralUsd: p.collateralUsd,
        reservedUsd: reservedUsd(p.positions),
        openPositions: p.positions.length,
        corridorDayPct: p.settings.corridor_day_pct,
        cityDayPct: p.settings.city_day_pct,
        positionPct: p.settings.position_pct,
        ledgerStartedAt: p.settings.ledger_started_at,
      }
    }),
  )
}

export interface CityPoolUpdate {
  backstopUsd: number
  corridorDayPct: number
  cityDayPct: number
  positionPct: number
}

/** Validates an admin's pool edit; returns an error message or null. */
export async function validateCityPoolUpdate(u: CityPoolUpdate): Promise<string | null> {
  if (!Number.isFinite(u.backstopUsd) || u.backstopUsd < 0 || u.backstopUsd > 10_000_000) return 'Backstop must be between $0 and $10,000,000'
  for (const [name, v] of [['Corridor-day', u.corridorDayPct], ['City-day', u.cityDayPct], ['Per-position', u.positionPct]] as const) {
    if (!Number.isFinite(v) || v <= 0 || v > 1) return `${name} limit must be between 0% and 100%`
  }
  if (u.corridorDayPct > u.cityDayPct) return 'Corridor-day limit cannot exceed the city-day limit'
  return null
}

export async function updateCityPool(city: CitySlug, u: CityPoolUpdate): Promise<{ ok: true } | { ok: false; error: string }> {
  const admin = await checkAdmin()
  if (!admin.ok) return { ok: false, error: admin.reason }
  if (!CITIES.includes(city)) return { ok: false, error: 'Unknown city' }
  const invalid = await validateCityPoolUpdate(u)
  if (invalid) return { ok: false, error: invalid }

  const db = createServiceClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pools = db.from('city_pools' as any) as any
  const { data: before } = await pools.select('*').eq('city', city).maybeSingle()
  const after = {
    backstop_usd: u.backstopUsd,
    corridor_day_pct: u.corridorDayPct,
    city_day_pct: u.cityDayPct,
    position_pct: u.positionPct,
    updated_at: new Date().toISOString(),
  }
  const { error } = await pools.upsert({ city, ...after }, { onConflict: 'city' })
  if (error) return { ok: false, error: error.message }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (db.from('admin_audit_log') as any).insert({
    admin_id: admin.userId,
    action: 'city_pool_updated',
    metadata: { city, before: before ?? null, after },
  })
  revalidatePath('/admin/capital')
  return { ok: true }
}
