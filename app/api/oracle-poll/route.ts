import { NextRequest, NextResponse } from 'next/server'
import { validateCronRequest } from '@/lib/auth/cronAuth'
import { pollContracts, ensureCorridorPolylines, POLLABLE_TRIGGER_TYPES, type PollStats } from '@/lib/oracle/poll'

/**
 * Optional `?types=urban,weather` scopes the poll to specific trigger types so
 * separate crons can run on different cadences (e.g. corridors every 15 min
 * during commute windows, weather once a day). Unknown values are ignored; an
 * absent/empty param polls all supported types.
 */
function parseTypes(req: NextRequest): string[] | undefined {
  const raw = req.nextUrl.searchParams.get('types')
  if (!raw) return undefined
  const types = raw
    .split(',')
    .map((t) => t.trim())
    .filter((t) => (POLLABLE_TRIGGER_TYPES as readonly string[]).includes(t))
  return types.length > 0 ? types : undefined
}

async function handlePoll(req: NextRequest) {
  const authError = validateCronRequest(req)
  if (authError) return authError
  // `?backfill=polylines` fills missing corridor road geometry (one-off / on demand),
  // independent of the commute-window-gated traffic poll.
  if (req.nextUrl.searchParams.get('backfill') === 'polylines') {
    const filled = await ensureCorridorPolylines()
    return NextResponse.json({ polylines_filled: filled })
  }
  const stats: PollStats = { due: 0 }
  const count = await pollContracts(undefined, undefined, parseTypes(req), stats)
  // Contracts were due and nothing was written: fail loudly so the scheduler
  // (cron-job.org) records a failure. It used to return 200 here, which is
  // how the 2026-09-21 → 10-04 outage went unnoticed for 12 days.
  if (stats.due > 0 && count === 0) {
    console.error('Oracle poll wrote no readings', { due: stats.due })
    return NextResponse.json({ readings: 0, due: stats.due, error: 'No readings written' }, { status: 503 })
  }
  return NextResponse.json({ readings: count, due: stats.due })
}

// Vercel Cron sends GET; POST is kept for manual triggering
export const GET = handlePoll
export const POST = handlePoll
