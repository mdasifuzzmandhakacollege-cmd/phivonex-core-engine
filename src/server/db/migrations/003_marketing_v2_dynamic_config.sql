-- ============================================================================
-- PHIVONEX Marketing Plan v2.0 — TASK-V2-01
-- Additive, Idempotent Config Versioning, Poison-Event Safety & Dynamic Rank Bounds
-- ============================================================================

-- 1. Config Versioning columns on unilevel_generation_configs
ALTER TABLE unilevel_generation_configs
  ADD COLUMN IF NOT EXISTS config_version INT NOT NULL DEFAULT 1;

ALTER TABLE unilevel_generation_configs
  ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 2. Config Versioning columns on unilevel_leadership_ranks
ALTER TABLE unilevel_leadership_ranks
  ADD COLUMN IF NOT EXISTS config_version INT NOT NULL DEFAULT 1;

ALTER TABLE unilevel_leadership_ranks
  ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 3. Immutable Audit / Snapshot History Table
CREATE TABLE IF NOT EXISTS marketing_plan_config_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  config_type VARCHAR(48) NOT NULL CHECK (config_type IN ('GENERATION_CONFIG', 'LEADERSHIP_RANK', 'ECONOMIC_PARAM')),
  config_version INT NOT NULL CHECK (config_version >= 1),
  effective_from TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  changed_by_user_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mpcs_type_version
  ON marketing_plan_config_snapshots (config_type, config_version DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mpcs_effective_from
  ON marketing_plan_config_snapshots (effective_from DESC);

-- 4. Harden unilevel_yield_events against infinite PENDING retries
ALTER TABLE unilevel_yield_events
  ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;

ALTER TABLE unilevel_yield_events
  ADD COLUMN IF NOT EXISTS last_error_message TEXT NULL;

ALTER TABLE unilevel_yield_events
  ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ NULL;

ALTER TABLE unilevel_yield_events
  DROP CONSTRAINT IF EXISTS unilevel_yield_events_processing_status_check;

ALTER TABLE unilevel_yield_events
  ADD CONSTRAINT unilevel_yield_events_processing_status_check
  CHECK (processing_status IN ('PENDING', 'PROCESSED', 'SKIPPED', 'FAILED'));

-- 5. Remove hardcoded rank 0..6 ceilings (allow dynamic rank_level >= 0)
ALTER TABLE unilevel_leadership_ranks
  DROP CONSTRAINT IF EXISTS chk_ulr_rank_level;

ALTER TABLE unilevel_leadership_ranks
  ADD CONSTRAINT chk_ulr_rank_level CHECK (rank_level >= 0);

ALTER TABLE unilevel_rank_milestone_payouts
  DROP CONSTRAINT IF EXISTS chk_urmp_rank_level;

ALTER TABLE unilevel_rank_milestone_payouts
  ADD CONSTRAINT chk_urmp_rank_level CHECK (rank_level >= 0);
