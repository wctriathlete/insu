-- Pricing v2 (advisory board B5): nightly per-contract hazard, estimated on
-- weekday windows replayed against the current strike, recency-weighted
-- (lib/pricing/v2). Read by the v1-vs-v2 comparison now and by v2 pricing
-- once it is switched on. Service role only.
CREATE TABLE contract_hazard (
  contract_id   uuid PRIMARY KEY REFERENCES contracts(id) ON DELETE CASCADE,
  model_version text        NOT NULL,
  p_hat         numeric     NOT NULL CHECK (p_hat >= 0 AND p_hat <= 1),
  sigma         numeric     NOT NULL CHECK (sigma >= 0),
  phi           numeric     NOT NULL CHECK (phi >= 0 AND phi < 1),
  n_days        integer     NOT NULL CHECK (n_days >= 0),
  computed_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE contract_hazard ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON contract_hazard FROM anon, authenticated;
