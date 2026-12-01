// Canonical corridor backtest (advisory board B1). READ-ONLY: reads production
// readings with the service-role key from .env.local, writes a markdown report
// and raw JSON locally, prints no secrets, changes nothing.
//
// Run from the repo root:
//   JITI_ALIAS="{\"@/\":\"$PWD/\"}" npx jiti scripts/backtest-canonical.ts [--out docs/advisory]
import { createClient } from '@supabase/supabase-js'
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { corridorDays, summarizeCorridor, CADENCE_CHANGE_DAY, MIN_DAYS_TO_FLAG, type CorridorSummary } from '@/lib/backtest/canonical'
import { priceTenor, capacityFactor } from '@/lib/pricing/derivative'
import type { SettlementReading } from '@/lib/positions/terms'

const env = Object.fromEntries(
  readFileSync('.env.local', 'utf8')
    .split('\n')
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]),
)
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY)
const outIdx = process.argv.indexOf('--out')
const outDir = outIdx > 0 ? process.argv[outIdx + 1] : null
const asOf = new Date().toISOString().slice(0, 10)

// Indicative 1-window Basic price under the proposed formula (pricing model §3)
// and the 2026-11-30 decisions: π 10%, v 6%, F $0.50, α 0.10, z_u by data depth.
function indicativePrice(p: number, sigma: number, nDays: number, payout = 100): number {
  const z = nDays < 30 ? 1 : nDays <= 90 ? 0.5 : 0.25
  const pu = Math.min(0.99, p + z * sigma)
  const el = payout * pu
  const rl = 0.1 * payout * Math.sqrt(pu * (1 - pu))
  return Math.max(5, (el + rl + 0.5) / (1 - 0.06 - 0.1))
}

async function readingsFor(contractId: string): Promise<SettlementReading[]> {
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

interface Row {
  slug: string
  window: string
  baselineS: number | null
  modelP: number
  current1d: number
  summary: CorridorSummary
  indicative1w: number | null
}

async function main() {
  const { data: contracts, error } = await db
    .from('contracts')
    .select('id, slug, trigger_condition, corridor:corridors(window_start, window_end, baseline_duration_s), coverage_tiers(name, base_probability, payout_usd, max_payouts, current_capacity_usd, max_capacity_usd)')
    .eq('trigger_type', 'urban')
    .eq('status', 'active')
    .eq('launch_stage', 'live')
    .order('slug')
  if (error) throw new Error(error.message)

  const rows: Row[] = []
  for (const c of (contracts ?? []) as unknown as Array<{
    id: string
    slug: string
    trigger_condition: Record<string, unknown>
    corridor: { window_start: string; window_end: string; baseline_duration_s: number | null } | null
    coverage_tiers: Array<{ name: string; base_probability: number; payout_usd: number; max_payouts: number; current_capacity_usd: number; max_capacity_usd: number }>
  }>) {
    if (!c.corridor) continue
    const basic = c.coverage_tiers.find((t) => t.name === 'basic') ?? c.coverage_tiers[0]
    const modelP = Number(basic.base_probability)
    const days = corridorDays(await readingsFor(c.id), { ...c.corridor, trigger_condition: c.trigger_condition })
    const summary = summarizeCorridor(days, modelP, { asOf })
    const sigma = (summary.posterior.high - summary.posterior.mean) / 1.645
    rows.push({
      slug: c.slug,
      window: `${c.corridor.window_start.slice(0, 5)}–${c.corridor.window_end.slice(0, 5)}`,
      baselineS: c.corridor.baseline_duration_s,
      modelP,
      current1d: priceTenor(Number(basic.payout_usd), 1, modelP, 1, {
        capacityFactor: capacityFactor(Number(basic.current_capacity_usd), Number(basic.max_capacity_usd)),
      }).premiumUsd,
      summary,
      indicative1w: summary.weekday.days > 0 ? indicativePrice(summary.posterior.mean, sigma, summary.weekday.days) : null,
    })
  }

  const pct = (x: number | null) => (x == null ? '—' : `${(100 * x).toFixed(1)}%`)
  const money = (x: number | null) => (x == null ? '—' : `$${x.toFixed(2)}`)
  const flagLabel = { under: '⚠️ under-priced (>2×)', over: '⚠️ over-priced (<½×)', ok: 'ok', thin: 'thin data' }

  const lines: string[] = []
  lines.push(`# Canonical corridor backtest — ${asOf}`, '')
  lines.push(
    'Report only (advisory board B1). Every stored in-window reading is replayed through the live trigger code against **today\'s** corridor baseline and trigger, one observation per corridor per market-local day.',
    '',
    `- Windows with under 60% of their expected readings are excluded as outages, not counted as zeros.`,
    `- Readings before ${CADENCE_CHANGE_DAY} (15-min polling) are thinned to the 30-min cadence.`,
    `- Weekdays are Mon–Fri (no holiday calendar yet). A flag needs ≥${MIN_DAYS_TO_FLAG} valid weekdays and the observed rate more than 2× or under ½× the model's.`,
    '- "Posterior" is a Beta prior at the model probability (strength 20) updated with the weekday data; the range is a 90% interval.',
    '- "Indicative 1-window" is the proposed formula (pricing model §3) at the posterior with the 2026-11-30 decisions (10% Insu fee, ~62% target). It is a scale check, not a price.',
    '',
  )
  lines.push('| Corridor | Window | Model p | Weekday rate (k/n) | Recorded at the time | Weekend rate | Last 60 d | Posterior (90%) | φ̂ | Ratio | Flag | Today 1-day | Indicative 1-window |')
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for (const r of rows) {
    const s = r.summary
    lines.push(
      `| ${r.slug} | ${r.window} | ${pct(r.modelP)} | ${pct(s.weekday.rate)} (${s.weekday.triggers}/${s.weekday.days}) | ${pct(s.recordedWeekday.rate)} | ${pct(s.weekend.rate)} (${s.weekend.triggers}/${s.weekend.days}) | ${pct(s.recentWeekday.rate)} (${s.recentWeekday.days}) | ${pct(s.posterior.mean)} (${pct(s.posterior.low)}–${pct(s.posterior.high)}) | ${s.phi == null ? '—' : s.phi.toFixed(2)} | ${s.ratio == null ? '—' : s.ratio.toFixed(2) + '×'} | ${flagLabel[s.flag]} | ${money(r.current1d)} | ${money(r.indicative1w)} |`,
    )
  }
  const flagged = rows.filter((r) => r.summary.flag === 'under' || r.summary.flag === 'over')
  lines.push('', `**Flagged: ${flagged.length} of ${rows.length}** — ${flagged.map((r) => `${r.slug} (${flagLabel[r.summary.flag]})`).join(', ') || 'none'}.`)

  const report = lines.join('\n')
  console.log(report)
  if (outDir) {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(`${outDir}/${asOf}-canonical-backtest.md`, report + '\n')
    writeFileSync(`${outDir}/data/${asOf}-canonical-backtest.json`, JSON.stringify({ asOf, rows }, null, 2) + '\n')
    console.error(`\nwrote ${outDir}/${asOf}-canonical-backtest.md and data/${asOf}-canonical-backtest.json`)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
