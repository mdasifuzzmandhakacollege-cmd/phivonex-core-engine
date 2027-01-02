-- TASK-V2-05: Monthly Salary & 10% Global Profit Pool Engine
-- Strictly additive, idempotent PostgreSQL migration.
-- Does NOT delete, truncate, or modify any existing user balances, wallets, settled payouts, or ledger entries.

CREATE TABLE IF NOT EXISTS monthly_salary_payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  period_key VARCHAR(16) NOT NULL,
  rank_level INT NOT NULL CHECK (rank_level >= 1),
  rank_code VARCHAR(64) NOT NULL,
  salary_amount_usd NUMERIC(20,8) NOT NULL CHECK (salary_amount_usd >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'SETTLED' CHECK (status IN ('VESTING_LOCKED', 'SETTLED', 'REVERSED')),
  maintenance_met BOOLEAN NOT NULL DEFAULT TRUE,
  ledger_entry_id UUID NULL REFERENCES financial_ledger_entries(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_monthly_salary_user_period UNIQUE (user_id, period_key)
);

CREATE INDEX IF NOT EXISTS idx_msp_user_created
  ON monthly_salary_payouts (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_msp_period_key
  ON monthly_salary_payouts (period_key);

CREATE TABLE IF NOT EXISTS global_pool_distributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  period_key VARCHAR(16) NOT NULL,
  pool_pct_total NUMERIC(10,6) NOT NULL CHECK (pool_pct_total >= 0 AND pool_pct_total <= 100),
  source_profit_usd NUMERIC(20,8) NOT NULL CHECK (source_profit_usd >= 0),
  pool_amount_usd NUMERIC(20,8) NOT NULL CHECK (pool_amount_usd >= 0),
  distributed_amount_usd NUMERIC(20,8) NOT NULL DEFAULT 0 CHECK (distributed_amount_usd >= 0),
  unallocated_amount_usd NUMERIC(20,8) NOT NULL DEFAULT 0 CHECK (unallocated_amount_usd >= 0),
  qualifying_holders_count INT NOT NULL DEFAULT 0 CHECK (qualifying_holders_count >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'SETTLED' CHECK (status IN ('PENDING', 'SETTLED', 'REVERSED')),
  created_by_admin_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_global_pool_period UNIQUE (period_key)
);

CREATE INDEX IF NOT EXISTS idx_gpd_period_key
  ON global_pool_distributions (period_key);

CREATE TABLE IF NOT EXISTS global_pool_payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  distribution_id UUID NOT NULL REFERENCES global_pool_distributions(id),
  user_id UUID NOT NULL REFERENCES users(id),
  rank_level INT NOT NULL CHECK (rank_level >= 0),
  rank_code VARCHAR(64) NOT NULL,
  rank_pool_share_pct NUMERIC(10,6) NOT NULL CHECK (rank_pool_share_pct >= 0),
  allocation_weight_pct NUMERIC(10,6) NOT NULL CHECK (allocation_weight_pct >= 0),
  payout_amount_usd NUMERIC(20,8) NOT NULL CHECK (payout_amount_usd >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'SETTLED' CHECK (status IN ('VESTING_LOCKED', 'SETTLED', 'REVERSED')),
  ledger_entry_id UUID NULL REFERENCES financial_ledger_entries(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_global_pool_payout_dist_user UNIQUE (distribution_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_gpp_user_created
  ON global_pool_payouts (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gpp_distribution_id
  ON global_pool_payouts (distribution_id);

-- Admin-configurable compensation policy defaults (ON CONFLICT DO NOTHING preserves Admin edits)
INSERT INTO unilevel_master_configs (config_key, config_value, description, updated_by_admin_id, updated_at)
VALUES
  (
    'global_profit_pool_cap_pct',
    10.00000000,
    'Maximum total % of eligible company profit allocated across rank global profit pool tiers (TASK-V2-05)',
    NULL,
    NOW()
  ),
  (
    'monthly_salary_require_maintenance',
    0.00000000,
    '0 = no personal maintenance check for monthly rank salary, 1 = require active qualifying stake >= rank minimum',
    NULL,
    NOW()
  ),
  (
    'monthly_salary_vesting_lock_enabled',
    0.00000000,
    '0 = settle monthly rank salaries immediately to Main USDT Wallet, 1 = record as VESTING_LOCKED',
    NULL,
    NOW()
  )
ON CONFLICT (config_key) DO NOTHING;
