/**
 * Distribution of capped payouts over T covered windows when bad days cluster
 * (pricing proposal §2.4). Each window triggers (1) or not (0) as a 2-state
 * Markov chain with stationary trigger probability p and lag-1 persistence φ:
 *
 *   P(trigger | triggered yesterday)     q11 = p + φ(1 − p)
 *   P(trigger | not triggered yesterday) q01 = p(1 − φ)
 *
 * φ = 0 is independent days (today's Binomial). Clustering lowers the chance
 * of at least one payout and raises the value of the 2nd and 3rd — so Pro
 * gets dearer relative to Basic.
 */
export interface CappedPayouts {
  /** E[min(N, m)] — expected number of payouts. */
  mean: number
  /** SD[min(N, m)]. */
  sd: number
  /** P(N ≥ 1). */
  pAtLeastOne: number
}

export function cappedPayouts(windows: number, p: number, phi: number, maxPayouts: number): CappedPayouts {
  const m = Math.max(1, maxPayouts)
  const q11 = p + phi * (1 - p)
  const q01 = p * (1 - phi)
  // dist[k][s]: probability of k payouts so far (capped at m) with today's state s.
  let dist = Array.from({ length: m + 1 }, () => [0, 0])
  dist[0][0] = 1 - p
  dist[Math.min(1, m)][1] = p
  for (let t = 1; t < windows; t++) {
    const next = Array.from({ length: m + 1 }, () => [0, 0])
    for (let k = 0; k <= m; k++) {
      for (const s of [0, 1]) {
        const w = dist[k][s]
        if (w === 0) continue
        const pTrig = s === 1 ? q11 : q01
        next[k][0] += w * (1 - pTrig)
        next[Math.min(k + 1, m)][1] += w * pTrig
      }
    }
    dist = next
  }
  let mean = 0
  let second = 0
  for (let k = 0; k <= m; k++) {
    const pk = dist[k][0] + dist[k][1]
    mean += k * pk
    second += k * k * pk
  }
  return {
    mean,
    sd: Math.sqrt(Math.max(0, second - mean * mean)),
    pAtLeastOne: 1 - (dist[0][0] + dist[0][1]),
  }
}
