import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import Stripe from 'stripe'
import { validateCronRequest } from '@/lib/auth/cronAuth'
import { runSettlement } from '@/lib/payout/processor'
import { expireStaleCheckouts } from '@/lib/positions/checkoutExpiry'

async function handlePayouts(req: NextRequest) {
  const authError = validateCronRequest(req)
  if (authError) return authError
  const db = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!)
  // Housekeeping first; it must never block settlement.
  try {
    await expireStaleCheckouts(db, stripe)
  } catch (err) {
    console.error('expireStaleCheckouts failed:', err)
  }
  const { paid, expired } = await runSettlement(db, stripe)
  return NextResponse.json({ paid, expired })
}

// Vercel Cron sends GET; POST is kept for manual triggering
export const GET = handlePayouts
export const POST = handlePayouts
