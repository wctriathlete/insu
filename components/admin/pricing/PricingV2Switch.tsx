'use client'

import { useState, useTransition } from 'react'
import { setPricingV2Switch } from '@/lib/actions/adminPricing'

/** The one switch between v1 and v2 corridor pricing (audit-logged, reprices at once). */
export function PricingV2Switch({ enabled }: { enabled: boolean }) {
  const [on, setOn] = useState(enabled)
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  function flip() {
    const next = !on
    const prompt = next
      ? 'Switch corridors to v2 pricing? New sales use weekday windows {1,5,10,20} at the v2 price. Positions already sold keep their terms.'
      : 'Switch corridors back to v1 pricing? Positions sold on v2 keep their weekday terms.'
    if (!window.confirm(prompt)) return
    setMessage(null)
    startTransition(async () => {
      const r = await setPricingV2Switch(next)
      if (r.ok) {
        setOn(next)
        setMessage({ tone: 'ok', text: `Saved. Repriced ${r.repriced} tiers.` })
      } else {
        setMessage({ tone: 'error', text: r.error })
      }
    })
  }

  return (
    <section className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-border p-4">
      <span className="text-[13px] text-ink">
        Corridor pricing: <strong>{on ? 'v2 (live)' : 'v1 (live) — v2 in review'}</strong>
      </span>
      <button
        type="button"
        onClick={flip}
        disabled={pending}
        className="rounded bg-sky px-3 py-1.5 text-[13px] font-semibold text-on-sky disabled:opacity-50"
      >
        {pending ? 'Switching…' : on ? 'Switch back to v1' : 'Switch to v2'}
      </button>
      {message && <span className={message.tone === 'ok' ? 'text-[13px] text-pay' : 'text-[13px] text-danger'}>{message.text}</span>}
    </section>
  )
}
