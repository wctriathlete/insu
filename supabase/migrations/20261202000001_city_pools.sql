-- Advisory board B4: exposure limits on one pool per city.
-- Collateral = backstop_usd (Insu capital the admin commits) + active
-- provider deposits on the city's contracts − payouts since ledger_started_at
-- (computed in lib/risk/exposure.ts). Seeded coverage_tiers.current_capacity_usd
-- no longer counts. Limits are shares of that collateral (pilot values,
-- chosen 2026-12-01). Service role only; edited through /admin/capital.
CREATE TABLE city_pools (
  city              text PRIMARY KEY CHECK (city IN ('cdmx', 'guatemala_city')),
  backstop_usd      numeric NOT NULL DEFAULT 0 CHECK (backstop_usd >= 0),
  corridor_day_pct  numeric NOT NULL DEFAULT 0.20 CHECK (corridor_day_pct > 0 AND corridor_day_pct <= 1),
  city_day_pct      numeric NOT NULL DEFAULT 0.40 CHECK (city_day_pct > 0 AND city_day_pct <= 1),
  position_pct      numeric NOT NULL DEFAULT 0.05 CHECK (position_pct > 0 AND position_pct <= 1),
  ledger_started_at timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE city_pools ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON city_pools FROM anon, authenticated;

-- Backstop starts at 0: a city sells only against real deposits until the
-- admin commits Insu capital in /admin/capital.
INSERT INTO city_pools (city) VALUES ('cdmx'), ('guatemala_city')
ON CONFLICT (city) DO NOTHING;
