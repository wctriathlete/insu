-- Advisory board A7: withdraw products that cannot currently be priced or
-- observed, without hiding them. 'calibrating' behaves like 'coming_soon'
-- (no sales, no deposits, notify-me) with its own label; moving it back to
-- 'live' notifies everyone who asked.
ALTER TABLE contracts DROP CONSTRAINT IF EXISTS contracts_launch_stage_check;
ALTER TABLE contracts ADD CONSTRAINT contracts_launch_stage_check
  CHECK (launch_stage IN ('live', 'coming_soon', 'calibrating'));

-- gas-price-guatemala-q45: AGN source dark since 2026-11-09.
-- flood-heavy-rain-cdmx, air-quality-contingencia-cdmx: 0 triggers in ~80
--   days on a single-point modeled index; floored stickers return buyers
--   10–30%. Relaunch after recalibration (pricing proposal §4, §7).
-- Fuel Pro is withdrawn in code (lib/contracts/saleGate.ts tierSuspended);
-- fuel Basic stays on sale.
UPDATE contracts
SET launch_stage = 'calibrating'
WHERE slug IN ('gas-price-guatemala-q45', 'flood-heavy-rain-cdmx', 'air-quality-contingencia-cdmx')
  AND launch_stage = 'live';
