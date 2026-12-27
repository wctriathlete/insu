import { createClient } from '@supabase/supabase-js'
import type { Contract, HedgerPosition, ProviderPosition } from '@/lib/types'
import { createNotification } from '@/lib/notifications/create'
import { marketDay, marketDayStartUtc } from '@/lib/utils/marketDay'
import { isBusinessDay } from '@/lib/utils/coverageWindow'
import { triggeredUnderTerms, coversBusinessDaysOnly, type SettlementReading } from '@/lib/positions/terms'

interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

interface StripeClient {
  customers: {
    create: (params: { metadata: Record<string, string> }) => Promise<{ id: string }>
    createBalanceTransaction: (
      customerId: string,
      params: { amount: number; currency: string },
    ) => Promise<{ id: string }>
  }
}

function getClient(): DbClient {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? '',
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
  )
}

/** PostgREST returns at most this many rows per response. */
const PAGE_SIZE = 1000

/**
 * Read every row a query matches, one page at a time. A bare select is capped
 * at PAGE_SIZE rows, and with no ORDER the cap drops arbitrary rows — the
 * unbounded trigger query lost trigger days silently once history passed
 * 1000 triggered readings. `build` must apply a total order (end on `id`).
 */
async function fetchAll<T>(build: () => any): Promise<T[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as T[]
    out.push(...rows)
    if (rows.length < PAGE_SIZE) return out
  }
}

/** Coverage runs from confirmed payment; older rows predate the column. */
const coverageStart = (p: HedgerPosition) => p.coverage_start ?? p.purchased_at
const coverageEnd = (p: HedgerPosition) => p.coverage_end ?? p.expires_at

interface TriggerReading {
  id: string
  read_at: string
}

/** What one settlement run looked at and did — persisted to settlement_runs. */
export interface SettlementStats {
  paid: number
  readingsScanned: number
  triggerReadingIds: string[]
}

export function newSettlementStats(): SettlementStats {
  return { paid: 0, readingsScanned: 0, triggerReadingIds: [] }
}

export async function processPayouts(
  db: DbClient = getClient(),
  stripe: StripeClient,
  stats: SettlementStats = newSettlementStats(),
): Promise<number> {
  // Start from what can be paid — active positions — and read only the
  // readings that could pay them, instead of every trigger ever recorded.
  const positions = await fetchAll<HedgerPosition>(() => db
    .from('hedger_positions')
    .select('*')
    .eq('status', 'active')
    .order('id'))
  if (positions.length === 0) return 0

  const positionsByContract = new Map<string, HedgerPosition[]>()
  for (const pos of positions) {
    const list = positionsByContract.get(pos.contract_id) ?? []
    list.push(pos)
    positionsByContract.set(pos.contract_id, list)
  }

  const { data: contracts, error: contractsError } = await db
    .from('contracts')
    .select('*')
    .in('id', [...positionsByContract.keys()])
    .eq('status', 'active')
    .is('settled_outcome', null)
  if (contractsError) throw new Error(`Failed to load contracts: ${contractsError.message}`)
  if (!contracts || contracts.length === 0) return 0

  let total = 0
  for (const contract of contracts as Contract[]) {
    const contractPositions = positionsByContract.get(contract.id) ?? []
    if (contract.is_recurring) {
      // From the start of the earliest position's market day: a same-day
      // trigger that fired just before a purchase must still be seen, or a
      // later reading that day would look like the day's first trigger.
      const earliest = contractPositions
        .map(coverageStart)
        .reduce((a, b) => (new Date(a) < new Date(b) ? a : b))
      const since = marketDayStartUtc(marketDay(earliest))
      // Positions with frozen terms re-evaluate every reading in range;
      // pre-2026-11-30 positions only need the poller's trigger_met rows.
      const frozen = contractPositions.some((p) => p.terms_version)
      const readings = await fetchAll<SettlementReading>(() => {
        let q = db
          .from('oracle_readings')
          .select('id, read_at, trigger_met, value')
          .eq('contract_id', contract.id)
          .gte('read_at', since)
        if (!frozen) q = q.eq('trigger_met', true)
        return q.order('read_at').order('id')
      })
      stats.readingsScanned += readings.length
      total += await settleRecurring(db, stripe, contract, contractPositions, readings, stats)
    } else {
      // One-time contracts settle on their FIRST trigger ever; positions
      // bought after it never covered the event.
      const { data: first, error } = await db
        .from('oracle_readings')
        .select('id, read_at')
        .eq('contract_id', contract.id)
        .eq('trigger_met', true)
        .order('read_at')
        .order('id')
        .limit(1)
      if (error) throw new Error(`Failed to load trigger for ${contract.id}: ${error.message}`)
      const trigger = (first ?? [])[0] as TriggerReading | undefined
      if (!trigger) continue
      stats.readingsScanned += 1
      const paid = await settleContract(db, stripe, contract, contractPositions, trigger.read_at)
      if (paid > 0) stats.triggerReadingIds.push(trigger.id)
      total += paid
    }
  }
  stats.paid += total
  return total
}

async function settleContract(
  db: DbClient,
  stripe: StripeClient,
  contract: Contract,
  positions: HedgerPosition[],
  triggerReadAt: string,
): Promise<number> {
  // No buyers → nothing to pay out. Leave the contract live rather than
  // auto-settling it (settling a zero-position contract just removes a buyable
  // market for no reason).
  if (positions.length === 0) return 0

  // Skip positions purchased after the trigger fired (they never covered the
  // event) and positions whose coverage window closed before the trigger fired
  const eligiblePositions = positions.filter((pos) =>
    new Date(coverageStart(pos)) <= new Date(triggerReadAt) &&
    (!pos.coverage_period_days ||
      new Date(coverageEnd(pos)) >= new Date(triggerReadAt)),
  )

  let paid = 0
  let totalHedgerPayout = 0
  for (const position of eligiblePositions) {
    const amountPaid = await payoutPosition(db, stripe, contract.id, position)
    if (amountPaid > 0) {
      paid++
      totalHedgerPayout += amountPaid
      await createNotification(db, {
        userId: position.user_id,
        type: 'coverage_paid',
        title: 'Payout sent',
        body: `Your protection on "${contract.title}" triggered and a payout was sent.`,
        contractId: contract.id,
      })
    }
  }

  // Mark contract settled after payouts are processed.
  // If this function is retried due to an earlier crash, positions already paid out
  // are filtered by .eq('status', 'active') above so they won't be double-charged.
  const { error: settleError } = await db.from('contracts')
    .update({ settled_outcome: true, status: 'settled', settled_at: new Date().toISOString() })
    .eq('id', contract.id)
  if (settleError) throw new Error(`Failed to settle contract ${contract.id}: ${settleError.message}`)

  await settleProviderPositions(db, contract.id, contract.title, totalHedgerPayout)

  return paid
}

/**
 * What a position pays. Positions with frozen terms pay the amount stored at
 * sale; older ones keep the historical behavior of reading the live tier
 * (which is why a tier edit once paid $100 on a $500 position).
 */
async function payoutAmounts(
  db: DbClient,
  position: HedgerPosition,
): Promise<{ payoutAmountUsd: number; payoutAmountMxn: number }> {
  if (position.terms_version) {
    return { payoutAmountUsd: Number(position.payout_amount_usd), payoutAmountMxn: Number(position.payout_amount_mxn) }
  }
  const { data: tier } = await db
    .from('coverage_tiers')
    .select('payout_usd, payout_mxn')
    .eq('id', position.tier_id)
    .single()
  return {
    payoutAmountUsd: tier ? Number((tier as { payout_usd: number }).payout_usd) : position.payout_amount_usd,
    payoutAmountMxn: tier ? Number((tier as { payout_mxn: number }).payout_mxn) : position.payout_amount_mxn,
  }
}

async function payoutPosition(
  db: DbClient,
  stripe: StripeClient,
  contractId: string,
  position: HedgerPosition,
): Promise<number> {
  const { payoutAmountUsd, payoutAmountMxn } = await payoutAmounts(db, position)

  // Idempotency: skip if a non-failed payout already exists (prevents duplicate charges on retry)
  const { data: existingPayout } = await db
    .from('payouts')
    .select('id, status')
    .eq('hedger_position_id', position.id)
    .neq('status', 'failed')
    .maybeSingle()
  if (existingPayout) return 0

  const { data: profile } = await db
    .from('profiles')
    .select('stripe_customer_id')
    .eq('id', position.user_id)
    .single()

  let customerId = (profile as { stripe_customer_id: string | null } | null)?.stripe_customer_id
  if (!customerId) {
    const customer = await stripe.customers.create({ metadata: { user_id: position.user_id } })
    customerId = customer.id
    await db.from('profiles').update({ stripe_customer_id: customerId }).eq('id', position.user_id)
  }

  const { data: payout } = await db.from('payouts')
    .insert({
      contract_id: contractId,
      hedger_position_id: position.id,
      amount_usd: payoutAmountUsd,
      amount_mxn: payoutAmountMxn,
      currency: position.currency,
      payment_provider: 'stripe',
      status: 'processing',
    })
    .select('id')
    .single()

  if (!payout) {
    console.error('Failed to create payout record for position', position.id)
    return 0
  }

  let txnId: string
  try {
    const txn = await stripe.customers.createBalanceTransaction(customerId, {
      amount: -Math.round(payoutAmountUsd * 100),
      currency: 'usd',
    })
    txnId = txn.id
  } catch (err) {
    console.error('Stripe balance transaction failed for position', position.id, err)
    await db.from('payouts')
      .update({ status: 'failed' })
      .eq('id', (payout as { id: string }).id)
    return 0
  }

  await db.from('payouts')
    .update({ status: 'completed', transfer_id: txnId, completed_at: new Date().toISOString() })
    .eq('id', (payout as { id: string }).id)

  await db.from('hedger_positions').update({ status: 'paid_out' }).eq('id', position.id)
  return payoutAmountUsd
}

async function settleRecurring(
  db: DbClient,
  stripe: StripeClient,
  contract: Contract,
  positions: HedgerPosition[],
  readings: SettlementReading[],
  stats: SettlementStats,
): Promise<number> {
  let paid = 0
  for (const pos of positions) {
    // Market-local trigger-day → earliest reading that breached THIS
    // position's terms that day (readings arrive in time order), so a
    // same-day purchase can be checked against when the trigger fired. Days
    // are bucketed in market-local time, NOT UTC: an evening window
    // (23:00–02:00 UTC) straddles UTC midnight and would otherwise count one
    // rush hour as two payable days.
    const triggerDays = new Map<string, TriggerReading>()
    for (const r of readings) {
      if (!triggeredUnderTerms(pos, contract.trigger_type, r)) continue
      const day = marketDay(r.read_at)
      if (!triggerDays.has(day)) triggerDays.set(day, r)
    }
    const days = [...triggerDays.keys()].sort()

    // Coverage end is exclusive: day-based coverage ends at the next local
    // midnight, which must not count as one more covered day.
    const windowStart = marketDay(coverageStart(pos))
    const windowEnd = marketDay(new Date(new Date(coverageEnd(pos)).getTime() - 1))
    const businessOnly = coversBusinessDaysOnly(pos.terms_version)
    let remaining = pos.payouts_remaining ?? 1
    if (pos.max_payouts) {
      // The cap comes from payouts actually made, not only the counter: if a
      // position update is ever lost again, the counter goes stale and
      // per-day idempotency alone would let a NEW day pay past the cap.
      const { count, error } = await db
        .from('payouts')
        .select('id', { count: 'exact', head: true })
        .eq('hedger_position_id', pos.id)
        .neq('status', 'failed')
      if (error) throw new Error(`Failed to count payouts for ${pos.id}: ${error.message}`)
      remaining = Math.min(remaining, pos.max_payouts - (count ?? 0))
    }
    let lastDay = pos.last_payout_date ?? null
    const startRemaining = remaining
    for (const day of days) {
      if (remaining <= 0) break
      if (day < windowStart || day > windowEnd) continue
      // Terms v2 cover weekday windows only — a weekend jam is not covered.
      if (businessOnly && !isBusinessDay(day)) continue
      if (lastDay && day <= lastDay) continue
      // A trigger that fired before this position's coverage began is not a
      // covered event — without this, buying after the day's trigger still
      // collects at the next settlement run
      const firstTrigger = triggerDays.get(day)!
      if (new Date(firstTrigger.read_at) < new Date(coverageStart(pos))) continue
      const amount = await payoutOnce(db, stripe, contract.id, pos, day)
      if (amount > 0) {
        paid++
        stats.triggerReadingIds.push(firstTrigger.id)
        remaining--
        lastDay = day
        await createNotification(db, {
          userId: pos.user_id,
          type: 'coverage_paid',
          title: 'Payout sent',
          body: `Your protection on "${contract.title}" triggered and a payout was sent.`,
          contractId: contract.id,
        })
      }
    }
    if (startRemaining !== remaining || pos.status === 'active') {
      // An exhausted position ends as 'paid_out' — the terminal status the
      // hedger_positions CHECK constraint and the dashboard already know.
      // (A bespoke 'knocked_out' status was rejected by the constraint, which
      // dropped the whole update, so payouts_remaining never decremented and
      // the payout cap was never enforced.)
      const exhausted = remaining <= 0
      const { error } = await db.from('hedger_positions').update({
        payouts_remaining: remaining,
        payouts_made: (pos.payouts_made ?? 0) + (startRemaining - remaining),
        last_payout_date: lastDay,
        status: exhausted ? 'paid_out' : 'active',
      }).eq('id', pos.id)
      if (error) console.error('Failed to update recurring position', pos.id, error)
    }
  }
  // Recurring contracts are NEVER settled — the market stays live.
  return paid
}

async function payoutOnce(
  db: DbClient,
  stripe: StripeClient,
  contractId: string,
  position: HedgerPosition,
  day: string,
): Promise<number> {
  const { payoutAmountUsd, payoutAmountMxn } = await payoutAmounts(db, position)

  // Idempotency: skip if a non-failed payout already exists for this position+day
  const { data: existing } = await db
    .from('payouts')
    .select('id')
    .eq('hedger_position_id', position.id)
    .eq('trigger_day', day)
    .neq('status', 'failed')
    .maybeSingle()
  if (existing) return 0

  const { data: profile } = await db
    .from('profiles')
    .select('stripe_customer_id')
    .eq('id', position.user_id)
    .single()

  let customerId = (profile as { stripe_customer_id: string | null } | null)?.stripe_customer_id
  if (!customerId) {
    const customer = await stripe.customers.create({ metadata: { user_id: position.user_id } })
    customerId = customer.id
    await db.from('profiles').update({ stripe_customer_id: customerId }).eq('id', position.user_id)
  }

  const { data: payout } = await db.from('payouts')
    .insert({
      contract_id: contractId,
      hedger_position_id: position.id,
      trigger_day: day,
      amount_usd: payoutAmountUsd,
      amount_mxn: payoutAmountMxn,
      currency: position.currency,
      payment_provider: 'stripe',
      status: 'processing',
    })
    .select('id')
    .single()

  if (!payout) {
    console.error('Failed to create payout record for position', position.id, 'day', day)
    return 0
  }

  let txnId: string
  try {
    const txn = await stripe.customers.createBalanceTransaction(customerId, {
      amount: -Math.round(payoutAmountUsd * 100),
      currency: 'usd',
    })
    txnId = txn.id
  } catch (err) {
    console.error('Stripe balance transaction failed for position', position.id, 'day', day, err)
    await db.from('payouts')
      .update({ status: 'failed' })
      .eq('id', (payout as { id: string }).id)
    return 0
  }

  await db.from('payouts')
    .update({ status: 'completed', transfer_id: txnId, completed_at: new Date().toISOString() })
    .eq('id', (payout as { id: string }).id)

  // NOTE: position status/remaining is managed by settleRecurring, not here.
  return payoutAmountUsd
}

async function settleProviderPositions(
  db: DbClient,
  contractId: string,
  contractTitle: string,
  totalHedgerPayout: number,
): Promise<void> {
  const { data: positions } = await db
    .from('provider_positions')
    .select('*')
    .eq('contract_id', contractId)
    .eq('status', 'active')

  if (!positions || positions.length === 0) return

  const totalProviderCapital = (positions as ProviderPosition[])
    .reduce((sum, p) => sum + p.capital_deposited_usd, 0)

  for (const position of positions as ProviderPosition[]) {
    const lossShare = totalProviderCapital > 0
      ? (position.capital_deposited_usd / totalProviderCapital) * totalHedgerPayout
      : 0
    const actualReturn = Math.round(Math.max(0, position.capital_deposited_usd - lossShare) * 100) / 100

    await db.from('provider_positions')
      .update({ status: 'settled', actual_return_usd: actualReturn, settled_at: new Date().toISOString() })
      .eq('id', position.id)

    await createNotification(db, {
      userId: position.user_id,
      type: 'provider_settled',
      title: 'Capital settled',
      body: `Your provided capital on "${contractTitle}" has been settled.`,
      contractId,
    })
  }
}

export async function expireContracts(db: DbClient = getClient()): Promise<number> {
  const now = new Date().toISOString()

  const { data: pastDeadline } = await db
    .from('contracts')
    .select('id')
    .eq('status', 'active')
    .eq('is_recurring', false)
    .is('settled_outcome', null)
    .lt('trigger_deadline', now)

  let expiredCount = 0

  for (const contract of (pastDeadline ?? []) as Array<{ id: string }>) {
    await db.from('contracts')
      .update({ status: 'settled', settled_outcome: false, settled_at: now })
      .eq('id', contract.id)

    const { data: expiringPositions } = await db
      .from('hedger_positions')
      .select('id, user_id')
      .eq('contract_id', contract.id)
      .eq('status', 'active')

    await db.from('hedger_positions')
      .update({ status: 'expired' })
      .eq('contract_id', contract.id)
      .eq('status', 'active')

    for (const pos of (expiringPositions ?? []) as Array<{ id: string; user_id: string }>) {
      await createNotification(db, {
        userId: pos.user_id,
        type: 'coverage_expired',
        title: 'Protection expired',
        body: 'Your protection reached its deadline without triggering and has expired.',
        contractId: contract.id,
      })
    }

    const { data: providerPositions } = await db
      .from('provider_positions')
      .select('id, capital_deposited_usd')
      .eq('contract_id', contract.id)
      .eq('status', 'active')

    for (const pos of (providerPositions ?? []) as Array<{ id: string; capital_deposited_usd: number }>) {
      await db.from('provider_positions')
        .update({ status: 'settled', actual_return_usd: pos.capital_deposited_usd, settled_at: now })
        .eq('id', pos.id)
    }

    expiredCount++
  }

  // Expire stale hedger positions on any active contract (covers recurring contracts)
  await db.from('hedger_positions')
    .update({ status: 'expired' })
    .eq('status', 'active')
    .lt('expires_at', now)

  return expiredCount
}

/**
 * One settlement run: payouts, THEN expiry, then a settlement_runs row.
 *
 * Expiry runs strictly after payouts: run in parallel, whichever finished
 * first decided whether a position's last covered day paid. If payouts throw,
 * expiry is skipped so positions stay active for the next run to pay.
 */
export async function runSettlement(
  db: DbClient,
  stripe: StripeClient,
): Promise<{ paid: number; expired: number }> {
  const startedAt = new Date().toISOString()
  const stats = newSettlementStats()
  let expired = 0
  let failure: string | null = null
  try {
    await processPayouts(db, stripe, stats)
    expired = await expireContracts(db)
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err)
  }

  const { error } = await db.from('settlement_runs').insert({
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    readings_scanned: stats.readingsScanned,
    trigger_reading_ids: stats.triggerReadingIds,
    payouts_made: stats.paid,
    contracts_expired: expired,
    error: failure,
  })
  if (error) console.error('Failed to record settlement run', error)
  if (failure) throw new Error(failure)
  return { paid: stats.paid, expired }
}
