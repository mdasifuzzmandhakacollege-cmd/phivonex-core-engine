import { Router, Response } from 'express';
import { requireAuth, requireAdmin, AuthRequest } from '../middleware/authMiddleware';
import { getDb } from '../db/db';
import { getNodeRewardRatePerEpoch } from '../services/economicService';
import {
  getUserCompensationOverview,
  settleMonthlyRankSalaries,
  distributeGlobalProfitPool,
} from '../services/rankCompensationService';

export const unilevelCompensationRouter = Router();
export const adminUnilevelCompensationRouter = Router();

/**
 * GET /api/unilevel/compensation/overview
 * Authenticated endpoint returning current rank salary target, global profit pool share,
 * vesting/maintenance status, next payout period, and historical salary/pool payouts.
 */
unilevelCompensationRouter.get(
  '/overview',
  requireAuth,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const overview = await getUserCompensationOverview(req.user!.id);
      res.status(200).json({
        success: true,
        data: overview,
      });
    } catch (err: any) {
      console.error('[RankCompensationRoutes] Error in GET /overview:', err);
      res.status(err.statusCode || 500).json({
        error: err.code || 'INTERNAL_SERVER_ERROR',
        message: err.message || 'Failed to retrieve compensation overview.',
      });
    }
  }
);

/**
 * POST /api/admin/unilevel/salaries/settle
 * Protected requireAdmin endpoint for idempotent monthly rank salary settlement.
 */
adminUnilevelCompensationRouter.post(
  '/salaries/settle',
  requireAdmin,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const periodKey = String(req.body?.periodKey || '').trim();
      const requireMaintenance =
        typeof req.body?.requireMaintenance === 'boolean'
          ? req.body.requireMaintenance
          : undefined;
      const vestingLockEnabled =
        typeof req.body?.vestingLockEnabled === 'boolean'
          ? req.body.vestingLockEnabled
          : undefined;

      const result = await settleMonthlyRankSalaries(periodKey, {
        actorAdminUserId: req.user?.id || null,
        requireMaintenance,
        vestingLockEnabled,
      });

      res.status(200).json({
        success: true,
        message: `Processed monthly rank salaries for ${result.periodKey}: ${result.newlySettledCount} settled, ${result.newlyLockedCount} locked, ${result.skippedDuplicateCount} duplicates skipped.`,
        data: result,
      });
    } catch (err: any) {
      console.error('[RankCompensationRoutes] Error in POST /salaries/settle:', err);
      res.status(err.statusCode || 500).json({
        error: err.code || 'INTERNAL_SERVER_ERROR',
        message: err.message || 'Failed to settle monthly rank salaries.',
      });
    }
  }
);

/**
 * POST /api/admin/unilevel/global-pool/distribute
 * Protected requireAdmin endpoint for idempotent global profit pool distribution.
 */
adminUnilevelCompensationRouter.post(
  '/global-pool/distribute',
  requireAdmin,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const periodKey = String(req.body?.periodKey || '').trim();
      const sourceProfitUsd = req.body?.sourceProfitUsd;

      const result = await distributeGlobalProfitPool(periodKey, sourceProfitUsd, {
        actorAdminUserId: req.user?.id || null,
      });

      res.status(200).json({
        success: true,
        message: result.alreadyDistributed
          ? `Global Profit Pool for ${result.periodKey} was already distributed (idempotent skip).`
          : `Distributed $${result.distributedAmountUsd} across ${result.newlyCreditedCount} qualifying rank holders for ${result.periodKey}.`,
        data: result,
      });
    } catch (err: any) {
      console.error('[RankCompensationRoutes] Error in POST /global-pool/distribute:', err);
      res.status(err.statusCode || 500).json({
        error: err.code || 'INTERNAL_SERVER_ERROR',
        message: err.message || 'Failed to distribute global profit pool.',
      });
    }
  }
);

/**
 * GET /api/admin/unilevel/cutover-audit
 * Protected requireAdmin read-only visibility endpoint for Marketing Plan v2.0:
 * - Cohort segregation (`PRODUCTION` vs `SYNTHETIC_TEST`) with optional `?cohort=` filter
 * - Immutable config snapshot history (`marketing_plan_config_snapshots`)
 * - Monthly salary payouts & global profit pool distributions
 * - Live `NODE_REWARD_RATE_PER_EPOCH` value (read-only, never silently overwritten)
 * - `unilevel_yield_events` processing status breakdown
 * - Latest `BMS-X8KSKS` audit status note
 */
adminUnilevelCompensationRouter.get(
  '/cutover-audit',
  requireAdmin,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const db = await getDb();
      const rawCohort = String(req.query.cohort || 'ALL').trim().toUpperCase();
      const cohortFilter =
        rawCohort === 'PRODUCTION' || rawCohort === 'SYNTHETIC_TEST' ? rawCohort : 'ALL';

      const cohortCountsRes = await db.query<{
        cohort_tag: string;
        is_synthetic_test: boolean;
        cnt: number;
      }>(`
        SELECT cohort_tag, is_synthetic_test, COUNT(*)::int AS cnt
        FROM users
        GROUP BY cohort_tag, is_synthetic_test
        ORDER BY cohort_tag ASC
      `);

      const rankDistSql =
        cohortFilter === 'ALL'
          ? `
            SELECT ur.current_rank_level, ur.current_rank_code, COUNT(*)::int AS cnt
            FROM user_unilevel_ranks ur
            INNER JOIN users u ON u.id = ur.user_id
            GROUP BY ur.current_rank_level, ur.current_rank_code
            ORDER BY ur.current_rank_level ASC
          `
          : `
            SELECT ur.current_rank_level, ur.current_rank_code, COUNT(*)::int AS cnt
            FROM user_unilevel_ranks ur
            INNER JOIN users u ON u.id = ur.user_id
            WHERE u.cohort_tag = $1
            GROUP BY ur.current_rank_level, ur.current_rank_code
            ORDER BY ur.current_rank_level ASC
          `;
      const rankDistRes =
        cohortFilter === 'ALL'
          ? await db.query(rankDistSql)
          : await db.query(rankDistSql, [cohortFilter]);

      const snapshotsRes = await db.query(`
        SELECT id, config_type, config_version, effective_from, payload, changed_by_user_id, created_at
        FROM marketing_plan_config_snapshots
        ORDER BY created_at DESC
        LIMIT 25
      `);

      const salarySummaryRes = await db.query(`
        SELECT
          status,
          COUNT(*)::int AS cnt,
          ROUND(COALESCE(SUM(salary_amount_usd), 0), 8)::text AS total_usd
        FROM monthly_salary_payouts
        GROUP BY status
        ORDER BY status ASC
      `);

      const poolDistRes = await db.query(`
        SELECT
          id, period_key,
          ROUND(pool_pct_total, 6)::text AS pool_pct_total,
          ROUND(source_profit_usd, 8)::text AS source_profit_usd,
          ROUND(pool_amount_usd, 8)::text AS pool_amount_usd,
          ROUND(distributed_amount_usd, 8)::text AS distributed_amount_usd,
          ROUND(unallocated_amount_usd, 8)::text AS unallocated_amount_usd,
          qualifying_holders_count, status, created_at
        FROM global_pool_distributions
        ORDER BY created_at DESC
        LIMIT 24
      `);

      const yieldEventsRes = await db.query(`
        SELECT processing_status, COUNT(*)::int AS cnt
        FROM unilevel_yield_events
        GROUP BY processing_status
        ORDER BY processing_status ASC
      `);

      const bmsAuditRes = await db.query(`
        SELECT action_type, severity, payload, created_at
        FROM security_audit_logs
        WHERE action_type = 'LEGACY_BMS_CUTOVER_AUDIT_NOTE'
           OR payload::text LIKE '%BMS-X8KSKS%'
        ORDER BY created_at DESC
        LIMIT 5
      `);

      const nodeRewardRatePerEpoch = await getNodeRewardRatePerEpoch();

      res.status(200).json({
        success: true,
        data: {
          cohortFilter,
          cohortCounts: cohortCountsRes.rows,
          rankDistribution: rankDistRes.rows,
          nodeRewardRatePerEpoch: {
            key: 'NODE_REWARD_RATE_PER_EPOCH',
            liveValue: nodeRewardRatePerEpoch,
            readOnlyStatus: 'PRESERVED_NO_OVERWRITE',
          },
          binaryMatchingEnabled: false,
          binaryMatchingUsd: '0.00000000',
          configSnapshots: snapshotsRes.rows,
          monthlySalarySummary: salarySummaryRes.rows,
          globalPoolDistributions: poolDistRes.rows,
          unilevelYieldEventsSummary: yieldEventsRes.rows,
          legacyBmsAuditNotes: bmsAuditRes.rows,
        },
      });
    } catch (err: any) {
      console.error('[RankCompensationRoutes] Error in GET /cutover-audit:', err);
      res.status(err.statusCode || 500).json({
        error: err.code || 'INTERNAL_SERVER_ERROR',
        message: err.message || 'Failed to retrieve v2.0 cutover audit summary.',
      });
    }
  }
);
