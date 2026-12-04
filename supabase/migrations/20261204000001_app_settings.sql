-- Pricing v2 part B: one switch for corridor pricing. While
-- pricing_v2_corridors is false, corridors sell on v1 exactly as before; when
-- true, they sell on the v2 hazard price in business windows {1,5,10,20}
-- under terms v2 (weekday windows only). Flipped from /admin/pricing
-- (audit-logged), so turning it back off needs no deploy. Service role only.
CREATE TABLE app_settings (
  key        text PRIMARY KEY,
  value      jsonb       NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app_settings FROM anon, authenticated;

INSERT INTO app_settings (key, value) VALUES ('pricing_v2_corridors', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
