'use server'

import { createServiceClient } from '@/lib/supabase/server'
import { checkAdmin } from '@/lib/auth/admin'
import { citySlugOf } from '@/lib/contracts/display'
import { loadCityPool, corridorUtilization, type PoolState } from '@/lib/risk/exposure'
import { coverageFor } from '@/lib/utils/coverageWindow'
import { compareTier, type TierComparison, type TierInput } from '@/lib/pricing/v2/compare'
import type { Hazard } from '@/lib/pricing/v2/hazard'
import type { CitySlug } from '@/lib/types'

export interface ContractPricingReview {
  slug: string
  window: string
  city: CitySlug | null
  modelP: number
  hazard: (Hazard & { computedAt: string; modelVersion: string }) | null
  utilization: number
  tiers: TierComparison[]
}

/** v1 vs v2 for every live corridor (admin + MFA). Read-only. */
export async function getPricingReview(): Promise<ContractPricingReview[]> {
  const admin = await checkAdmin()
  if (!admin.ok) throw new Error(admin.reason)
  const db = createServiceClient()

  const { data: contracts, error } = await db
    .from('contracts')
    .select('id, slug, city_slug, location, corridor:corridors(window_start, window_end), coverage_tiers(id, name, payout_usd, max_payouts, base_probability, current_capacity_usd, max_capacity_usd)')
    .eq('trigger_type', 'urban')
    .eq('status', 'active')
    .eq('launch_stage', 'live')
    .order('slug')
  if (error) throw new Error(error.message)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: hazards } = await (db.from('contract_hazard' as any) as any).select('*')
  const hazardBy = new Map(
    ((hazards ?? []) as Array<{ contract_id: string; p_hat: number; sigma: number; phi: number; n_days: number; computed_at: string; model_version: string }>).map((h) => [
      h.contract_id,
      { p: Number(h.p_hat), sigma: Number(h.sigma), phi: Number(h.phi), nDays: h.n_days, computedAt: h.computed_at, modelVersion: h.model_version },
    ]),
  )

  const pools = new Map<CitySlug, PoolState>()
  const out: ContractPricingReview[] = []
  for (const c of (contracts ?? []) as unknown as Array<{
    id: string
    slug: string
    city_slug: CitySlug | null
    location: { city?: string; country?: string } | null
    corridor: { window_start: string; window_end: string } | null
    coverage_tiers: TierInput[]
  }>) {
    if (!c.corridor) continue
    const city = citySlugOf(c as never)
    if (city && !pools.has(city)) pools.set(city, await loadCityPool(db, city))
    const window = { start: c.corridor.window_start, end: c.corridor.window_end }
    const pool = city ? pools.get(city)! : null
    const utilization = pool ? corridorUtilization(pool, c.id, coverageFor(new Date(), 20, window).days) : 0
    const hazard = hazardBy.get(c.id) ?? null
    const tiers = [...c.coverage_tiers].sort((a, b) => a.max_payouts - b.max_payouts)
    out.push({
      slug: c.slug,
      window: `${window.start.slice(0, 5)}–${window.end.slice(0, 5)}`,
      city,
      modelP: Number(tiers[0]?.base_probability ?? 0),
      hazard,
      utilization,
      tiers: hazard ? tiers.map((t) => compareTier(t, hazard, utilization)) : [],
    })
  }
  return out
}
