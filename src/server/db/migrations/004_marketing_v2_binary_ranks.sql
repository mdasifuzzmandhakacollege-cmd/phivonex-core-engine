-- ============================================================================
-- PHIVONEX Marketing Plan v2.0 — TASK-V2-04
-- Additive Hybrid Binary 2-Leg Rank Columns (No Matching Commission)
-- ============================================================================

ALTER TABLE unilevel_leadership_ranks
  ADD COLUMN IF NOT EXISTS required_left_leg_usd NUMERIC(20,8) NOT NULL DEFAULT 0;

ALTER TABLE unilevel_leadership_ranks
  ADD COLUMN IF NOT EXISTS required_right_leg_usd NUMERIC(20,8) NOT NULL DEFAULT 0;

ALTER TABLE unilevel_leadership_ranks
  ADD COLUMN IF NOT EXISTS monthly_salary_usd NUMERIC(20,8) NOT NULL DEFAULT 0;

ALTER TABLE unilevel_leadership_ranks
  ADD COLUMN IF NOT EXISTS global_pool_share_pct NUMERIC(10,6) NOT NULL DEFAULT 0;
