-- Settlement integrity (advisory board items A3–A6).

-- A5: one row per settlement run, so any payout can be traced to the readings
-- that caused it. Written by the service role only; no client access.
CREATE TABLE settlement_runs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at          timestamptz NOT NULL,
  finished_at         timestamptz NOT NULL DEFAULT now(),
  readings_scanned    integer NOT NULL DEFAULT 0,
  trigger_reading_ids uuid[] NOT NULL DEFAULT '{}',
  payouts_made        integer NOT NULL DEFAULT 0,
  contracts_expired   integer NOT NULL DEFAULT 0,
  error               text
);
ALTER TABLE settlement_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON settlement_runs FROM anon, authenticated;

-- Settlement now reads readings per contract and time range.
CREATE INDEX IF NOT EXISTS idx_oracle_contract_read_at
  ON oracle_readings (contract_id, read_at);

-- A3: coverage starts at confirmed payment, not at checkout start
-- (purchased_at is stamped when checkout opens). NULL on rows activated
-- before this change; settlement falls back to purchased_at/expires_at.
ALTER TABLE hedger_positions
  ADD COLUMN IF NOT EXISTS coverage_start timestamptz,
  ADD COLUMN IF NOT EXISTS coverage_end   timestamptz;

-- A6: freeze each position's terms at sale. Settlement evaluates readings and
-- pays amounts from these, so recalibrations and payout edits apply to new
-- sales only. terms_version NULL = sold before this change (settles on live
-- terms, as before). payout_amount_usd/mxn already existed and are now the
-- authoritative payout for versioned rows.
ALTER TABLE hedger_positions
  ADD COLUMN IF NOT EXISTS terms_version     smallint,
  ADD COLUMN IF NOT EXISTS max_payouts       integer,
  ADD COLUMN IF NOT EXISTS trigger_condition jsonb,
  ADD COLUMN IF NOT EXISTS strike_baseline_s integer;
