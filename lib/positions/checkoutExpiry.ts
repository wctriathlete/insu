interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

interface StripePaymentIntents {
  paymentIntents: {
    retrieve: (id: string) => Promise<{ id: string; status: string }>
    cancel: (id: string) => Promise<unknown>
  }
}

/** An unpaid checkout older than this is abandoned. */
export const CHECKOUT_TTL_MS = 15 * 60_000

/**
 * Cancel abandoned checkouts: hedger positions still pending_payment
 * CHECKOUT_TTL_MS after checkout opened. Nothing expired them before, so a
 * buyer with 5 abandoned checkouts was locked out of buying for good.
 *
 * The PaymentIntent is cancelled in Stripe first, and the row only after
 * that succeeds, so a late card confirmation can never take money for a
 * position that no longer exists. Paid or still-processing intents are left
 * for the activation paths.
 */
export async function expireStaleCheckouts(
  db: DbClient,
  stripe: StripePaymentIntents,
  opts: { userId?: string; now?: Date } = {},
): Promise<number> {
  const cutoff = new Date((opts.now ?? new Date()).getTime() - CHECKOUT_TTL_MS).toISOString()
  let query = db
    .from('hedger_positions')
    .select('id, payment_intent_id')
    .eq('status', 'pending_payment')
    .lt('purchased_at', cutoff)
  if (opts.userId) query = query.eq('user_id', opts.userId)
  const { data: stale, error } = await query
  if (error) throw new Error(`Failed to load pending checkouts: ${error.message}`)

  let cancelled = 0
  for (const row of (stale ?? []) as Array<{ id: string; payment_intent_id: string | null }>) {
    if (row.payment_intent_id) {
      try {
        const pi = await stripe.paymentIntents.retrieve(row.payment_intent_id)
        if (pi.status === 'succeeded') {
          // Paid but never activated — the webhook retries; flag it, don't cancel.
          console.error('Paid checkout still pending activation', row.id)
          continue
        }
        if (pi.status === 'processing') continue
        if (pi.status !== 'canceled') await stripe.paymentIntents.cancel(pi.id)
      } catch (err) {
        // Includes a cancel that lost the race to a confirmation.
        console.error('Could not cancel checkout', row.id, err)
        continue
      }
    }
    const { error: updateError } = await db
      .from('hedger_positions')
      .update({ status: 'cancelled' })
      .eq('id', row.id)
      .eq('status', 'pending_payment')
    if (updateError) console.error('Failed to cancel pending position', row.id, updateError)
    else cancelled++
  }
  return cancelled
}
