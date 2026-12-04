/**
 * Pricing v2 at the point of sale (part B). One switch (app_settings
 * `pricing_v2_corridors`) moves live corridor contracts from v1 to the v2
 * hazard price, sold in business windows {1,5,10,20} under terms v2. Fuel,
 * flood and air stay on v1. Checkout, the market page and the nightly
 * stickers all quote through here, so they cannot disagree.
 */
import { coverageFor } from '@/lib/utils/coverageWindow'
import { corridorUtilization, type PoolState } from '@/lib/risk/exposure'
import { quoteV2, V2_CORRIDOR_MENU, type V2Quote } from './premium'
import type { Hazard } from './hazard'

interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

export const PRICING_V2_SETTING = 'pricing_v2_corridors'

/** A hazard older than this is not priced on: the nightly refresh has stopped. */
export const HAZARD_MAX_AGE_MS = 72 * 60 * 60 * 1000

/** Is v2 switched on for corridors? Any read failure means v1 (fail-safe). */
export async function pricingV2Enabled(db: DbClient): Promise<boolean> {
  try {
    const { data, error } = await db.from('app_settings').select('value').eq('key', PRICING_V2_SETTING).maybeSingle()
    if (error) return false
    return data?.value === true
  } catch {
    return false
  }
}

/** Does v2 price this contract once switched on? Recurring corridor (urban) contracts only. */
export function isV2Contract(contract: { trigger_type: string; is_recurring: boolean; corridor_id?: string | null; corridor?: unknown }): boolean {
  return contract.trigger_type === 'urban' && contract.is_recurring && !!(contract.corridor_id ?? contract.corridor)
}

/** The contract's current hazard, or null when missing or stale. */
export async function loadHazard(db: DbClient, contractId: string, now: Date = new Date()): Promise<Hazard | null> {
  const { data, error } = await db
    .from('contract_hazard')
    .select('p_hat, sigma, phi, n_days, computed_at')
    .eq('contract_id', contractId)
    .maybeSingle()
  if (error || !data) return null
  if (now.getTime() - new Date(data.computed_at).getTime() > HAZARD_MAX_AGE_MS) return null
  return { p: Number(data.p_hat), sigma: Number(data.sigma), phi: Number(data.phi), nDays: Number(data.n_days) }
}

export interface V2Option extends V2Quote {
  windows: number
  /** Market-local weekdays this option would cover if paid now. */
  days: string[]
}

/**
 * Every menu option for one tier, priced with the utilization surcharge of the
 * corridor-days it would cover (no pool → 0, e.g. nightly stickers).
 */
export function v2Options(input: {
  tier: { payout_usd: number; max_payouts: number }
  hazard: Hazard
  contractId: string
  window: { start: string; end: string }
  pool?: PoolState | null
  now?: Date
}): V2Option[] {
  const now = input.now ?? new Date()
  return V2_CORRIDOR_MENU.map((windows) => {
    const { days } = coverageFor(now, windows, input.window, { businessDays: true })
    const utilization = input.pool ? corridorUtilization(input.pool, input.contractId, days) : 0
    const quote = quoteV2({
      payoutUsd: Number(input.tier.payout_usd),
      maxPayouts: input.tier.max_payouts,
      windows,
      hazard: input.hazard,
      utilization,
    })
    return { windows, days, ...quote }
  })
}

/**
 * The sticker ("Desde $X por día hábil"): the lowest per-window price among
 * the options on sale, or the 1-window price when none is.
 */
export function v2Sticker(options: V2Option[]): { perWindowUsd: number; windows: number } {
  const offered = options.filter((o) => o.offered)
  const pool = offered.length > 0 ? offered : options.slice(0, 1)
  const best = pool.reduce((a, b) => (b.perWindowUsd < a.perWindowUsd ? b : a))
  return { perWindowUsd: best.perWindowUsd, windows: best.windows }
}
