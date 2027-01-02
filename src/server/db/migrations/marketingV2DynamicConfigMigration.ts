import { DatabaseClient } from '../db';

/**
 * TASK-V2-01: Dynamic Config Versioning & Zero-Hardcode Foundation
 *
 * Strictly additive, idempotent migration safe to execute repeatedly on both
 * Cloud SQL PostgreSQL and embedded PGlite:
 * 1. Adds `config_version` and `effective_from` to `unilevel_generation_configs`
 *    and `unilevel_leadership_ranks`.
 * 2. Creates immutable `marketing_plan_config_snapshots` table.
 * 3. Expands `unilevel_yield_events.processing_status` to allow `'FAILED'` and
 *    adds `retry_count`, `last_error_message`, and `failed_at`.
 * 4. Drops the restrictive `0..6` rank ceiling CHECK constraints on
 *    `unilevel_leadership_ranks` and `unilevel_rank_milestone_payouts`,
 *    replacing them with `rank_level >= 0`.
 *
 * Does NOT delete, truncate, or modify any existing user balances, wallets,
 * settled payouts, or ledger entries.
 */
export async function ensureMarketingV2DynamicConfigSchema(
  client: DatabaseClient
): Promise<void> {
  // 1. Config Versioning columns on unilevel_generation_configs
  await client.exec(`
    ALTER TABLE unilevel_generation_configs
      ADD COLUMN IF NOT EXISTS config_version INT NOT NULL DEFAULT 1;

    ALTER TABLE unilevel_generation_configs
      ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);

  // 2. Config Versioning columns on unilevel_leadership_ranks
  await client.exec(`
    ALTER TABLE unilevel_leadership_ranks
      ADD COLUMN IF NOT EXISTS config_version INT NOT NULL DEFAULT 1;

    ALTER TABLE unilevel_leadership_ranks
      ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);

  // 3. Immutable Audit / Snapshot History Table
  await client.exec(`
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
  `);

  // 4. Harden unilevel_yield_events against infinite PENDING retries
  await client.exec(`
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
  `);

  // 5. Remove hardcoded rank 0..6 ceilings (allow dynamic rank_level >= 0)
  await client.exec(`
    ALTER TABLE unilevel_leadership_ranks
      DROP CONSTRAINT IF EXISTS chk_ulr_rank_level;

    ALTER TABLE unilevel_leadership_ranks
      ADD CONSTRAINT chk_ulr_rank_level CHECK (rank_level >= 0);

    ALTER TABLE unilevel_rank_milestone_payouts
      DROP CONSTRAINT IF EXISTS chk_urmp_rank_level;

    ALTER TABLE unilevel_rank_milestone_payouts
      ADD CONSTRAINT chk_urmp_rank_level CHECK (rank_level >= 0);
  `);

  // 6. One-time idempotent application of Marketing Plan v2.0 16-Generation Unlock Matrix (TASK-V2-03)
  await applyMarketingV2GenerationMatrixOnce(client);

  // 7. Additive Hybrid Binary 2-Leg Rank columns & one-time v2.0 rank defaults (TASK-V2-04)
  await ensureMarketingV2BinaryRankSchema(client);
  await applyMarketingV2BinaryRanksOnce(client);

  // 8. Additive Monthly Salary & 10% Global Profit Pool tables & config defaults (TASK-V2-05)
  await ensureMarketingV2SalaryAndPoolSchema(client);

  // 9. Additive non-destructive test cohort tagging & cutover visibility columns (TASK-V2-08)
  await ensureMarketingV2CohortAuditSchema(client);
}

/**
 * TASK-V2-08: Non-destructive test cohort segregation columns & idempotent tagging.
 * Never deletes rows or modifies balances/ledger entries.
 */
export async function ensureMarketingV2CohortAuditSchema(
  client: DatabaseClient
): Promise<{ newlyTaggedCount: number }> {
  await client.exec(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS is_synthetic_test BOOLEAN NOT NULL DEFAULT FALSE;

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS cohort_tag VARCHAR(32) NOT NULL DEFAULT 'PRODUCTION';

    CREATE INDEX IF NOT EXISTS idx_users_cohort_tag
      ON users (cohort_tag, is_synthetic_test);
  `);

  const upd = await client.query(`
    UPDATE users
    SET
      is_synthetic_test = TRUE,
      cohort_tag = 'SYNTHETIC_TEST'
    WHERE is_synthetic_test = FALSE
      AND (
        LOWER(email) LIKE '%@phivonex.test%'
        OR LOWER(email) LIKE '%@test.%'
        OR LOWER(email) LIKE '%@example.com%'
        OR LOWER(email) LIKE '%@rollback.local%'
      )
  `);

  return { newlyTaggedCount: upd.rowCount ?? 0 };
}

/**
 * TASK-V2-05: Idempotent additive schema for Monthly Salary & Global Profit Pool Engine.
 * Safe to execute repeatedly on both Cloud SQL PostgreSQL and embedded PGlite.
 */
export async function ensureMarketingV2SalaryAndPoolSchema(
  client: DatabaseClient
): Promise<void> {
  await client.exec(`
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
  `);
}

export async function ensureMarketingV2BinaryRankSchema(
  client: DatabaseClient
): Promise<void> {
  await client.exec(`
    ALTER TABLE unilevel_leadership_ranks
      ADD COLUMN IF NOT EXISTS required_left_leg_usd NUMERIC(20,8) NOT NULL DEFAULT 0;

    ALTER TABLE unilevel_leadership_ranks
      ADD COLUMN IF NOT EXISTS required_right_leg_usd NUMERIC(20,8) NOT NULL DEFAULT 0;

    ALTER TABLE unilevel_leadership_ranks
      ADD COLUMN IF NOT EXISTS monthly_salary_usd NUMERIC(20,8) NOT NULL DEFAULT 0;

    ALTER TABLE unilevel_leadership_ranks
      ADD COLUMN IF NOT EXISTS global_pool_share_pct NUMERIC(10,6) NOT NULL DEFAULT 0;
  `);
}

export const MARKETING_V2_BINARY_RANKS = [
  {
    rankLevel: 0,
    rankCode: 'INITIATE_MEMBER',
    rankName: 'Initiate Member',
    requiredPersonalUsd: '0.00000000',
    requiredLeftLegUsd: '0.00000000',
    requiredRightLegUsd: '0.00000000',
    milestoneBonusUsd: '0.00000000',
    monthlySalaryUsd: '0.00000000',
    globalPoolSharePct: '0.000000',
    rewardDescription: 'Base Operator Status',
  },
  {
    rankLevel: 1,
    rankCode: 'QUANTUM_ARCHITECT',
    rankName: 'Quantum Builder',
    requiredPersonalUsd: '500.00000000',
    requiredLeftLegUsd: '5000.00000000',
    requiredRightLegUsd: '5000.00000000',
    milestoneBonusUsd: '250.00000000',
    monthlySalaryUsd: '100.00000000',
    globalPoolSharePct: '0.000000',
    rewardDescription: '$250 Milestone • $100/mo Salary',
  },
  {
    rankLevel: 2,
    rankCode: 'APEX_STRATEGIST',
    rankName: 'Apex Strategist',
    requiredPersonalUsd: '1000.00000000',
    requiredLeftLegUsd: '15000.00000000',
    requiredRightLegUsd: '15000.00000000',
    milestoneBonusUsd: '750.00000000',
    monthlySalaryUsd: '300.00000000',
    globalPoolSharePct: '1.000000',
    rewardDescription: '$750 Milestone • $300/mo Salary • 1.0% Pool',
  },
  {
    rankLevel: 3,
    rankCode: 'VANGUARD_COMMANDER',
    rankName: 'Vanguard Commander',
    requiredPersonalUsd: '2000.00000000',
    requiredLeftLegUsd: '50000.00000000',
    requiredRightLegUsd: '50000.00000000',
    milestoneBonusUsd: '2500.00000000',
    monthlySalaryUsd: '800.00000000',
    globalPoolSharePct: '1.500000',
    rewardDescription: '$2,500 Milestone • $800/mo Salary • 1.5% Pool',
  },
  {
    rankLevel: 4,
    rankCode: 'SOVEREIGN_MARSHAL',
    rankName: 'Sovereign Marshal',
    requiredPersonalUsd: '3500.00000000',
    requiredLeftLegUsd: '150000.00000000',
    requiredRightLegUsd: '150000.00000000',
    milestoneBonusUsd: '7500.00000000',
    monthlySalaryUsd: '2000.00000000',
    globalPoolSharePct: '2.000000',
    rewardDescription: '$7,500 Milestone • $2,000/mo Salary • 2.0% Pool',
  },
  {
    rankLevel: 5,
    rankCode: 'GLOBAL_AMBASSADOR',
    rankName: 'Global Ambassador',
    requiredPersonalUsd: '5000.00000000',
    requiredLeftLegUsd: '500000.00000000',
    requiredRightLegUsd: '500000.00000000',
    milestoneBonusUsd: '25000.00000000',
    monthlySalaryUsd: '5000.00000000',
    globalPoolSharePct: '2.500000',
    rewardDescription: '$25,000 Milestone • $5,000/mo Salary • 2.5% Pool',
  },
  {
    rankLevel: 6,
    rankCode: 'TITAN_APEX_SOVEREIGN',
    rankName: 'Titan Apex Sovereign',
    requiredPersonalUsd: '10000.00000000',
    requiredLeftLegUsd: '1500000.00000000',
    requiredRightLegUsd: '1500000.00000000',
    milestoneBonusUsd: '100000.00000000',
    monthlySalaryUsd: '12000.00000000',
    globalPoolSharePct: '3.000000',
    rewardDescription: '$100,000 Milestone • $12,000/mo Salary • 3.0% Pool',
  },
] as const;

const V2_BINARY_RANKS_MARKER_KEY = 'marketing_v2_binary_2leg_ranks_applied';

export async function applyMarketingV2BinaryRanksOnce(
  client: DatabaseClient
): Promise<{ applied: boolean; snapshotId: string | null; configVersion: number | null }> {
  const markerRes = await client
    .query<{ config_value: string }>(
      `SELECT config_value::text FROM unilevel_master_configs WHERE config_key = $1 LIMIT 1`,
      [V2_BINARY_RANKS_MARKER_KEY]
    )
    .catch(() => ({ rows: [] as Array<{ config_value: string }> }));

  if (markerRes.rows.length > 0 && Number(markerRes.rows[0].config_value) >= 1) {
    return { applied: false, snapshotId: null, configVersion: null };
  }

  return client.transaction(async (trx) => {
    const lockMarker = await trx.query<{ config_value: string }>(
      `SELECT config_value::text FROM unilevel_master_configs WHERE config_key = $1 FOR UPDATE`,
      [V2_BINARY_RANKS_MARKER_KEY]
    );
    if (lockMarker.rows.length > 0 && Number(lockMarker.rows[0].config_value) >= 1) {
      return { applied: false, snapshotId: null, configVersion: null };
    }

    const beforeRes = await trx.query(
      `
      SELECT
        rank_level, rank_code, rank_name,
        ROUND(required_personal_volume_usd, 8)::text AS required_personal_volume_usd,
        ROUND(required_team_volume_usd, 8)::text AS required_team_volume_usd,
        ROUND(required_left_leg_usd, 8)::text AS required_left_leg_usd,
        ROUND(required_right_leg_usd, 8)::text AS required_right_leg_usd,
        ROUND(milestone_bonus_usd, 8)::text AS milestone_bonus_usd,
        ROUND(monthly_salary_usd, 8)::text AS monthly_salary_usd,
        ROUND(global_pool_share_pct, 6)::text AS global_pool_share_pct,
        config_version
      FROM unilevel_leadership_ranks
      ORDER BY rank_level ASC
      FOR UPDATE
      `
    );

    const effectiveFromRes = await trx.query<{ ts: string }>(`SELECT NOW()::text AS ts`);
    const effectiveFromIso = new Date(effectiveFromRes.rows[0].ts).toISOString();

    for (const r of MARKETING_V2_BINARY_RANKS) {
      const combinedTeamVol = (
        Number(r.requiredLeftLegUsd) + Number(r.requiredRightLegUsd)
      ).toFixed(8);

      await trx.query(
        `
        INSERT INTO unilevel_leadership_ranks (
          id, rank_level, rank_code, rank_name,
          required_personal_volume_usd, required_team_volume_usd,
          required_left_leg_usd, required_right_leg_usd,
          max_single_leg_cap_pct, required_direct_active_legs,
          required_sub_rank_code, required_sub_rank_legs,
          milestone_bonus_usd, monthly_salary_usd, global_pool_share_pct,
          reward_description, is_active, config_version, effective_from, updated_at
        ) VALUES (
          gen_random_uuid(), $1, $2, $3,
          $4::numeric(20,8), $5::numeric(20,8),
          $6::numeric(20,8), $7::numeric(20,8),
          50.00000000, 0,
          NULL, 0,
          $8::numeric(20,8), $9::numeric(20,8), $10::numeric(10,6),
          $11, TRUE, 2, $12::timestamptz, NOW()
        )
        ON CONFLICT (rank_level) DO UPDATE SET
          rank_name = EXCLUDED.rank_name,
          required_personal_volume_usd = EXCLUDED.required_personal_volume_usd,
          required_team_volume_usd = EXCLUDED.required_team_volume_usd,
          required_left_leg_usd = EXCLUDED.required_left_leg_usd,
          required_right_leg_usd = EXCLUDED.required_right_leg_usd,
          max_single_leg_cap_pct = EXCLUDED.max_single_leg_cap_pct,
          required_direct_active_legs = 0,
          required_sub_rank_code = NULL,
          required_sub_rank_legs = 0,
          milestone_bonus_usd = EXCLUDED.milestone_bonus_usd,
          monthly_salary_usd = EXCLUDED.monthly_salary_usd,
          global_pool_share_pct = EXCLUDED.global_pool_share_pct,
          reward_description = EXCLUDED.reward_description,
          is_active = TRUE,
          config_version = COALESCE(unilevel_leadership_ranks.config_version, 1) + 1,
          effective_from = EXCLUDED.effective_from,
          updated_at = NOW()
        `,
        [
          r.rankLevel,
          r.rankCode,
          r.rankName,
          r.requiredPersonalUsd,
          combinedTeamVol,
          r.requiredLeftLegUsd,
          r.requiredRightLegUsd,
          r.milestoneBonusUsd,
          r.monthlySalaryUsd,
          r.globalPoolSharePct,
          r.rewardDescription,
          effectiveFromIso,
        ]
      );
    }

    const afterRes = await trx.query<{
      rank_level: number;
      rank_code: string;
      rank_name: string;
      required_personal_volume_usd: string;
      required_left_leg_usd: string;
      required_right_leg_usd: string;
      milestone_bonus_usd: string;
      monthly_salary_usd: string;
      global_pool_share_pct: string;
      config_version: number;
    }>(
      `
      SELECT
        rank_level, rank_code, rank_name,
        ROUND(required_personal_volume_usd, 8)::text AS required_personal_volume_usd,
        ROUND(required_left_leg_usd, 8)::text AS required_left_leg_usd,
        ROUND(required_right_leg_usd, 8)::text AS required_right_leg_usd,
        ROUND(milestone_bonus_usd, 8)::text AS milestone_bonus_usd,
        ROUND(monthly_salary_usd, 8)::text AS monthly_salary_usd,
        ROUND(global_pool_share_pct, 6)::text AS global_pool_share_pct,
        config_version
      FROM unilevel_leadership_ranks
      ORDER BY rank_level ASC
      `
    );

    const maxConfigVersion = afterRes.rows.reduce(
      (max, r) => Math.max(max, Number(r.config_version || 1)),
      2
    );

    const snapRes = await trx.query<{ id: string }>(
      `
      INSERT INTO marketing_plan_config_snapshots (
        config_type, config_version, effective_from, payload, changed_by_user_id, created_at
      ) VALUES ('LEADERSHIP_RANK', $1, $2::timestamptz, $3::jsonb, NULL, NOW())
      RETURNING id
      `,
      [
        maxConfigVersion,
        effectiveFromIso,
        JSON.stringify({
          task: 'TASK-V2-04',
          modelVersion: 'v2.0-hybrid-binary-2leg-no-matching',
          binaryMatchingEnabled: false,
          before: beforeRes.rows,
          after: afterRes.rows,
        }),
      ]
    );
    const snapshotId = snapRes.rows[0]?.id || null;

    await trx.query(
      `
      INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
      VALUES ($1, NULL, 'APPLY_MARKETING_V2_BINARY_2LEG_RANKS', 'WARN', $2::jsonb, NOW())
      `,
      [
        `task_v2_04_${Date.now()}`,
        JSON.stringify({
          task: 'TASK-V2-04',
          configVersion: maxConfigVersion,
          effectiveFrom: effectiveFromIso,
          snapshotId,
          ranksUpdated: afterRes.rows.length,
          binaryMatchingEnabled: false,
        }),
      ]
    );

    await trx.query(
      `
      INSERT INTO unilevel_master_configs (config_key, config_value, description, updated_by_admin_id, updated_at)
      VALUES ($1, 1.00000000, 'One-time Marketing Plan v2.0 hybrid binary 2-leg rank defaults applied (TASK-V2-04)', NULL, NOW())
      ON CONFLICT (config_key) DO NOTHING
      `,
      [V2_BINARY_RANKS_MARKER_KEY]
    );

    return { applied: true, snapshotId, configVersion: maxConfigVersion };
  });
}

export const MARKETING_V2_GENERATION_MATRIX = [
  { level: 1, commissionPct: '10.00000000', minPersonalUsd: '200.00000000', minDirects: 1 },
  { level: 2, commissionPct: '6.00000000', minPersonalUsd: '200.00000000', minDirects: 2 },
  { level: 3, commissionPct: '4.00000000', minPersonalUsd: '300.00000000', minDirects: 3 },
  { level: 4, commissionPct: '3.00000000', minPersonalUsd: '400.00000000', minDirects: 4 },
  { level: 5, commissionPct: '2.50000000', minPersonalUsd: '500.00000000', minDirects: 5 },
  { level: 6, commissionPct: '2.00000000', minPersonalUsd: '600.00000000', minDirects: 6 },
  { level: 7, commissionPct: '2.00000000', minPersonalUsd: '600.00000000', minDirects: 7 },
  { level: 8, commissionPct: '1.50000000', minPersonalUsd: '800.00000000', minDirects: 8 },
  { level: 9, commissionPct: '1.50000000', minPersonalUsd: '800.00000000', minDirects: 9 },
  { level: 10, commissionPct: '1.50000000', minPersonalUsd: '800.00000000', minDirects: 10 },
  { level: 11, commissionPct: '1.00000000', minPersonalUsd: '1000.00000000', minDirects: 10 },
  { level: 12, commissionPct: '1.00000000', minPersonalUsd: '1000.00000000', minDirects: 10 },
  { level: 13, commissionPct: '1.00000000', minPersonalUsd: '1000.00000000', minDirects: 10 },
  { level: 14, commissionPct: '1.00000000', minPersonalUsd: '1000.00000000', minDirects: 10 },
  { level: 15, commissionPct: '1.00000000', minPersonalUsd: '1000.00000000', minDirects: 10 },
  { level: 16, commissionPct: '1.00000000', minPersonalUsd: '1000.00000000', minDirects: 10 },
] as const;

const V2_GEN16_MARKER_KEY = 'marketing_v2_gen16_matrix_applied';

export async function applyMarketingV2GenerationMatrixOnce(
  client: DatabaseClient
): Promise<{ applied: boolean; snapshotId: string | null; configVersion: number | null; totalCommissionPct: string }> {
  // Check idempotency marker first so live Admin edits are NEVER overwritten after initial v2 rollout
  const markerRes = await client
    .query<{ config_value: string }>(
      `SELECT config_value::text FROM unilevel_master_configs WHERE config_key = $1 LIMIT 1`,
      [V2_GEN16_MARKER_KEY]
    )
    .catch(() => ({ rows: [] as Array<{ config_value: string }> }));

  if (markerRes.rows.length > 0 && Number(markerRes.rows[0].config_value) >= 1) {
    const sumRes = await client.query<{ active_sum: string }>(
      `SELECT ROUND(COALESCE(SUM(commission_pct), 0), 8)::text AS active_sum FROM unilevel_generation_configs WHERE is_active = TRUE`
    );
    return {
      applied: false,
      snapshotId: null,
      configVersion: null,
      totalCommissionPct: sumRes.rows[0]?.active_sum || '0.00000000',
    };
  }

  return client.transaction(async (trx) => {
    // Re-check marker inside transaction
    const lockMarker = await trx.query<{ config_value: string }>(
      `SELECT config_value::text FROM unilevel_master_configs WHERE config_key = $1 FOR UPDATE`,
      [V2_GEN16_MARKER_KEY]
    );
    if (lockMarker.rows.length > 0 && Number(lockMarker.rows[0].config_value) >= 1) {
      const sumRes = await trx.query<{ active_sum: string }>(
        `SELECT ROUND(COALESCE(SUM(commission_pct), 0), 8)::text AS active_sum FROM unilevel_generation_configs WHERE is_active = TRUE`
      );
      return {
        applied: false,
        snapshotId: null,
        configVersion: null,
        totalCommissionPct: sumRes.rows[0]?.active_sum || '0.00000000',
      };
    }

    const beforeRes = await trx.query(
      `
      SELECT
        generation_level,
        ROUND(commission_pct, 8)::text AS commission_pct,
        ROUND(required_personal_active_usd, 8)::text AS required_personal_active_usd,
        required_direct_active_referrals,
        is_active,
        config_version,
        effective_from
      FROM unilevel_generation_configs
      ORDER BY generation_level ASC
      FOR UPDATE
      `
    );

    const effectiveFromRes = await trx.query<{ ts: string }>(`SELECT NOW()::text AS ts`);
    const effectiveFromIso = new Date(effectiveFromRes.rows[0].ts).toISOString();

    for (const row of MARKETING_V2_GENERATION_MATRIX) {
      await trx.query(
        `
        INSERT INTO unilevel_generation_configs (
          generation_level,
          commission_pct,
          required_personal_active_usd,
          required_direct_active_referrals,
          is_active,
          config_version,
          effective_from,
          updated_at
        ) VALUES ($1, $2::numeric(20,8), $3::numeric(20,8), $4, TRUE, 2, $5::timestamptz, NOW())
        ON CONFLICT (generation_level) DO UPDATE SET
          commission_pct = EXCLUDED.commission_pct,
          required_personal_active_usd = EXCLUDED.required_personal_active_usd,
          required_direct_active_referrals = EXCLUDED.required_direct_active_referrals,
          is_active = TRUE,
          config_version = COALESCE(unilevel_generation_configs.config_version, 1) + 1,
          effective_from = EXCLUDED.effective_from,
          updated_at = NOW()
        `,
        [row.level, row.commissionPct, row.minPersonalUsd, row.minDirects, effectiveFromIso]
      );
    }

    const afterRes = await trx.query<{
      generation_level: number;
      commission_pct: string;
      required_personal_active_usd: string;
      required_direct_active_referrals: number;
      is_active: boolean;
      config_version: number;
      effective_from: string;
    }>(
      `
      SELECT
        generation_level,
        ROUND(commission_pct, 8)::text AS commission_pct,
        ROUND(required_personal_active_usd, 8)::text AS required_personal_active_usd,
        required_direct_active_referrals,
        is_active,
        config_version,
        effective_from
      FROM unilevel_generation_configs
      ORDER BY generation_level ASC
      `
    );

    const sumRes = await trx.query<{ active_sum: string }>(
      `SELECT ROUND(COALESCE(SUM(commission_pct), 0), 8)::text AS active_sum FROM unilevel_generation_configs WHERE is_active = TRUE`
    );
    const activeSum = sumRes.rows[0]?.active_sum || '0.00000000';
    if (activeSum !== '40.00000000') {
      throw new Error(
        `UNILEVEL_CAP_VIOLATION: Expected active 16-generation sum to equal 40.00000000%, got ${activeSum}%.`
      );
    }

    const maxConfigVersion = afterRes.rows.reduce(
      (max, r) => Math.max(max, Number(r.config_version || 1)),
      2
    );

    const snapRes = await trx.query<{ id: string }>(
      `
      INSERT INTO marketing_plan_config_snapshots (
        config_type,
        config_version,
        effective_from,
        payload,
        changed_by_user_id,
        created_at
      ) VALUES ('GENERATION_CONFIG', $1, $2::timestamptz, $3::jsonb, NULL, NOW())
      RETURNING id
      `,
      [
        maxConfigVersion,
        effectiveFromIso,
        JSON.stringify({
          task: 'TASK-V2-03',
          matrixVersion: 'v2.0',
          totalCommissionPct: activeSum,
          before: beforeRes.rows,
          after: afterRes.rows,
        }),
      ]
    );
    const snapshotId = snapRes.rows[0]?.id || null;

    await trx.query(
      `
      INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
      VALUES ($1, NULL, 'APPLY_MARKETING_V2_GEN16_MATRIX', 'WARN', $2::jsonb, NOW())
      `,
      [
        `task_v2_03_${Date.now()}`,
        JSON.stringify({
          task: 'TASK-V2-03',
          configVersion: maxConfigVersion,
          effectiveFrom: effectiveFromIso,
          snapshotId,
          totalCommissionPct: activeSum,
          generationsUpdated: afterRes.rows.length,
        }),
      ]
    );

    await trx.query(
      `
      INSERT INTO unilevel_master_configs (config_key, config_value, description, updated_by_admin_id, updated_at)
      VALUES ($1, 1.00000000, 'One-time Marketing Plan v2.0 16-generation unlock matrix applied (TASK-V2-03)', NULL, NOW())
      ON CONFLICT (config_key) DO NOTHING
      `,
      [V2_GEN16_MARKER_KEY]
    );

    return {
      applied: true,
      snapshotId,
      configVersion: maxConfigVersion,
      totalCommissionPct: activeSum,
    };
  });
}
