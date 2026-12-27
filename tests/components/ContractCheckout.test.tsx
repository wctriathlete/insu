import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import ContractCheckout, { type DetailBundle } from '@/components/markets/ContractCheckout'
import type { ContractDetailData, CoverageTier } from '@/lib/types'

const mocks = vi.hoisted(() => ({ push: vi.fn(), createIntent: vi.fn(), activate: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, refresh: vi.fn() }),
  usePathname: () => '/markets/x',
}))
vi.mock('@/lib/actions/purchase', () => ({
  createHedgerPaymentIntent: mocks.createIntent,
  activatePositionByPaymentIntent: mocks.activate,
}))
vi.mock('@/lib/actions/launch-interest', () => ({ toggleLaunchInterest: vi.fn().mockResolvedValue(true) }))
vi.mock('@/components/markets/CorridorMap', () => ({ CorridorMap: () => <div data-testid="map" /> }))
vi.mock('@/components/markets/StripePaymentForm', () => ({
  default: ({ amountLabel, onSuccess }: { amountLabel: string; onSuccess: () => void }) => (
    <div data-testid="stripe">
      {amountLabel}
      <button onClick={onSuccess}>stripe-pay</button>
    </div>
  ),
}))

function tier(over: Partial<CoverageTier>): CoverageTier {
  return {
    id: 'basic',
    contract_id: 'c1',
    name: 'basic',
    premium_usd: 5,
    payout_usd: 100,
    premium_mxn: 85,
    payout_mxn: 1700,
    max_capacity_usd: 5000,
    current_capacity_usd: 5000,
    base_probability: 0.01,
    max_payouts: 1,
    last_priced_at: null,
    pricing_inputs: null,
    ...over,
  }
}

// A fresh reading: with no reading at all the source counts as dark (paused).
const freshReading = () => ({ value: { rain_1h_mm: 0 }, read_at: new Date().toISOString(), source: 'openweathermap', trigger_met: false })

function bundle(
  tiers: CoverageTier[] = [tier({}), tier({ id: 'pro', name: 'premium', max_payouts: 3 })],
  latestReading: DetailBundle['latestReading'] = freshReading() as DetailBundle['latestReading'],
): DetailBundle {
  const contract = {
    id: 'c1',
    slug: 'flood-heavy-rain-cdmx',
    title: 'Heavy-rain flooding in CDMX (≥ 30 mm/h)?',
    description: null,
    category_id: 'cat',
    category: { id: 'cat', name: 'Urban', slug: 'urban', color: '', icon_url: null, display_order: 1 },
    status: 'active',
    trigger_type: 'flood',
    trigger_condition: { metric: 'rain_1h_mm', operator: 'gte', threshold: 30 },
    trigger_deadline: null,
    is_recurring: true,
    location: { lat: 19.4, lng: -99.1, city: 'CDMX', country: 'MX' },
    icon_url: null,
    total_volume_usd: 0,
    total_volume_mxn: 0,
    is_featured: false,
    launch_stage: 'live',
    settled_outcome: null,
    created_by: 'x',
    created_at: '2026-07-01T00:00:00Z',
    settled_at: null,
    coverage_tiers: tiers,
    corridor: null,
    pricing_history: [],
  } as unknown as ContractDetailData
  return { slug: contract.slug, contract, latestReading, metricSeries: [] }
}

function renderCheckout(b = bundle(), userId: string | null = 'user-1') {
  return render(
    <ContractCheckout bundle={b} sibling={null} userId={userId} displayMode="USD" watchingCapacity={false} />,
  )
}

describe('ContractCheckout', () => {
  beforeEach(() => {
    mocks.push.mockClear()
    mocks.createIntent.mockReset()
    mocks.activate.mockReset()
  })

  it('shows the plain condition, never the stored question title or raw trigger', () => {
    renderCheckout()
    expect(screen.getByRole('heading', { level: 1, name: 'Lluvia fuerte' })).toBeInTheDocument()
    expect(screen.getByText(/Si llueven 30 mm o más en una hora, te pagamos/)).toBeInTheDocument()
    expect(screen.queryByText(/flooding in CDMX/)).not.toBeInTheDocument()
    expect(screen.queryByText(/rain_1h_mm/)).not.toBeInTheDocument()
  })

  it('chooses period and tier once and states the deal in the summary', () => {
    renderCheckout()
    const period = screen.getByRole('group', { name: 'Periodo de protección' })
    expect(within(period).getByRole('radio', { name: '7 días' })).toBeChecked()
    expect(screen.getByRole('radio', { name: /Básica · una vez/ })).toBeChecked()
    expect(screen.getByText('Pagas hoy')).toBeInTheDocument()
    expect(screen.getByText('Recibes si se activa').nextSibling).toHaveTextContent('$100')
    expect(screen.getByText(/Se cobra en USD/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Proteger 7 días' })).toBeEnabled()
  })

  it('says when protection starts (windowless products start tomorrow)', () => {
    renderCheckout()
    expect(screen.getByText(/Empieza el /)).toBeInTheDocument()
  })

  it('pauses buying and says why when the data source has gone dark', () => {
    const stale = { ...freshReading(), read_at: new Date(Date.now() - 5 * 3_600_000).toISOString() }
    renderCheckout(bundle(undefined, stale as DetailBundle['latestReading']))
    expect(screen.getByText(/el dato de esta protección dejó de actualizarse/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Proteger/ })).toBeDisabled()
  })

  it('dims Pro on a 1-day period and says why', async () => {
    renderCheckout()
    await userEvent.click(screen.getByRole('radio', { name: '1 día' }))
    expect(screen.getByRole('radio', { name: /Pro · hasta 3 veces/ })).toBeDisabled()
    expect(screen.getAllByText('Pro está disponible para periodos de 3 días o más.').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Proteger 1 día' })).toBeEnabled()
  })

  it('sends signed-out people to sign-up with their selection, then back to payment', async () => {
    renderCheckout(bundle(), null)
    await userEvent.click(screen.getByRole('button', { name: 'Proteger 7 días' }))
    expect(mocks.createIntent).not.toHaveBeenCalled()
    const url = new URL(mocks.push.mock.calls[0][0], 'http://x')
    expect(url.pathname).toBe('/auth/signup')
    expect(url.searchParams.get('next')).toBe('/markets/flood-heavy-rain-cdmx?period=7&tier=basic&checkout=1')
    expect(url.searchParams.get('for')).toBe('flood-heavy-rain-cdmx')
  })

  it('opens the card form inline once the intent exists', async () => {
    mocks.createIntent.mockResolvedValue({ clientSecret: 'pi_1_secret_2', expiresAt: '2026-11-14T00:00:00Z' })
    renderCheckout()
    await userEvent.click(screen.getByRole('button', { name: 'Proteger 7 días' }))
    expect(mocks.createIntent).toHaveBeenCalledWith('basic', 7)
    expect(await screen.findByTestId('stripe')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cambiar elección' })).toBeInTheDocument()
  })

  it('says the payment is being confirmed, not failed, while it is still processing', async () => {
    mocks.createIntent.mockResolvedValue({ clientSecret: 'pi_1_secret_2', expiresAt: '2026-11-14T00:00:00Z' })
    mocks.activate.mockResolvedValue({ pending: true })
    renderCheckout()
    await userEvent.click(screen.getByRole('button', { name: 'Proteger 7 días' }))
    await userEvent.click(await screen.findByRole('button', { name: 'stripe-pay' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Tu pago se está confirmando')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // Paid once already — no second card form to pay again.
    expect(screen.queryByTestId('stripe')).not.toBeInTheDocument()
  })

  it('translates server errors by code', async () => {
    mocks.createIntent.mockResolvedValue({ error: 'The trigger is currently active', code: 'triggerActive' })
    renderCheckout()
    await userEvent.click(screen.getByRole('button', { name: 'Proteger 7 días' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('La condición está activa ahora mismo')
  })

  it('disables the main button with a reason when the city pool has no room', () => {
    // Room comes from the server-side exposure check, not the tier's seeded capacity.
    renderCheckout({ ...bundle(), roomByTier: { basic: false, pro: false } })
    expect(screen.getByRole('button', { name: 'Proteger 7 días' })).toBeDisabled()
    expect(screen.getByText('Sin cupo por ahora.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Avísame cuando haya cupo' })).toBeInTheDocument()
  })

  it('ignores seeded tier capacity when the exposure check says there is room', () => {
    renderCheckout({ ...bundle([tier({ current_capacity_usd: 0 }), tier({ id: 'pro', name: 'premium', max_payouts: 3, current_capacity_usd: 0 })]), roomByTier: { basic: true, pro: true } })
    expect(screen.queryByText('Sin cupo por ahora.')).not.toBeInTheDocument()
  })

  it('links to providing capital quietly, not as an equal button', () => {
    renderCheckout()
    expect(screen.getByRole('link', { name: /Aportar capital a esta protección/ })).toHaveAttribute('href', '/earn/flood-heavy-rain-cdmx')
  })

  describe('pricing v2 corridors', () => {
    const v2 = (over: Partial<NonNullable<DetailBundle['v2']>> = {}): DetailBundle['v2'] => ({
      paused: false,
      options: {
        basic: [
          { windows: 1, premiumUsd: 21.16, perWindowUsd: 21.16, offered: true },
          { windows: 5, premiumUsd: 67.9, perWindowUsd: 13.58, offered: true },
          { windows: 10, premiumUsd: 110, perWindowUsd: 11, offered: true },
          { windows: 20, premiumUsd: 180, perWindowUsd: 9, offered: false },
        ],
        pro: [
          { windows: 1, premiumUsd: 30, perWindowUsd: 30, offered: false },
          { windows: 5, premiumUsd: 120, perWindowUsd: 24, offered: true },
          { windows: 10, premiumUsd: 200, perWindowUsd: 20, offered: true },
          { windows: 20, premiumUsd: 300, perWindowUsd: 15, offered: false },
        ],
      },
      ...over,
    })
    const withV2 = (sale = v2(), reading = freshReading()) => ({ ...bundle(undefined, reading as DetailBundle['latestReading']), v2: sale })

    it('sells weekday windows on sale only, defaults to 5, and shows the per-window price', () => {
      renderCheckout(withV2())
      const period = screen.getByRole('group', { name: 'Periodo de protección' })
      expect(within(period).getAllByRole('radio').map((r) => r.getAttribute('aria-label') ?? r.closest('label')?.textContent)).toHaveLength(3)
      expect(within(period).getByRole('radio', { name: '5 días hábiles' })).toBeChecked()
      expect(within(period).queryByRole('radio', { name: '20 días hábiles' })).not.toBeInTheDocument()
      expect(screen.getByText(/US\$14 por día hábil/)).toBeInTheDocument()
      expect(screen.getByText(/De lunes a viernes/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Proteger 5 días hábiles' })).toBeEnabled()
    })

    it('dims a tier the offer rule withholds for the chosen period', async () => {
      renderCheckout(withV2())
      await userEvent.click(screen.getByRole('radio', { name: '1 día hábil' }))
      expect(screen.getByRole('radio', { name: /Pro · hasta 3 veces/ })).toBeDisabled()
      expect(screen.getAllByText('No disponible para este periodo.').length).toBeGreaterThan(0)
    })

    it('keeps selling while the trigger is active (coverage starts at the next window)', () => {
      renderCheckout(withV2(v2(), { ...freshReading(), trigger_met: true }))
      expect(screen.queryByText(/La condición está activa ahora mismo/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Proteger 5 días hábiles' })).toBeEnabled()
    })

    it('pauses when the hazard is stale', () => {
      renderCheckout(withV2(v2({ paused: true, options: {} })))
      expect(screen.getByText(/el dato de esta protección dejó de actualizarse/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Proteger/ })).toBeDisabled()
    })
  })
})
