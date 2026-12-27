/**
 * Exposure ledger and concentration limits (advisory board B4).
 *
 * One pool per city. Collateral = the admin-set Insu backstop + active,
 * non-test provider deposits on the city's contracts − payouts made since the
 * ledger started. Seeded tier capacity (current_capacity_usd) does not count.
 *
 * A sale must fit:
 *  - full collateral: every in-force max payout (payout × payouts left) is
 *    covered by collateral;
 *  - per position: its max payout ≤ position_pct of collateral;
 *  - per corridor-day: on each day it covers, the most that contract can pay
 *    that day (one payout per position per day) ≤ corridor_day_pct;
 *  - per city-day: the same across every contract in the city ≤ city_day_pct
 *    — one storm or protest evening triggers the whole city at once.
 */
import { citySlugOf } from '@/lib/contracts/display'
import { coverageDays, coverageFor } from '@/lib/utils/coverageWindow'
import { PRO_MIN_TENOR_DAYS } from '@/lib/pricing/derivative'
import { CHECKOUT_TTL_MS } from '@/lib/positions/checkoutExpiry'
import { coversBusinessDaysOnly } from '@/lib/positions/terms'
import type { CitySlug } from '@/lib/types'

interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

export interface PoolSettings {
  city: CitySlug
  backstop_usd: number
  corridor_day_pct: number
  city_day_pct: number
  position_pct: number
  ledger_started_at: string
}

/** Defaults match the pilot limits chosen 2026-12-01; the DB row overrides them. */
export const DEFAULT_POOL_SETTINGS: Omit<PoolSettings, 'city' | 'ledger_started_at'> = {
  backstop_usd: 0,
  corridor_day_pct: 0.2,
  city_day_pct: 0.4,
  position_pct: 0.05,
}

export interface ExposurePosition {
  contract_id: string
  payout_usd: number
  payouts_remaining: number
  /** Market-local days the position covers. */
  days: string[]
}

export interface PoolState {
  settings: PoolSettings
  backstopUsd: number
  depositsUsd: number
  payoutsUsd: number
  collateralUsd: number
  positions: ExposurePosition[]
}

export type ExposureDenial =
  | { reason: 'noCapital' }
  | { reason: 'fullCollateral'; neededUsd: number; freeUsd: number }
  | { reason: 'positionLimit'; limitUsd: number }
  | { reason: 'corridorDayLimit'; day: string; limitUsd: number }
  | { reason: 'cityDayLimit'; day: string; limitUsd: number }

/** Sum of in-force max payouts — what full collateral must cover. */
export function reservedUsd(positions: ExposurePosition[]): number {
  return positions.reduce((s, p) => s + p.payout_usd * Math.max(0, p.payouts_remaining), 0)
}

/** Most the given positions can pay on `day` (one payout per position per day). */
function dayExposure(positions: ExposurePosition[], day: string, contractId?: string): number {
  let sum = 0
  for (const p of positions) {
    if (p.payouts_remaining <= 0) continue
    if (contractId && p.contract_id !== contractId) continue
    if (p.days.includes(day)) sum += p.payout_usd
  }
  return sum
}

/** Can this new position be sold against the pool? null = yes. */
export function checkNewPosition(
  pool: PoolState,
  candidate: { contract_id: string; payout_usd: number; max_payouts: number; days: string[] },
): ExposureDenial | null {
  const C = pool.collateralUsd
  if (C <= 0) return { reason: 'noCapital' }
  const { corridor_day_pct, city_day_pct, position_pct } = pool.settings

  const maxLoss = candidate.payout_usd * candidate.max_payouts
  const free = C - reservedUsd(pool.positions)
  if (maxLoss > free) return { reason: 'fullCollateral', neededUsd: maxLoss, freeUsd: Math.max(0, free) }
  if (maxLoss > position_pct * C) return { reason: 'positionLimit', limitUsd: position_pct * C }

  for (const day of candidate.days) {
    const corridorDay = dayExposure(pool.positions, day, candidate.contract_id) + candidate.payout_usd
    if (corridorDay > corridor_day_pct * C) return { reason: 'corridorDayLimit', day, limitUsd: corridor_day_pct * C }
    const cityDay = dayExposure(pool.positions, day) + candidate.payout_usd
    if (cityDay > city_day_pct * C) return { reason: 'cityDayLimit', day, limitUsd: city_day_pct * C }
  }
  return null
}

interface CityContract {
  id: string
  city_slug?: string | null
  location?: { city?: string; country?: string } | null
  corridor_id?: string | null
}

/**
 * Load a city's pool: settings, collateral and every position that reserves
 * capacity (active, plus checkouts still inside their payment window so two
 * concurrent checkouts can't both take the last room).
 */
export async function loadCityPool(db: DbClient, city: CitySlug, now: Date = new Date()): Promise<PoolState> {
  const { data: row } = await db.from('city_pools').select('*').eq('city', city).maybeSingle()
  const settings: PoolSettings = {
    city,
    ...DEFAULT_POOL_SETTINGS,
    ledger_started_at: now.toISOString(),
    ...(row ?? {}),
  }
  for (const k of ['backstop_usd', 'corridor_day_pct', 'city_day_pct', 'position_pct'] as const) {
    settings[k] = Number(settings[k])
  }

  const { data: contracts, error } = await db.from('contracts').select('id, city_slug, location, corridor_id')
  if (error) throw new Error(`Failed to load contracts: ${error.message}`)
  const cityContracts = ((contracts ?? []) as CityContract[]).filter(
    (c) => citySlugOf({ city_slug: (c.city_slug ?? null) as CitySlug | null, location: c.location as never }) === city,
  )
  const ids = cityContracts.map((c) => c.id)
  if (ids.length === 0) {
    return { settings, backstopUsd: settings.backstop_usd, depositsUsd: 0, payoutsUsd: 0, collateralUsd: settings.backstop_usd, positions: [] }
  }

  const corridorIds = cityContracts.map((c) => c.corridor_id).filter((x): x is string => !!x)
  const [deposits, payouts, active, pending, corridors] = await Promise.all([
    db.from('provider_positions').select('capital_deposited_usd').in('contract_id', ids).eq('status', 'active').eq('is_test', false),
    db.from('payouts').select('amount_usd').in('contract_id', ids).neq('status', 'failed').gte('created_at', settings.ledger_started_at),
    db.from('hedger_positions')
      .select('contract_id, payout_amount_usd, payouts_remaining, purchased_at, expires_at, coverage_start, coverage_end, terms_version')
      .in('contract_id', ids)
      .eq('status', 'active'),
    db.from('hedger_positions')
      .select('contract_id, payout_amount_usd, payouts_remaining, purchased_at, expires_at, coverage_start, coverage_end, terms_version')
      .in('contract_id', ids)
      .eq('status', 'pending_payment')
      .gte('purchased_at', new Date(now.getTime() - CHECKOUT_TTL_MS).toISOString()),
    corridorIds.length
      ? db.from('corridors').select('id, window_start, window_end').in('id', corridorIds)
      : Promise.resolve({ data: [], error: null }),
  ])
  for (const r of [deposits, payouts, active, pending, corridors]) {
    if (r.error) throw new Error(`Failed to load pool for ${city}: ${r.error.message}`)
  }

  const windows = new Map<string, { start: string; end: string }>()
  for (const c of (corridors.data ?? []) as Array<{ id: string; window_start: string; window_end: string }>) {
    windows.set(c.id, { start: c.window_start, end: c.window_end })
  }
  const windowOf = new Map(cityContracts.map((c) => [c.id, c.corridor_id ? windows.get(c.corridor_id) ?? null : null]))

  type Row = {
    contract_id: string
    payout_amount_usd: number
    payouts_remaining: number | null
    purchased_at: string
    expires_at: string
    coverage_start: string | null
    coverage_end: string | null
    terms_version: number | null
  }
  const positions = ([...(active.data ?? []), ...(pending.data ?? [])] as Row[]).map((p) => ({
    contract_id: p.contract_id,
    payout_usd: Number(p.payout_amount_usd),
    payouts_remaining: p.payouts_remaining ?? 1,
    days: coverageDays(p.coverage_start ?? p.purchased_at, p.coverage_end ?? p.expires_at, windowOf.get(p.contract_id) ?? null, {
      businessDays: coversBusinessDaysOnly(p.terms_version),
    }),
  }))

  const depositsUsd = ((deposits.data ?? []) as Array<{ capital_deposited_usd: number }>).reduce((s, d) => s + Number(d.capital_deposited_usd), 0)
  const payoutsUsd = ((payouts.data ?? []) as Array<{ amount_usd: number }>).reduce((s, p) => s + Number(p.amount_usd), 0)
  return {
    settings,
    backstopUsd: settings.backstop_usd,
    depositsUsd,
    payoutsUsd,
    collateralUsd: settings.backstop_usd + depositsUsd - payoutsUsd,
    positions,
  }
}

/**
 * Which tiers of a contract could be sold right now, for the shortest period
 * a buyer can choose (1 window/day for Basic, PRO_MIN_TENOR_DAYS for Pro, or
 * the given v2 minimums in business windows). Drives the "Sin cupo" state on
 * the market page; checkout re-checks the exact period.
 */
export function roomByTier(
  pool: PoolState,
  contract: { id: string; window: { start: string; end: string } | null },
  tiers: Array<{ id: string; payout_usd: number; max_payouts: number }>,
  now: Date = new Date(),
  v2?: { basicWindows: number; proWindows: number },
): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const t of tiers) {
    const period = v2
      ? (t.max_payouts > 1 ? v2.proWindows : v2.basicWindows)
      : (t.max_payouts > 1 ? PRO_MIN_TENOR_DAYS : 1)
    const days = coverageFor(now, period, contract.window, { businessDays: !!v2 }).days
    out[t.id] = checkNewPosition(pool, {
      contract_id: contract.id,
      payout_usd: Number(t.payout_usd),
      max_payouts: t.max_payouts,
      days,
    }) === null
  }
  return out
}

/** Highest share of the corridor-day cap already sold on any of `days` (0..1+). */
export function corridorUtilization(pool: PoolState, contractId: string, days: string[]): number {
  const cap = pool.settings.corridor_day_pct * pool.collateralUsd
  if (cap <= 0) return 1
  let max = 0
  for (const day of days) max = Math.max(max, dayExposure(pool.positions, day, contractId) / cap)
  return max
}
