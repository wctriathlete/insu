import { getCityPools } from '@/lib/actions/adminCapital'
import { CityPoolCard } from '@/components/admin/capital/CityPoolCard'
import { checkAdmin } from '@/lib/auth/admin'

export default async function AdminCapitalPage() {
  // Admin + MFA checked here, not just in the layout: Next renders this page
  // and ships its data even when the layout swaps in the MFA gate.
  if (!(await checkAdmin()).ok) return null

  const pools = await getCityPools()

  return (
    <div className="p-6">
      <h1 className="mb-1 text-lg font-semibold text-ink">Capital &amp; exposure limits</h1>
      <p className="mb-4 max-w-[720px] text-[13px] text-ink-muted">
        One pool per city. Collateral = Insu backstop + active real (non-test) provider deposits − payouts since the ledger started.
        A sale must fit full collateral and the per-position, corridor-day and city-day limits below. Seeded tier capacity
        does not count. Every change is written to the admin audit log.
      </p>
      <div className="grid gap-4 lg:grid-cols-2">
        {pools.map((p) => (
          <CityPoolCard key={p.city} pool={p} />
        ))}
      </div>
    </div>
  )
}
