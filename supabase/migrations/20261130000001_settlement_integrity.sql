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

-- Settlement now reads triggered readings per contract and time range.
CREATE INDEX IF NOT EXISTS idx_oracle_contract_trigger_read
  ON oracle_readings (contract_id, read_at)
  WHERE trigger_met;

-- A3: coverage starts at confirmed payment, not at checkout start
-- (purchased_at is stamped when checkout opens). NULL on rows activated
-- before this change; settlement falls back to purchased_at/expires_at.
ALTER TABLE hedger_positions
  ADD COLUMN IF NOT EXISTS coverage_start timestamptz,
  ADD COLUMN IF NOT EXISTS coverage_end   timestamptz;
