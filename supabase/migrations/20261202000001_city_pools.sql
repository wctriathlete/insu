-- Advisory board B4: exposure limits on one pool per city.
-- Collateral = backstop_usd (Insu capital the admin commits) + active,
-- non-test provider deposits on the city's contracts − payouts since ledger_started_at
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

-- Pilot backstop: $10,000 of Insu capital per city (Nacho, 2026-12-01).
-- Later changes go through /admin/capital (audit-logged).
INSERT INTO city_pools (city, backstop_usd) VALUES ('cdmx', 10000), ('guatemala_city', 10000)
ON CONFLICT (city) DO NOTHING;

-- Test deposits never count as collateral. Every deposit made so far was a
-- test (confirmed 2026-12-01), so all existing rows are flagged.
ALTER TABLE provider_positions ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
UPDATE provider_positions SET is_test = true;
