'use client'

import { useState, useTransition } from 'react'
import { formatCurrency } from '@/lib/utils'
import { updateCityPool, type CityPoolSummary } from '@/lib/actions/adminCapital'

const CITY_LABEL = { cdmx: 'Ciudad de México', guatemala_city: 'Ciudad de Guatemala' } as const

const usd = (n: number) => formatCurrency(n, 'USD')

export function CityPoolCard({ pool }: { pool: CityPoolSummary }) {
  const [backstop, setBackstop] = useState(String(pool.backstopUsd))
  const [corridorDay, setCorridorDay] = useState(String(pool.corridorDayPct * 100))
  const [cityDay, setCityDay] = useState(String(pool.cityDayPct * 100))
  const [perPosition, setPerPosition] = useState(String(pool.positionPct * 100))
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  const C = pool.collateralUsd
  const free = C - pool.reservedUsd

  function save() {
    setMessage(null)
    startTransition(async () => {
      const r = await updateCityPool(pool.city, {
        backstopUsd: Number(backstop),
        corridorDayPct: Number(corridorDay) / 100,
        cityDayPct: Number(cityDay) / 100,
        positionPct: Number(perPosition) / 100,
      })
      setMessage(r.ok ? { tone: 'ok', text: 'Saved.' } : { tone: 'error', text: r.error })
    })
  }

  const field = (label: string, value: string, set: (v: string) => void, suffix: string) => (
    <label className="flex items-center justify-between gap-3 text-[13px] text-ink">
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <input
          type="number"
          min={0}
          step="any"
          value={value}
          onChange={(e) => set(e.target.value)}
          aria-label={label}
          className="w-28 rounded border border-border bg-surface px-2 py-1 text-right tabular-nums"
        />
        <span className="w-6 text-ink-muted">{suffix}</span>
      </span>
    </label>
  )

  return (
    <section className="rounded-lg border border-border p-4">
      <h2 className="mb-3 text-[15px] font-semibold text-ink">{CITY_LABEL[pool.city]}</h2>
      <dl className="mb-4 grid grid-cols-2 gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-ink-muted">Backstop</dt><dd className="text-right tabular-nums">{usd(pool.backstopUsd)}</dd>
        <dt className="text-ink-muted">+ Provider deposits</dt><dd className="text-right tabular-nums">{usd(pool.depositsUsd)}</dd>
        <dt className="text-ink-muted">− Payouts since {new Date(pool.ledgerStartedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</dt>
        <dd className="text-right tabular-nums">{usd(pool.payoutsUsd)}</dd>
        <dt className="font-semibold text-ink">= Collateral</dt><dd className="text-right font-semibold tabular-nums">{usd(C)}</dd>
        <dt className="text-ink-muted">Reserved ({pool.openPositions} open)</dt><dd className="text-right tabular-nums">{usd(pool.reservedUsd)}</dd>
        <dt className="text-ink-muted">Free</dt><dd className="text-right tabular-nums">{usd(Math.max(0, free))}</dd>
        <dt className="text-ink-muted">Corridor-day cap</dt><dd className="text-right tabular-nums">{usd(Math.max(0, C * pool.corridorDayPct))}</dd>
        <dt className="text-ink-muted">City-day cap</dt><dd className="text-right tabular-nums">{usd(Math.max(0, C * pool.cityDayPct))}</dd>
        <dt className="text-ink-muted">Per-position cap</dt><dd className="text-right tabular-nums">{usd(Math.max(0, C * pool.positionPct))}</dd>
      </dl>
      {C <= 0 && <p className="mb-3 text-[13px] text-danger">No collateral: nothing in this city can be sold until a backstop or deposit lands.</p>}
      <div className="space-y-2">
        {field('Insu backstop', backstop, setBackstop, 'USD')}
        {field('Corridor-day limit', corridorDay, setCorridorDay, '%')}
        {field('City-day limit', cityDay, setCityDay, '%')}
        {field('Per-position limit', perPosition, setPerPosition, '%')}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={pending}
          className="rounded bg-sky px-3 py-1.5 text-[13px] font-semibold text-on-sky disabled:opacity-50"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
        {message && <span className={message.tone === 'ok' ? 'text-[13px] text-pay' : 'text-[13px] text-danger'}>{message.text}</span>}
      </div>
    </section>
  )
}
