/**
 * v1 vs v2 quotes for one corridor contract, for the side-by-side review
 * before v2 is switched on. v1 is today's formula at its own menu (calendar
 * days, base probability without the proximity bump); v2 is the proposed
 * formula at the business-day menu.
 */
import { priceTenor, capacityFactor, tenorAvailable } from '@/lib/pricing/derivative'
import { quoteV2, V2_CORRIDOR_MENU, type V2Quote } from './premium'
import type { Hazard } from './hazard'

export const V1_MENU = [1, 3, 7, 30] as const

export interface TierInput {
  id: string
  name: string
  payout_usd: number
  max_payouts: number
  base_probability: number
  current_capacity_usd: number
  max_capacity_usd: number
}

export interface TierComparison {
  tierId: string
  tierName: string
  maxPayouts: number
  v1: Array<{ days: number; premiumUsd: number; offered: boolean }>
  v2: Array<{ windows: number } & V2Quote>
}

export function compareTier(tier: TierInput, hazard: Hazard, utilization = 0): TierComparison {
  const p1 = Number(tier.base_probability)
  const cf = capacityFactor(Number(tier.current_capacity_usd), Number(tier.max_capacity_usd))
  return {
    tierId: tier.id,
    tierName: tier.name,
    maxPayouts: tier.max_payouts,
    v1: V1_MENU.map((days) => ({
      days,
      premiumUsd: priceTenor(Number(tier.payout_usd), days, p1, tier.max_payouts, { capacityFactor: cf }).premiumUsd,
      offered: tenorAvailable(days, p1) && (tier.max_payouts === 1 || days >= 3),
    })),
    v2: V2_CORRIDOR_MENU.map((windows) => ({
      windows,
      ...quoteV2({ payoutUsd: Number(tier.payout_usd), maxPayouts: tier.max_payouts, windows, hazard, utilization }),
    })),
  }
}
