/**
 * Nightly hazard refresh for pricing v2. Corridors only: fuel gets a barrier
 * model and rare weather triggers ticket pricing in later steps (pricing
 * proposal §2.5, §4), so those keep v1 until then.
 */
import { corridorDays } from '@/lib/backtest/canonical'
import { estimateHazard, type Hazard } from './hazard'
import type { SettlementReading } from '@/lib/positions/terms'

interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

export const HAZARD_MODEL_VERSION = 'v2-2026-12'

async function readingsFor(db: DbClient, contractId: string): Promise<SettlementReading[]> {
  const out: SettlementReading[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from('oracle_readings')
      .select('id, read_at, value, trigger_met')
      .eq('contract_id', contractId)
      .order('read_at')
      .order('id')
      .range(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...((data ?? []) as SettlementReading[]))
    if (!data || data.length < 1000) return out
  }
}

/** Hazard per live corridor contract, computed from all its readings. Read-only. */
export async function computeHazards(db: DbClient, now: Date = new Date()): Promise<Map<string, Hazard>> {
  const { data: contracts, error } = await db
    .from('contracts')
    .select('id, trigger_condition, corridor_id')
    .eq('trigger_type', 'urban')
    .eq('status', 'active')
    .eq('launch_stage', 'live')
  if (error) throw new Error(`Failed to load contracts: ${error.message}`)
  const list = ((contracts ?? []) as Array<{ id: string; trigger_condition: Record<string, unknown>; corridor_id: string | null }>)
    .filter((c) => c.corridor_id)
  if (list.length === 0) return new Map()

  const [{ data: corridors }, { data: tiers }] = await Promise.all([
    db.from('corridors').select('id, window_start, window_end, baseline_duration_s').in('id', list.map((c) => c.corridor_id)),
    db.from('coverage_tiers').select('contract_id, name, base_probability').in('contract_id', list.map((c) => c.id)),
  ])
  const corridorById = new Map(((corridors ?? []) as Array<{ id: string; window_start: string; window_end: string; baseline_duration_s: number | null }>).map((c) => [c.id, c]))
  const priorByContract = new Map<string, number>()
  for (const t of (tiers ?? []) as Array<{ contract_id: string; name: string; base_probability: number }>) {
    if (t.name === 'basic' || !priorByContract.has(t.contract_id)) priorByContract.set(t.contract_id, Number(t.base_probability))
  }

  const asOf = now.toISOString().slice(0, 10)
  const out = new Map<string, Hazard>()
  for (const c of list) {
    const corridor = corridorById.get(c.corridor_id!)
    if (!corridor) continue
    const days = corridorDays(await readingsFor(db, c.id), { ...corridor, trigger_condition: c.trigger_condition })
    out.set(c.id, estimateHazard(days, priorByContract.get(c.id) ?? 0.1, { asOf }))
  }
  return out
}

/** Compute and store hazards; returns how many contracts were refreshed. */
export async function refreshHazards(db: DbClient, now: Date = new Date()): Promise<number> {
  const hazards = await computeHazards(db, now)
  let n = 0
  for (const [contractId, h] of hazards) {
    const { error } = await db.from('contract_hazard').upsert(
      {
        contract_id: contractId,
        model_version: HAZARD_MODEL_VERSION,
        p_hat: h.p,
        sigma: h.sigma,
        phi: h.phi,
        n_days: h.nDays,
        computed_at: now.toISOString(),
      },
      { onConflict: 'contract_id' },
    )
    if (error) console.error('Failed to store hazard for', contractId, error.message)
    else n++
  }
  return n
}
