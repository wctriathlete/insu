import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { validateCronRequest } from '@/lib/auth/cronAuth'
import { staleFeeds, type HealthContract } from '@/lib/oracle/health'
import { POLLABLE_TRIGGER_TYPES } from '@/lib/oracle/poll'

/**
 * Oracle watchdog. 200 when every live feed is on schedule, 503 with the
 * stale ones otherwise, so whatever calls it on a schedule (cron-job.org,
 * the GitHub workflow) records a failure and alerts. Read-only.
 */
async function handleHealth(req: NextRequest) {
  const authError = validateCronRequest(req)
  if (authError) return authError
  const db = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  const { data: contracts, error } = await db
    .from('contracts')
    .select('id, slug, trigger_type, trigger_condition, corridor:corridors(window_start, window_end)')
    .eq('status', 'active')
    .eq('launch_stage', 'live')
    .in('trigger_type', [...POLLABLE_TRIGGER_TYPES])
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 })

  const withLast = await Promise.all(
    ((contracts ?? []) as unknown as Array<HealthContract & { id: string }>).map(async (c) => {
      const { data } = await db
        .from('oracle_readings')
        .select('read_at')
        .eq('contract_id', c.id)
        .order('read_at', { ascending: false })
        .limit(1)
      return { ...c, lastReadAt: (data?.[0] as { read_at: string } | undefined)?.read_at ?? null }
    }),
  )

  const problems = staleFeeds(withLast)
  if (problems.length > 0) {
    console.error('Oracle feeds behind schedule', problems)
    return NextResponse.json({ ok: false, checked: withLast.length, problems }, { status: 503 })
  }
  return NextResponse.json({ ok: true, checked: withLast.length })
}

export const GET = handleHealth
export const POST = handleHealth
