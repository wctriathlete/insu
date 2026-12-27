import { getPricingReview, getPricingV2Switch } from '@/lib/actions/adminPricing'
import { PricingReviewTable } from '@/components/admin/pricing/PricingReviewTable'
import { PricingV2Switch } from '@/components/admin/pricing/PricingV2Switch'
import { checkAdmin } from '@/lib/auth/admin'

export default async function AdminPricingPage() {
  // Admin + MFA checked here, not just in the layout: Next renders this page
  // and ships its data even when the layout swaps in the MFA gate.
  if (!(await checkAdmin()).ok) return null

  const [rows, v2On] = await Promise.all([getPricingReview(), getPricingV2Switch()])

  return (
    <div className="p-6">
      <h1 className="mb-1 text-lg font-semibold text-ink">Pricing v1 vs v2 (review)</h1>
      <p className="mb-4 max-w-[820px] text-[13px] text-ink-muted">
        v1: base probability × 1.15 × capacity factor on calendar days {'{1, 3, 7, 30}'}. v2: weekday
        hazard replayed on today&apos;s strike (recency-weighted), 10% Insu fee, costs, parameter and risk loads, utilization
        surcharge, on business-day windows {'{1, 5, 10, 20}'}. A v2 period is offered only with a 2–80% chance of a payout and ≥45%
        expected back; struck-through periods are not sold. Fuel, flood and air stay on v1 either way.
      </p>
      <PricingV2Switch enabled={v2On} />
      <PricingReviewTable rows={rows} />
    </div>
  )
}
