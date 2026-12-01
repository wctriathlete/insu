interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

const DAY_MS = 86_400_000

export interface ActivatedHedgerPosition {
  id: string
  user_id: string
  contract_id: string
  tier_id: string
  premium_paid_usd: number
}

interface PendingPosition {
  id: string
  expires_at: string
  coverage_period_days: number | null
}

/**
 * Coverage a position gets once its payment is confirmed. It starts at
 * payment, not at checkout start: the row (and purchased_at) is created when
 * checkout opens, so a buyer could open checkout before a trigger, wait, and
 * pay after it — a free option the purchase-time gate never saw.
 */
export function coverageAfterPayment(
  pending: PendingPosition,
  paidAt: Date,
): { start: string; end: string } {
  const start = paidAt.toISOString()
  // One-time contracts run to the contract deadline already stored at checkout.
  if (!pending.coverage_period_days) return { start, end: pending.expires_at }
  return { start, end: new Date(paidAt.getTime() + pending.coverage_period_days * DAY_MS).toISOString() }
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
    .select('id, expires_at, coverage_period_days')
    .eq('id', opts.positionId)
    .eq('status', 'pending_payment')
  if (opts.userId) pendingQuery = pendingQuery.eq('user_id', opts.userId)
  if (opts.paymentIntentId) pendingQuery = pendingQuery.eq('payment_intent_id', opts.paymentIntentId)
  const { data: pending } = await pendingQuery.maybeSingle()
  if (!pending) return null

  const { start, end } = coverageAfterPayment(pending as PendingPosition, opts.paidAt ?? new Date())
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
