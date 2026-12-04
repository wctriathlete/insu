import { createClient } from '@supabase/supabase-js'
import { priceTier } from './engine'
import { dailyHazard, priceTenor, capacityFactor, recurringOracleMultiplier } from '@/lib/pricing/derivative'
import { computeOracleMultiplier } from '@/lib/oracle/multiplier'
import { periodMenuForContract } from '@/lib/pricing/tenors'
import { convertFromUsd } from '@/lib/currency/resolve'
import { loadFxRates, type FxRates } from '@/lib/currency/rates'
import type { TriggerCondition } from '@/lib/oracle/trigger'
import { pricingV2Enabled, isV2Contract, loadHazard, v2Options, v2Sticker } from '@/lib/pricing/v2/sale'
import type { Hazard } from '@/lib/pricing/v2/hazard'
import type { CoverageTier, Contract } from '@/lib/types'

/** Pricing v2 sticker context for a corridor contract (switch on, fresh hazard). */
interface V2Context {
  hazard: Hazard
  window: { start: string; end: string }
}

interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

function getClient(): DbClient {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? '',
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
  )
}

async function fetchLatestReading(
  db: DbClient,
  contractId: string,
): Promise<{ value: Record<string, unknown> } | null> {
  const { data } = await db
    .from('oracle_readings')
    .select('value')
    .eq('contract_id', contractId)
    .order('read_at', { ascending: false })
    .limit(1)
  return data?.[0] ?? null
}

async function resolveReadingAndMultiplier(
  db: DbClient,
  contract: { id: string; trigger_condition: unknown },
): Promise<{ reading: { value: Record<string, unknown> } | null; multiplier: number }> {
  const reading = await fetchLatestReading(db, contract.id)
  const condition = contract.trigger_condition as unknown as TriggerCondition
  const multiplier = reading ? computeOracleMultiplier(reading, condition) : 1.0
  return { reading, multiplier }
}

async function applyReprice(
  db: DbClient,
  tier: CoverageTier,
  contract: Contract,
  oracleMultiplier: number,
  reading: { value: Record<string, unknown> } | null,
  fx: FxRates,
  v2: V2Context | null = null,
): Promise<void> {
  const oldPremium = tier.premium_usd
  let premiumUsd: number
  let inputs: Record<string, unknown>

  if (v2) {
    // Sticker = cheapest per-window price on sale ("Desde $X por día hábil").
    // Utilization is left out: the surcharge applies at checkout.
    const options = v2Options({ tier, hazard: v2.hazard, contractId: contract.id, window: v2.window })
    const sticker = v2Sticker(options)
    premiumUsd = sticker.perWindowUsd
    inputs = {
      model: 'v2',
      stickerWindows: sticker.windows,
      hazard: v2.hazard,
      menu: options.map((o) => ({ windows: o.windows, premiumUsd: o.premiumUsd, offered: o.offered })),
    }
  } else if (contract.is_recurring) {
    const condition = contract.trigger_condition as never
    const p = dailyHazard(tier.base_probability, reading, condition)
    const cap = capacityFactor(tier.current_capacity_usd, tier.max_capacity_usd)
    const stickerTenor = periodMenuForContract(contract)[0].days
    const r = priceTenor(tier.payout_usd, stickerTenor, p, tier.max_payouts, { capacityFactor: cap })
    premiumUsd = r.premiumUsd
    // Record the multiplier actually used: recurring pricing floors it at 1.0.
    inputs = { ...r.inputs, oracleMultiplier: recurringOracleMultiplier(reading, condition) }
  } else {
    const res = priceTier(tier, contract, oracleMultiplier)
    premiumUsd = res.premiumUsd
    inputs = res.inputs as unknown as Record<string, unknown>
  }

  await db.from('coverage_tiers')
    .update({
      premium_usd: premiumUsd,
      // Keep the stored MXN figure in step: purchases copy it into premium_paid_mxn.
      premium_mxn: convertFromUsd(premiumUsd, 'MXN', fx),
      last_priced_at: new Date().toISOString(),
      pricing_inputs: inputs,
    })
    .eq('id', tier.id)

  await db.from('pricing_history')
    .insert({
      contract_id: tier.contract_id,
      tier_id: tier.id,
      bs_inputs: inputs,
      bs_output: { premiumUsd },
      premium_usd_before: oldPremium,
      premium_usd_after: premiumUsd,
    })
}

export async function repriceAll(db: DbClient = getClient()): Promise<number> {
  const { data: contracts } = await db
    .from('contracts')
    .select('*, coverage_tiers(*), corridor:corridors(window_start, window_end)')
    .eq('status', 'active')

  if (!contracts) return 0

  const fx = await loadFxRates(db)
  const v2On = await pricingV2Enabled(db)
  let count = 0
  for (const contract of contracts) {
    const { reading, multiplier } = await resolveReadingAndMultiplier(db, contract)
    const v2 = v2On ? await v2Context(db, contract) : null

    for (const tier of (contract.coverage_tiers ?? []) as CoverageTier[]) {
      await applyReprice(db, tier, contract as unknown as Contract, multiplier, reading, fx, v2)
      count++
    }
  }
  return count
}

export async function repriceTier(tierId: string, db: DbClient = getClient()): Promise<void> {
  const { data: tier } = await db
    .from('coverage_tiers')
    .select('*')
    .eq('id', tierId)
    .single()

  if (!tier) return

  const { data: contract } = await db
    .from('contracts')
    .select('*, corridor:corridors(window_start, window_end)')
    .eq('id', tier.contract_id)
    .single()

  if (!contract || contract.status !== 'active') return

  const { reading, multiplier } = await resolveReadingAndMultiplier(db, contract)
  const v2 = (await pricingV2Enabled(db)) ? await v2Context(db, contract) : null

  await applyReprice(db, tier as unknown as CoverageTier, contract as unknown as Contract, multiplier, reading, await loadFxRates(db), v2)
}

/** v2 sticker inputs for a corridor contract; null keeps v1 (not a corridor, or no fresh hazard). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function v2Context(db: DbClient, contract: any): Promise<V2Context | null> {
  const corridor = contract.corridor as { window_start: string; window_end: string } | null
  if (!corridor || !isV2Contract(contract)) return null
  const hazard = await loadHazard(db, contract.id)
  return hazard ? { hazard, window: { start: corridor.window_start, end: corridor.window_end } } : null
}
