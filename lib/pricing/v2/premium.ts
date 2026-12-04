/**
 * Pricing v2 premium and offer rule (pricing proposal §3–§4), with the
 * decisions of 2026-11-30: Insu takes 10% of every sale, buyers get back
 * ~62% on mature corridors, products are priced to target, and a period is
 * offered only if it is real protection (2–80% chance of a payout) at fair
 * value (≥45% expected back; loosened from 5–50% / ≥50% on 2026-12-04 so
 * longer passes and quiet-corridor single windows stay on sale).
 *
 *   p_u     = p̂ + z_u·σ                         parameter-risk load
 *   EL_u    = X · E[min(N, m) | p_u, φ]
 *   RL      = α · X · SD[min(N, m) | p_u, φ]     process-risk load
 *   Premium = max(Floor, (EL_u + RL + F) / (1 − v − π)) · c
 *   c       = 1 + 0.5·u²                         u = corridor-day utilization
 */
import { cappedPayouts } from './markov'
import type { Hazard } from './hazard'

export const V2_PARAMS = {
  /** Risk load: share of the payout's standard deviation. */
  alpha: 0.1,
  /** Variable payment cost (Stripe MX + IVA + FX on USD charging). */
  variableCost: 0.06,
  /** Fixed cost per position (Stripe fixed fee + oracle/payout handling). */
  fixedCostUsd: 0.5,
  /** Insu's platform fee, never at risk. */
  insuFee: 0.1,
  floorUsd: 5,
  minChance: 0.02,
  maxChance: 0.8,
  minExpectedReturn: 0.45,
  proMinWindows: 3,
} as const

/** Parameter-risk multiplier: shrinks as clean data accumulates. */
export function zForDays(nDays: number): number {
  return nDays < 30 ? 1 : nDays <= 90 ? 0.5 : 0.25
}

export type OfferBlock = 'tooUnlikely' | 'tooLikely' | 'poorValue' | 'proTooShort'

export interface V2Quote {
  premiumUsd: number
  perWindowUsd: number
  /** Expected payouts ÷ premium at the best estimate p̂ (buyer's expected return). */
  expectedReturn: number
  /** P(at least one payout) at p̂. */
  chanceOfPayout: number
  offered: boolean
  blocks: OfferBlock[]
  breakdown: {
    expectedLossUsd: number
    parameterLoadUsd: number
    riskLoadUsd: number
    costsUsd: number
    insuFeeUsd: number
    surcharge: number
  }
}

export function quoteV2(input: {
  payoutUsd: number
  maxPayouts: number
  windows: number
  hazard: Hazard
  /** Corridor-day utilization 0..1 of the exposure cap (0 = empty). */
  utilization?: number
}): V2Quote {
  const { payoutUsd: X, maxPayouts: m, windows: T, hazard } = input
  const P = V2_PARAMS
  const z = zForDays(hazard.nDays)
  const pU = Math.min(0.99, hazard.p + z * hazard.sigma)

  const best = cappedPayouts(T, hazard.p, hazard.phi, m)
  const loaded = cappedPayouts(T, pU, hazard.phi, m)
  const expectedLoss = X * best.mean
  const elU = X * loaded.mean
  const rl = P.alpha * X * loaded.sd
  const u = Math.min(1, Math.max(0, input.utilization ?? 0))
  const surcharge = 1 + 0.5 * u * u

  const raw = (elU + rl + P.fixedCostUsd) / (1 - P.variableCost - P.insuFee)
  const premiumUsd = Math.round(Math.max(P.floorUsd, raw) * surcharge * 100) / 100

  const blocks: OfferBlock[] = []
  if (best.pAtLeastOne < P.minChance) blocks.push('tooUnlikely')
  if (best.pAtLeastOne > P.maxChance) blocks.push('tooLikely')
  if (expectedLoss / premiumUsd < P.minExpectedReturn) blocks.push('poorValue')
  if (m > 1 && T < P.proMinWindows) blocks.push('proTooShort')

  return {
    premiumUsd,
    perWindowUsd: Math.round((premiumUsd / T) * 100) / 100,
    expectedReturn: expectedLoss / premiumUsd,
    chanceOfPayout: best.pAtLeastOne,
    offered: blocks.length === 0,
    blocks,
    breakdown: {
      expectedLossUsd: expectedLoss,
      parameterLoadUsd: elU - expectedLoss,
      riskLoadUsd: rl,
      costsUsd: P.variableCost * premiumUsd + P.fixedCostUsd,
      insuFeeUsd: P.insuFee * premiumUsd,
      surcharge,
    },
  }
}

/** Corridor menu under v2: business-day windows (decision 2026-11-30). */
export const V2_CORRIDOR_MENU = [1, 5, 10, 20] as const
