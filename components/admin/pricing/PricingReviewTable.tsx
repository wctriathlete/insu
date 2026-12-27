import type { ContractPricingReview } from '@/lib/actions/adminPricing'
import { V2_PARAMS, type OfferBlock } from '@/lib/pricing/v2/premium'

const pct = (x: number) => `${(100 * x).toFixed(1)}%`
const usd = (x: number) => `$${x.toFixed(2)}`
const BLOCK: Record<OfferBlock, string> = {
  tooUnlikely: `<${100 * V2_PARAMS.minChance}% chance`,
  tooLikely: `>${100 * V2_PARAMS.maxChance}% chance`,
  poorValue: `<${100 * V2_PARAMS.minExpectedReturn}% back`,
  proTooShort: 'Pro <3',
}

/** v1 vs v2 per corridor, tier and period. Server-rendered, read-only. */
export function PricingReviewTable({ rows }: { rows: ContractPricingReview[] }) {
  return (
    <div className="space-y-4">
      {rows.map((r) => (
        <section key={r.slug} className="overflow-hidden rounded-lg border border-border">
          <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 bg-surface-raised px-3 py-2 text-[13px]">
            <span className="font-semibold text-ink">{r.slug}</span>
            <span className="text-ink-muted">{r.window}</span>
            <span className="text-ink-muted">v1 p {pct(r.modelP)}</span>
            {r.hazard ? (
              <span className="text-ink">
                v2 p̂ {pct(r.hazard.p)} ± {pct(r.hazard.sigma)} · φ {r.hazard.phi.toFixed(2)} · {r.hazard.nDays} weekdays
              </span>
            ) : (
              <span className="text-danger">no v2 hazard yet (runs with the nightly reprice)</span>
            )}
            {r.utilization > 0 && <span className="text-ink-muted">corridor-day use {pct(r.utilization)}</span>}
          </header>
          {r.tiers.map((t) => (
            <table key={t.tierId} className="w-full border-t border-border text-left text-[12px] tabular-nums">
              <thead className="text-[11px] uppercase tracking-wider text-ink-muted">
                <tr>
                  <th className="w-20 px-3 py-1.5">{t.maxPayouts > 1 ? `Pro ×${t.maxPayouts}` : 'Basic'}</th>
                  {t.v1.map((q) => <th key={`v1-${q.days}`} className="px-2 py-1.5">v1 {q.days}d</th>)}
                  {t.v2.map((q) => <th key={`v2-${q.windows}`} className="px-2 py-1.5">v2 {q.windows}w</th>)}
                </tr>
              </thead>
              <tbody>
                <tr className="align-top">
                  <td className="px-3 py-1.5 text-ink-muted">price</td>
                  {t.v1.map((q) => (
                    <td key={`v1-${q.days}`} className={`px-2 py-1.5 ${q.offered ? 'text-ink' : 'text-ink-muted line-through'}`}>{usd(q.premiumUsd)}</td>
                  ))}
                  {t.v2.map((q) => (
                    <td key={`v2-${q.windows}`} className="px-2 py-1.5">
                      <div className={q.offered ? 'font-semibold text-ink' : 'text-ink-muted line-through'}>{usd(q.premiumUsd)}</div>
                      <div className="text-ink-muted">{usd(q.perWindowUsd)}/w · {pct(q.expectedReturn)} back · {pct(q.chanceOfPayout)} chance</div>
                      {!q.offered && <div className="text-danger">{q.blocks.map((b) => BLOCK[b]).join(', ')}</div>}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          ))}
        </section>
      ))}
    </div>
  )
}
