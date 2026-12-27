import { coverageFor } from '@/lib/utils/coverageWindow'
import { coversBusinessDaysOnly } from '@/lib/positions/terms'

interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

export interface ActivatedHedgerPosition {
  id: string
  user_id: string
  contract_id: string
  tier_id: string
  premium_paid_usd: number
}

interface PendingPosition {
  id: string
  contract_id: string
  expires_at: string
  coverage_period_days: number | null
  terms_version?: number | null
}

type Window = { start: string; end: string } | null

/**
 * Coverage a position gets once its payment is confirmed. It is anchored to
 * payment, not checkout start: the row (and purchased_at) is created when
 * checkout opens, so a buyer could open checkout before a trigger, wait, and
 * pay after it — a free option the purchase-time gate never saw. Recurring
 * positions then cover whole windows/days per coverageFor.
 */
export function coverageAfterPayment(
  pending: PendingPosition,
  paidAt: Date,
  window: Window,
): { start: string; end: string } {
  // One-time contracts run from payment to the deadline stored at checkout.
  if (!pending.coverage_period_days) return { start: paidAt.toISOString(), end: pending.expires_at }
  const { start, end } = coverageFor(paidAt, pending.coverage_period_days, window, {
    businessDays: coversBusinessDaysOnly(pending.terms_version),
  })
  return { start, end }
}

/** The corridor rush-hour window of a contract, or null if it has none. */
async function contractWindow(db: DbClient, contractId: string): Promise<Window> {
  const { data: contract } = await db.from('contracts').select('corridor_id').eq('id', contractId).maybeSingle()
  const corridorId = (contract as { corridor_id?: string | null } | null)?.corridor_id
  if (!corridorId) return null
  const { data: corridor, error } = await db
    .from('corridors')
    .select('window_start, window_end')
    .eq('id', corridorId)
    .single()
  // Never fall back to day coverage for a corridor product — that would
  // cover the jam in progress.
  if (error || !corridor) throw new Error(`Corridor ${corridorId} not found for contract ${contractId}`)
  const c = corridor as { window_start: string; window_end: string }
  return { start: c.window_start, end: c.window_end }
}

/**
 * Flip a pending_payment hedger position to active and stamp its coverage.
 * Shared by the buyer's activation server action and the Stripe webhook;
 * both are guarded on status so exactly one of them activates a position.
 * Returns null when no pending row matched (already active, cancelled or
 * someone else's).
 */
export async function activateHedgerPosition(
  db: DbClient,
  opts: { positionId: string; userId?: string; paymentIntentId?: string; paidAt?: Date },
): Promise<ActivatedHedgerPosition | null> {
  let pendingQuery = db
    .from('hedger_positions')
    .select('id, contract_id, expires_at, coverage_period_days, terms_version')
    .eq('id', opts.positionId)
    .eq('status', 'pending_payment')
  if (opts.userId) pendingQuery = pendingQuery.eq('user_id', opts.userId)
  if (opts.paymentIntentId) pendingQuery = pendingQuery.eq('payment_intent_id', opts.paymentIntentId)
  const { data: pending } = await pendingQuery.maybeSingle()
  if (!pending) return null

  const row = pending as PendingPosition
  const window = row.coverage_period_days ? await contractWindow(db, row.contract_id) : null
  const { start, end } = coverageAfterPayment(row, opts.paidAt ?? new Date(), window)
  const { data, error } = await db
    .from('hedger_positions')
    .update({ status: 'active', coverage_start: start, coverage_end: end, expires_at: end })
    .eq('id', opts.positionId)
    .eq('status', 'pending_payment')
    .select('id, user_id, contract_id, tier_id, premium_paid_usd')
    .single()
  if (error || !data) return null
  return data as ActivatedHedgerPosition
}
