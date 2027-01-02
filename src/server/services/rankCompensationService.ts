import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { getDb, DatabaseClient, withDistributedAdvisoryLock } from '../db/db';
import { generateLedgerTransactionPublicId } from '../utils/idGenerator';
import {
  parseAmountToScaledBigInt,
  formatScaledBigInt,
} from './tradingPoolService';
import { getUserQualifyingStakeBreakdown } from './qualifyingStakeService';

const SALARY_SETTLEMENT_ADVISORY_LOCK_KEY = 71001005;
const GLOBAL_POOL_ADVISORY_LOCK_KEY = 71001006;

const PERCENT_SCALE = 1_000_000n; // 6 decimal places (NUMERIC(10,6))
const HUNDRED_PERCENT_MICRO = 100n * PERCENT_SCALE; // 100_000_000n

const PERIOD_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

export function normalizeAndValidatePeriodKey(periodKey: string): string {
  const cleaned = String(periodKey || '').trim();
  if (!PERIOD_KEY_REGEX.test(cleaned)) {
    const err: any = new Error(
      `INVALID_PERIOD_KEY: Expected 'YYYY-MM' format (e.g. '2027-01'), received '${cleaned}'.`
    );
    err.code = 'INVALID_PERIOD_KEY';
    err.statusCode = 400;
    throw err;
  }
  return cleaned;
}

function parsePercentToMicroBigInt(raw: string | number): bigint {
  const str = String(raw ?? '0').trim();
  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    throw new Error(`INVALID_PERCENT: '${str}' is not a valid decimal percentage.`);
  }
  const neg = str.startsWith('-');
  const unsigned = neg ? str.slice(1) : str;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const paddedFrac = (fracPart + '000000').slice(0, 6);
  const val = BigInt(intPart) * PERCENT_SCALE + BigInt(paddedFrac);
  return neg ? -val : val;
}

function formatMicroBigIntToPct(val: bigint): string {
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const intPart = abs / PERCENT_SCALE;
  const fracPart = String(abs % PERCENT_SCALE).padStart(6, '0');
  return `${neg ? '-' : ''}${intPart}.${fracPart}`;
}

function computeNextPeriodKey(fromDate: Date = new Date()): string {
  const year = fromDate.getUTCFullYear();
  const month = fromDate.getUTCMonth(); // 0..11
  const next = new Date(Date.UTC(year, month + 1, 1));
  const y = next.getUTCFullYear();
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

async function loadCompensationMasterConfigs(client: DatabaseClient): Promise<{
  globalPoolCapPctMicro: bigint;
  globalPoolCapPct: string;
  requireMaintenance: boolean;
  vestingLockEnabled: boolean;
}> {
  const res = await client.query<{ config_key: string; config_value: string }>(
    `
    SELECT config_key, config_value::text AS config_value
    FROM unilevel_master_configs
    WHERE config_key IN (
      'global_profit_pool_cap_pct',
      'monthly_salary_require_maintenance',
      'monthly_salary_vesting_lock_enabled'
    )
    `
  );
  const map = new Map<string, string>();
  for (const row of res.rows) {
    map.set(row.config_key, row.config_value);
  }

  const rawCap = map.get('global_profit_pool_cap_pct') ?? '10.000000';
  let capMicro = parsePercentToMicroBigInt(rawCap);
  if (capMicro < 0n) capMicro = 0n;
  if (capMicro > HUNDRED_PERCENT_MICRO) capMicro = HUNDRED_PERCENT_MICRO;

  const requireMaintenance = Number(map.get('monthly_salary_require_maintenance') ?? '0') >= 1;
  const vestingLockEnabled = Number(map.get('monthly_salary_vesting_lock_enabled') ?? '0') >= 1;

  return {
    globalPoolCapPctMicro: capMicro,
    globalPoolCapPct: formatMicroBigIntToPct(capMicro),
    requireMaintenance,
    vestingLockEnabled,
  };
}

export interface MonthlySalarySettlementOptions {
  actorAdminUserId?: string | null;
  requireMaintenance?: boolean;
  vestingLockEnabled?: boolean;
}

export interface MonthlySalarySettlementResult {
  periodKey: string;
  requireMaintenance: boolean;
  vestingLockEnabled: boolean;
  eligibleHoldersCount: number;
  newlySettledCount: number;
  newlyLockedCount: number;
  skippedDuplicateCount: number;
  skippedMaintenanceCount: number;
  totalSettledUsd: string;
  totalLockedUsd: string;
  binaryMatchingUsd: '0.00000000';
  settledAt: string;
}

export async function settleMonthlyRankSalariesInTx(
  trx: DatabaseClient,
  rawPeriodKey: string,
  options?: MonthlySalarySettlementOptions
): Promise<MonthlySalarySettlementResult> {
  const periodKey = normalizeAndValidatePeriodKey(rawPeriodKey);
  const cfg = await loadCompensationMasterConfigs(trx);
  const requireMaintenance = options?.requireMaintenance ?? cfg.requireMaintenance;
  const vestingLockEnabled = options?.vestingLockEnabled ?? cfg.vestingLockEnabled;
  const actorAdminUserId = options?.actorAdminUserId ?? null;

  // Dynamic ranks with monthly_salary_usd > 0 from unilevel_leadership_ranks (zero hardcoded tables)
  const rankRes = await trx.query<{
    rank_level: number;
    rank_code: string;
    rank_name: string;
    monthly_salary_usd: string;
    required_personal_volume_usd: string;
  }>(
    `
    SELECT
      rank_level,
      rank_code,
      rank_name,
      ROUND(monthly_salary_usd, 8)::text AS monthly_salary_usd,
      ROUND(required_personal_volume_usd, 8)::text AS required_personal_volume_usd
    FROM unilevel_leadership_ranks
    WHERE is_active = TRUE
      AND rank_level >= 1
      AND monthly_salary_usd > 0
    ORDER BY rank_level ASC
    `
  );

  const rankMap = new Map<
    number,
    {
      rankLevel: number;
      rankCode: string;
      rankName: string;
      salaryScaled: bigint;
      salaryUsd: string;
      requiredPersonalScaled: bigint;
    }
  >();

  for (const r of rankRes.rows) {
    const salaryScaled = parseAmountToScaledBigInt(r.monthly_salary_usd);
    if (salaryScaled > 0n) {
      rankMap.set(Number(r.rank_level), {
        rankLevel: Number(r.rank_level),
        rankCode: r.rank_code,
        rankName: r.rank_name,
        salaryScaled,
        salaryUsd: formatScaledBigInt(salaryScaled),
        requiredPersonalScaled: parseAmountToScaledBigInt(r.required_personal_volume_usd),
      });
    }
  }

  let newlySettledCount = 0;
  let newlyLockedCount = 0;
  let skippedDuplicateCount = 0;
  let skippedMaintenanceCount = 0;
  let totalSettledScaled = 0n;
  let totalLockedScaled = 0n;

  if (rankMap.size > 0) {
    const eligibleLevels = Array.from(rankMap.keys());
    const holdersRes = await trx.query<{
      user_id: string;
      current_rank_level: number;
    }>(
      `
      SELECT ur.user_id, ur.current_rank_level
      FROM user_unilevel_ranks ur
      INNER JOIN users u ON u.id = ur.user_id
      WHERE ur.current_rank_level = ANY($1::int[])
        AND UPPER(u.status) = 'ACTIVE'
      ORDER BY ur.current_rank_level DESC, ur.user_id ASC
      FOR UPDATE OF ur, u
      `,
      [eligibleLevels]
    );

    const eligibleHoldersCount = holdersRes.rows.length;

    for (const holder of holdersRes.rows) {
      const rankCfg = rankMap.get(Number(holder.current_rank_level));
      if (!rankCfg) continue;

      let maintenanceMet = true;
      if (requireMaintenance && rankCfg.requiredPersonalScaled > 0n) {
        const stake = await getUserQualifyingStakeBreakdown(trx, holder.user_id);
        maintenanceMet = stake.qualifyingStakeScaled >= rankCfg.requiredPersonalScaled;
        if (!maintenanceMet) {
          skippedMaintenanceCount++;
          continue;
        }
      }

      const payoutId = uuidv4();
      const targetStatus = vestingLockEnabled ? 'VESTING_LOCKED' : 'SETTLED';

      const insRes = await trx.query<{ id: string }>(
        `
        INSERT INTO monthly_salary_payouts (
          id, user_id, period_key, rank_level, rank_code,
          salary_amount_usd, status, maintenance_met, ledger_entry_id, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6::numeric(20,8), $7, $8, NULL, NOW())
        ON CONFLICT (user_id, period_key) DO NOTHING
        RETURNING id
        `,
        [
          payoutId,
          holder.user_id,
          periodKey,
          rankCfg.rankLevel,
          rankCfg.rankCode,
          rankCfg.salaryUsd,
          targetStatus,
          maintenanceMet,
        ]
      );

      if ((insRes.rowCount ?? 0) === 0) {
        skippedDuplicateCount++;
        continue;
      }

      const finalPayoutId = insRes.rows[0].id;

      if (targetStatus === 'VESTING_LOCKED') {
        newlyLockedCount++;
        totalLockedScaled += rankCfg.salaryScaled;
      } else {
        const ledgerEntryId = uuidv4();
        const publicTxnId = generateLedgerTransactionPublicId();
        const sourceRef = `MONTHLY-SALARY-${periodKey}-R${rankCfg.rankLevel}`;
        const description = `Monthly Leadership Rank Salary (${periodKey} - ${rankCfg.rankName}, Rank ${rankCfg.rankLevel})`;

        const ledgerIns = await trx.query<{ id: string }>(
          `
          INSERT INTO financial_ledger_entries (
            id, public_txn_id, user_id, entry_type, source_type, source_id,
            source_ref, description, amount, currency, status, created_at
          )
          VALUES (
            $1, $2, $3, 'CREDIT', 'LEADERSHIP_RANK_REWARD', $4,
            $5, $6, $7::numeric(20,8), 'USDT', 'SETTLED', NOW()
          )
          ON CONFLICT (source_type, source_id, entry_type) DO NOTHING
          RETURNING id
          `,
          [
            ledgerEntryId,
            publicTxnId,
            holder.user_id,
            finalPayoutId,
            sourceRef,
            description,
            rankCfg.salaryUsd,
          ]
        );

        if ((ledgerIns.rowCount ?? 0) > 0) {
          await trx.query(
            `UPDATE monthly_salary_payouts SET ledger_entry_id = $1 WHERE id = $2`,
            [ledgerIns.rows[0].id, finalPayoutId]
          );
          newlySettledCount++;
          totalSettledScaled += rankCfg.salaryScaled;
        }
      }
    }

    const result: MonthlySalarySettlementResult = {
      periodKey,
      requireMaintenance,
      vestingLockEnabled,
      eligibleHoldersCount,
      newlySettledCount,
      newlyLockedCount,
      skippedDuplicateCount,
      skippedMaintenanceCount,
      totalSettledUsd: formatScaledBigInt(totalSettledScaled),
      totalLockedUsd: formatScaledBigInt(totalLockedScaled),
      binaryMatchingUsd: '0.00000000',
      settledAt: new Date().toISOString(),
    };

    await trx.query(
      `
      INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
      VALUES ($1, $2, 'SETTLE_MONTHLY_RANK_SALARIES', 'INFO', $3::jsonb, NOW())
      `,
      [
        `SALARY-${periodKey}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        actorAdminUserId,
        JSON.stringify(result),
      ]
    );

    return result;
  }

  return {
    periodKey,
    requireMaintenance,
    vestingLockEnabled,
    eligibleHoldersCount: 0,
    newlySettledCount: 0,
    newlyLockedCount: 0,
    skippedDuplicateCount: 0,
    skippedMaintenanceCount: 0,
    totalSettledUsd: '0.00000000',
    totalLockedUsd: '0.00000000',
    binaryMatchingUsd: '0.00000000',
    settledAt: new Date().toISOString(),
  };
}

export async function settleMonthlyRankSalaries(
  periodKey: string,
  options?: MonthlySalarySettlementOptions
): Promise<MonthlySalarySettlementResult> {
  const { acquired, result } = await withDistributedAdvisoryLock(
    SALARY_SETTLEMENT_ADVISORY_LOCK_KEY,
    async () => {
      const db = await getDb();
      return db.transaction(async (trx) =>
        settleMonthlyRankSalariesInTx(trx, periodKey, options)
      );
    }
  );
  if (!acquired || !result) {
    const err: any = new Error(
      'LOCK_CONTENTION: Another monthly rank salary settlement is currently running.'
    );
    err.code = 'LOCK_CONTENTION';
    err.statusCode = 409;
    throw err;
  }
  return result;
}

export interface GlobalPoolDistributionOptions {
  actorAdminUserId?: string | null;
}

export interface GlobalPoolTierBreakdown {
  rankLevel: number;
  rankCode: string;
  rankName: string;
  configuredSharePct: string;
  effectiveSharePct: string;
  tierBucketUsd: string;
  holdersCount: number;
  perHolderUsd: string;
  distributedUsd: string;
  unallocatedUsd: string;
}

export interface GlobalPoolDistributionResult {
  distributionId: string;
  periodKey: string;
  alreadyDistributed: boolean;
  poolCapPct: string;
  poolPctTotal: string;
  sourceProfitUsd: string;
  poolAmountUsd: string;
  distributedAmountUsd: string;
  unallocatedAmountUsd: string;
  qualifyingHoldersCount: number;
  newlyCreditedCount: number;
  tierBreakdowns: GlobalPoolTierBreakdown[];
  binaryMatchingUsd: '0.00000000';
  distributedAt: string;
}

export async function distributeGlobalProfitPoolInTx(
  trx: DatabaseClient,
  rawPeriodKey: string,
  sourceProfitUsdInput: string | number,
  options?: GlobalPoolDistributionOptions
): Promise<GlobalPoolDistributionResult> {
  const periodKey = normalizeAndValidatePeriodKey(rawPeriodKey);
  const sourceProfitScaled = parseAmountToScaledBigInt(String(sourceProfitUsdInput ?? '0'));
  if (sourceProfitScaled <= 0n) {
    const err: any = new Error(
      `INVALID_PROFIT_AMOUNT: sourceProfitUsd must be strictly positive.`
    );
    err.code = 'INVALID_PROFIT_AMOUNT';
    err.statusCode = 400;
    throw err;
  }
  const sourceProfitUsd = formatScaledBigInt(sourceProfitScaled);
  const actorAdminUserId = options?.actorAdminUserId ?? null;

  // Check if period already distributed (idempotent guard)
  const existingRes = await trx.query<{
    id: string;
    pool_pct_total: string;
    source_profit_usd: string;
    pool_amount_usd: string;
    distributed_amount_usd: string;
    unallocated_amount_usd: string;
    qualifying_holders_count: number;
    created_at: string;
  }>(
    `
    SELECT
      id,
      ROUND(pool_pct_total, 6)::text AS pool_pct_total,
      ROUND(source_profit_usd, 8)::text AS source_profit_usd,
      ROUND(pool_amount_usd, 8)::text AS pool_amount_usd,
      ROUND(distributed_amount_usd, 8)::text AS distributed_amount_usd,
      ROUND(unallocated_amount_usd, 8)::text AS unallocated_amount_usd,
      qualifying_holders_count,
      created_at::text AS created_at
    FROM global_pool_distributions
    WHERE period_key = $1
    FOR UPDATE
    `,
    [periodKey]
  );

  const cfg = await loadCompensationMasterConfigs(trx);

  if (existingRes.rows.length > 0) {
    const ex = existingRes.rows[0];
    return {
      distributionId: ex.id,
      periodKey,
      alreadyDistributed: true,
      poolCapPct: cfg.globalPoolCapPct,
      poolPctTotal: ex.pool_pct_total,
      sourceProfitUsd: ex.source_profit_usd,
      poolAmountUsd: ex.pool_amount_usd,
      distributedAmountUsd: ex.distributed_amount_usd,
      unallocatedAmountUsd: ex.unallocated_amount_usd,
      qualifyingHoldersCount: Number(ex.qualifying_holders_count || 0),
      newlyCreditedCount: 0,
      tierBreakdowns: [],
      binaryMatchingUsd: '0.00000000',
      distributedAt: new Date(ex.created_at).toISOString(),
    };
  }

  // Load active rank pool shares dynamically from unilevel_leadership_ranks
  const ranksRes = await trx.query<{
    rank_level: number;
    rank_code: string;
    rank_name: string;
    global_pool_share_pct: string;
  }>(
    `
    SELECT
      rank_level,
      rank_code,
      rank_name,
      ROUND(global_pool_share_pct, 6)::text AS global_pool_share_pct
    FROM unilevel_leadership_ranks
    WHERE is_active = TRUE
      AND global_pool_share_pct > 0
    ORDER BY rank_level ASC
    `
  );

  let rawSumMicro = 0n;
  const tiers = ranksRes.rows.map((r) => {
    const shareMicro = parsePercentToMicroBigInt(r.global_pool_share_pct);
    rawSumMicro += shareMicro;
    return {
      rankLevel: Number(r.rank_level),
      rankCode: r.rank_code,
      rankName: r.rank_name,
      configuredMicro: shareMicro,
      effectiveMicro: shareMicro,
    };
  });

  // Enforce Admin-configured pool cap (default 10.000000%) proportionally if sum exceeds cap
  let poolPctTotalMicro = rawSumMicro;
  if (rawSumMicro > cfg.globalPoolCapPctMicro && rawSumMicro > 0n) {
    poolPctTotalMicro = 0n;
    for (const t of tiers) {
      t.effectiveMicro = (t.configuredMicro * cfg.globalPoolCapPctMicro) / rawSumMicro;
      poolPctTotalMicro += t.effectiveMicro;
    }
  }

  const poolAmountScaled = (sourceProfitScaled * poolPctTotalMicro) / HUNDRED_PERCENT_MICRO;
  const poolPctTotalStr = formatMicroBigIntToPct(poolPctTotalMicro);
  const poolAmountUsd = formatScaledBigInt(poolAmountScaled);

  const distributionId = uuidv4();
  const distIns = await trx.query<{ id: string }>(
    `
    INSERT INTO global_pool_distributions (
      id, period_key, pool_pct_total, source_profit_usd, pool_amount_usd,
      distributed_amount_usd, unallocated_amount_usd, qualifying_holders_count,
      status, created_by_admin_id, created_at
    )
    VALUES ($1, $2, $3::numeric(10,6), $4::numeric(20,8), $5::numeric(20,8), 0, $5::numeric(20,8), 0, 'PENDING', $6, NOW())
    ON CONFLICT (period_key) DO NOTHING
    RETURNING id
    `,
    [
      distributionId,
      periodKey,
      poolPctTotalStr,
      sourceProfitUsd,
      poolAmountUsd,
      actorAdminUserId,
    ]
  );

  if ((distIns.rowCount ?? 0) === 0) {
    // Concurrent insert race safeguard
    return {
      distributionId: '',
      periodKey,
      alreadyDistributed: true,
      poolCapPct: cfg.globalPoolCapPct,
      poolPctTotal: poolPctTotalStr,
      sourceProfitUsd,
      poolAmountUsd,
      distributedAmountUsd: '0.00000000',
      unallocatedAmountUsd: poolAmountUsd,
      qualifyingHoldersCount: 0,
      newlyCreditedCount: 0,
      tierBreakdowns: [],
      binaryMatchingUsd: '0.00000000',
      distributedAt: new Date().toISOString(),
    };
  }

  const activeDistributionId = distIns.rows[0].id;
  let totalDistributedScaled = 0n;
  let totalHoldersCount = 0;
  let newlyCreditedCount = 0;
  const tierBreakdowns: GlobalPoolTierBreakdown[] = [];

  for (const tier of tiers) {
    // Floor bucket calculation guarantees SUM(tierBuckets) <= poolAmountScaled
    const tierBucketScaled = (sourceProfitScaled * tier.effectiveMicro) / HUNDRED_PERCENT_MICRO;

    const holdersRes = await trx.query<{ user_id: string }>(
      `
      SELECT ur.user_id
      FROM user_unilevel_ranks ur
      INNER JOIN users u ON u.id = ur.user_id
      WHERE ur.current_rank_level = $1
        AND UPPER(u.status) = 'ACTIVE'
      ORDER BY ur.user_id ASC
      FOR UPDATE OF ur, u
      `,
      [tier.rankLevel]
    );

    const holdersCount = holdersRes.rows.length;
    totalHoldersCount += holdersCount;

    let tierDistributedScaled = 0n;
    let perHolderScaled = 0n;
    let allocationWeightMicro = 0n;

    if (holdersCount > 0 && tierBucketScaled > 0n) {
      perHolderScaled = tierBucketScaled / BigInt(holdersCount);
      allocationWeightMicro = tier.effectiveMicro / BigInt(holdersCount);
      const perHolderUsd = formatScaledBigInt(perHolderScaled);
      const weightPctStr = formatMicroBigIntToPct(allocationWeightMicro);
      const rankSharePctStr = formatMicroBigIntToPct(tier.effectiveMicro);

      if (perHolderScaled > 0n) {
        for (const holder of holdersRes.rows) {
          const payoutId = uuidv4();
          const payoutIns = await trx.query<{ id: string }>(
            `
            INSERT INTO global_pool_payouts (
              id, distribution_id, user_id, rank_level, rank_code,
              rank_pool_share_pct, allocation_weight_pct, payout_amount_usd,
              status, ledger_entry_id, created_at
            )
            VALUES (
              $1, $2, $3, $4, $5,
              $6::numeric(10,6), $7::numeric(10,6), $8::numeric(20,8),
              'SETTLED', NULL, NOW()
            )
            ON CONFLICT (distribution_id, user_id) DO NOTHING
            RETURNING id
            `,
            [
              payoutId,
              activeDistributionId,
              holder.user_id,
              tier.rankLevel,
              tier.rankCode,
              rankSharePctStr,
              weightPctStr,
              perHolderUsd,
            ]
          );

          if ((payoutIns.rowCount ?? 0) === 0) continue;
          const finalPayoutId = payoutIns.rows[0].id;

          const ledgerEntryId = uuidv4();
          const publicTxnId = generateLedgerTransactionPublicId();
          const sourceRef = `GLOBAL-POOL-${periodKey}-R${tier.rankLevel}`;
          const description = `Global Profit Pool Distribution (${periodKey} - ${tier.rankName}, ${rankSharePctStr}% tier share)`;

          const ledgerIns = await trx.query<{ id: string }>(
            `
            INSERT INTO financial_ledger_entries (
              id, public_txn_id, user_id, entry_type, source_type, source_id,
              source_ref, description, amount, currency, status, created_at
            )
            VALUES (
              $1, $2, $3, 'CREDIT', 'GLOBAL_TURNOVER_POOL', $4,
              $5, $6, $7::numeric(20,8), 'USDT', 'SETTLED', NOW()
            )
            ON CONFLICT (source_type, source_id, entry_type) DO NOTHING
            RETURNING id
            `,
            [
              ledgerEntryId,
              publicTxnId,
              holder.user_id,
              finalPayoutId,
              sourceRef,
              description,
              perHolderUsd,
            ]
          );

          if ((ledgerIns.rowCount ?? 0) > 0) {
            await trx.query(
              `UPDATE global_pool_payouts SET ledger_entry_id = $1 WHERE id = $2`,
              [ledgerIns.rows[0].id, finalPayoutId]
            );
            tierDistributedScaled += perHolderScaled;
            newlyCreditedCount++;
          }
        }
      }
    }

    totalDistributedScaled += tierDistributedScaled;
    const tierUnallocatedScaled = tierBucketScaled - tierDistributedScaled;

    tierBreakdowns.push({
      rankLevel: tier.rankLevel,
      rankCode: tier.rankCode,
      rankName: tier.rankName,
      configuredSharePct: formatMicroBigIntToPct(tier.configuredMicro),
      effectiveSharePct: formatMicroBigIntToPct(tier.effectiveMicro),
      tierBucketUsd: formatScaledBigInt(tierBucketScaled),
      holdersCount,
      perHolderUsd: formatScaledBigInt(perHolderScaled),
      distributedUsd: formatScaledBigInt(tierDistributedScaled),
      unallocatedUsd: formatScaledBigInt(tierUnallocatedScaled),
    });
  }

  if (totalDistributedScaled > poolAmountScaled) {
    throw new Error(
      `GLOBAL_POOL_OVERFLOW: Distributed ${formatScaledBigInt(totalDistributedScaled)} exceeds pool cap ${poolAmountUsd}.`
    );
  }

  const unallocatedScaled = poolAmountScaled - totalDistributedScaled;
  const distributedAmountUsd = formatScaledBigInt(totalDistributedScaled);
  const unallocatedAmountUsd = formatScaledBigInt(unallocatedScaled);

  await trx.query(
    `
    UPDATE global_pool_distributions
    SET
      distributed_amount_usd = $2::numeric(20,8),
      unallocated_amount_usd = $3::numeric(20,8),
      qualifying_holders_count = $4,
      status = 'SETTLED'
    WHERE id = $1
    `,
    [activeDistributionId, distributedAmountUsd, unallocatedAmountUsd, totalHoldersCount]
  );

  const result: GlobalPoolDistributionResult = {
    distributionId: activeDistributionId,
    periodKey,
    alreadyDistributed: false,
    poolCapPct: cfg.globalPoolCapPct,
    poolPctTotal: poolPctTotalStr,
    sourceProfitUsd,
    poolAmountUsd,
    distributedAmountUsd,
    unallocatedAmountUsd,
    qualifyingHoldersCount: totalHoldersCount,
    newlyCreditedCount,
    tierBreakdowns,
    binaryMatchingUsd: '0.00000000',
    distributedAt: new Date().toISOString(),
  };

  await trx.query(
    `
    INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
    VALUES ($1, $2, 'DISTRIBUTE_GLOBAL_PROFIT_POOL', 'INFO', $3::jsonb, NOW())
    `,
    [
      `GPOOL-${periodKey}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      actorAdminUserId,
      JSON.stringify(result),
    ]
  );

  return result;
}

export async function distributeGlobalProfitPool(
  periodKey: string,
  sourceProfitUsd: string | number,
  options?: GlobalPoolDistributionOptions
): Promise<GlobalPoolDistributionResult> {
  const { acquired, result } = await withDistributedAdvisoryLock(
    GLOBAL_POOL_ADVISORY_LOCK_KEY,
    async () => {
      const db = await getDb();
      return db.transaction(async (trx) =>
        distributeGlobalProfitPoolInTx(trx, periodKey, sourceProfitUsd, options)
      );
    }
  );
  if (!acquired || !result) {
    const err: any = new Error(
      'LOCK_CONTENTION: Another global profit pool distribution is currently running.'
    );
    err.code = 'LOCK_CONTENTION';
    err.statusCode = 409;
    throw err;
  }
  return result;
}

export interface UserCompensationOverview {
  userId: string;
  currentRankLevel: number;
  currentRankCode: string;
  currentRankName: string;
  monthlySalaryTargetUsd: string;
  globalPoolSharePct: string;
  globalPoolCapPct: string;
  requireMaintenance: boolean;
  vestingLockEnabled: boolean;
  maintenanceMet: boolean;
  personalQualifyingStakeUsd: string;
  requiredPersonalStakeUsd: string;
  nextPayoutPeriodKey: string;
  totalSalarySettledUsd: string;
  totalSalaryLockedUsd: string;
  totalGlobalPoolSettledUsd: string;
  binaryMatchingEnabled: false;
  binaryMatchingUsd: '0.00000000';
  salaryPayouts: Array<{
    id: string;
    periodKey: string;
    rankLevel: number;
    rankCode: string;
    salaryAmountUsd: string;
    status: string;
    maintenanceMet: boolean;
    ledgerEntryId: string | null;
    createdAt: string;
  }>;
  globalPoolPayouts: Array<{
    id: string;
    distributionId: string;
    periodKey: string;
    rankLevel: number;
    rankCode: string;
    rankPoolSharePct: string;
    allocationWeightPct: string;
    payoutAmountUsd: string;
    status: string;
    ledgerEntryId: string | null;
    createdAt: string;
  }>;
}

export async function getUserCompensationOverview(
  userId: string
): Promise<UserCompensationOverview> {
  const db = await getDb();
  const cfg = await loadCompensationMasterConfigs(db);

  const rankRes = await db.query<{
    current_rank_level: number;
    current_rank_code: string;
    rank_name: string | null;
    monthly_salary_usd: string | null;
    global_pool_share_pct: string | null;
    required_personal_volume_usd: string | null;
  }>(
    `
    SELECT
      COALESCE(ur.current_rank_level, 0) AS current_rank_level,
      COALESCE(ur.current_rank_code, 'INITIATE_MEMBER') AS current_rank_code,
      r.rank_name,
      ROUND(COALESCE(r.monthly_salary_usd, 0), 8)::text AS monthly_salary_usd,
      ROUND(COALESCE(r.global_pool_share_pct, 0), 6)::text AS global_pool_share_pct,
      ROUND(COALESCE(r.required_personal_volume_usd, 0), 8)::text AS required_personal_volume_usd
    FROM users u
    LEFT JOIN user_unilevel_ranks ur ON ur.user_id = u.id
    LEFT JOIN unilevel_leadership_ranks r ON r.rank_level = COALESCE(ur.current_rank_level, 0)
    WHERE u.id = $1
    LIMIT 1
    `,
    [userId]
  );

  if (rankRes.rows.length === 0) {
    const err: any = new Error(`USER_NOT_FOUND: User '${userId}' does not exist.`);
    err.code = 'USER_NOT_FOUND';
    err.statusCode = 404;
    throw err;
  }

  const rk = rankRes.rows[0];
  const stake = await getUserQualifyingStakeBreakdown(db, userId);
  const reqPersonalScaled = parseAmountToScaledBigInt(rk.required_personal_volume_usd || '0');
  const maintenanceMet =
    !cfg.requireMaintenance || stake.qualifyingStakeScaled >= reqPersonalScaled;

  const salaryRowsRes = await db.query<{
    id: string;
    period_key: string;
    rank_level: number;
    rank_code: string;
    salary_amount_usd: string;
    status: string;
    maintenance_met: boolean;
    ledger_entry_id: string | null;
    created_at: string;
  }>(
    `
    SELECT
      id, period_key, rank_level, rank_code,
      ROUND(salary_amount_usd, 8)::text AS salary_amount_usd,
      status, maintenance_met, ledger_entry_id, created_at::text AS created_at
    FROM monthly_salary_payouts
    WHERE user_id = $1
    ORDER BY created_at DESC
    LIMIT 60
    `,
    [userId]
  );

  const poolRowsRes = await db.query<{
    id: string;
    distribution_id: string;
    period_key: string;
    rank_level: number;
    rank_code: string;
    rank_pool_share_pct: string;
    allocation_weight_pct: string;
    payout_amount_usd: string;
    status: string;
    ledger_entry_id: string | null;
    created_at: string;
  }>(
    `
    SELECT
      p.id, p.distribution_id, d.period_key, p.rank_level, p.rank_code,
      ROUND(p.rank_pool_share_pct, 6)::text AS rank_pool_share_pct,
      ROUND(p.allocation_weight_pct, 6)::text AS allocation_weight_pct,
      ROUND(p.payout_amount_usd, 8)::text AS payout_amount_usd,
      p.status, p.ledger_entry_id, p.created_at::text AS created_at
    FROM global_pool_payouts p
    INNER JOIN global_pool_distributions d ON d.id = p.distribution_id
    WHERE p.user_id = $1
    ORDER BY p.created_at DESC
    LIMIT 60
    `,
    [userId]
  );

  let totalSalarySettledScaled = 0n;
  let totalSalaryLockedScaled = 0n;
  for (const s of salaryRowsRes.rows) {
    const amt = parseAmountToScaledBigInt(s.salary_amount_usd);
    if (s.status === 'SETTLED') totalSalarySettledScaled += amt;
    else if (s.status === 'VESTING_LOCKED') totalSalaryLockedScaled += amt;
  }

  let totalPoolSettledScaled = 0n;
  for (const p of poolRowsRes.rows) {
    if (p.status === 'SETTLED') {
      totalPoolSettledScaled += parseAmountToScaledBigInt(p.payout_amount_usd);
    }
  }

  return {
    userId,
    currentRankLevel: Number(rk.current_rank_level || 0),
    currentRankCode: rk.current_rank_code || 'INITIATE_MEMBER',
    currentRankName: rk.rank_name || 'Initiate Member',
    monthlySalaryTargetUsd: rk.monthly_salary_usd || '0.00000000',
    globalPoolSharePct: rk.global_pool_share_pct || '0.000000',
    globalPoolCapPct: cfg.globalPoolCapPct,
    requireMaintenance: cfg.requireMaintenance,
    vestingLockEnabled: cfg.vestingLockEnabled,
    maintenanceMet,
    personalQualifyingStakeUsd: stake.qualifyingStakeUsd,
    requiredPersonalStakeUsd: rk.required_personal_volume_usd || '0.00000000',
    nextPayoutPeriodKey: computeNextPeriodKey(new Date()),
    totalSalarySettledUsd: formatScaledBigInt(totalSalarySettledScaled),
    totalSalaryLockedUsd: formatScaledBigInt(totalSalaryLockedScaled),
    totalGlobalPoolSettledUsd: formatScaledBigInt(totalPoolSettledScaled),
    binaryMatchingEnabled: false,
    binaryMatchingUsd: '0.00000000',
    salaryPayouts: salaryRowsRes.rows.map((s) => ({
      id: s.id,
      periodKey: s.period_key,
      rankLevel: Number(s.rank_level),
      rankCode: s.rank_code,
      salaryAmountUsd: s.salary_amount_usd,
      status: s.status,
      maintenanceMet: Boolean(s.maintenance_met),
      ledgerEntryId: s.ledger_entry_id,
      createdAt: new Date(s.created_at).toISOString(),
    })),
    globalPoolPayouts: poolRowsRes.rows.map((p) => ({
      id: p.id,
      distributionId: p.distribution_id,
      periodKey: p.period_key,
      rankLevel: Number(p.rank_level),
      rankCode: p.rank_code,
      rankPoolSharePct: p.rank_pool_share_pct,
      allocationWeightPct: p.allocation_weight_pct,
      payoutAmountUsd: p.payout_amount_usd,
      status: p.status,
      ledgerEntryId: p.ledger_entry_id,
      createdAt: new Date(p.created_at).toISOString(),
    })),
  };
}
