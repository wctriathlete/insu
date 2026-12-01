/**
 * Per-contract hazard for pricing v2 (pricing proposal §2.1–2.4): weekday
 * windows only, replayed on the current strike (canonical backtest), with a
 * Beta prior at the model probability and recency weighting so a corridor
 * that has got worse (several PM corridors run 1.5–2× their long-run rate
 * in the last 60 days) is priced on what it does now.
 */
import { summarizeCorridor, type DayOutcome } from '@/lib/backtest/canonical'

export interface Hazard {
  /** Posterior mean trigger probability per weekday window. */
  p: number
  /** Posterior SD of p — the parameter uncertainty. */
  sigma: number
  /** Lag-1 persistence, shrunk toward the product prior. */
  phi: number
  /** Valid weekday windows observed (unweighted). */
  nDays: number
}

export const HAZARD_DEFAULTS = {
  halfLifeDays: 60,
  priorStrength: 20,
  /** φ prior for traffic (pricing proposal §2.4); weather/fuel get their own models. */
  phiPrior: 0.2,
  phiPriorWeight: 30,
} as const

export function estimateHazard(
  days: DayOutcome[],
  priorP: number,
  opts: { asOf: string; halfLifeDays?: number; priorStrength?: number; phiPrior?: number } = { asOf: new Date().toISOString().slice(0, 10) },
): Hazard {
  const H = opts.halfLifeDays ?? HAZARD_DEFAULTS.halfLifeDays
  const m = opts.priorStrength ?? HAZARD_DEFAULTS.priorStrength
  const phi0 = opts.phiPrior ?? HAZARD_DEFAULTS.phiPrior
  const asOfMs = Date.parse(`${opts.asOf}T12:00:00Z`)

  const weekdays = days.filter((d) => d.valid && d.weekday)
  let a = m * priorP
  let b = m * (1 - priorP)
  for (const d of weekdays) {
    const ageDays = Math.max(0, (asOfMs - Date.parse(`${d.day}T12:00:00Z`)) / 86_400_000)
    const w = Math.pow(0.5, ageDays / H)
    if (d.triggered) a += w
    else b += w
  }
  const p = a / (a + b)
  const sigma = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)))

  const n = weekdays.length
  const phiHat = summarizeCorridor(days, priorP, { asOf: opts.asOf }).phi
  const k = HAZARD_DEFAULTS.phiPriorWeight
  const phiRaw = phiHat == null ? phi0 : (n * phiHat + k * phi0) / (n + k)
  // Negative persistence (alternating days) is noise at these sample sizes.
  const phi = Math.min(0.9, Math.max(0, phiRaw))

  return { p, sigma, phi, nDays: n }
}
