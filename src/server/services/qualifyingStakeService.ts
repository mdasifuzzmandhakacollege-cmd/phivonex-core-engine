import { DatabaseClient } from '../db/db';
import { getNodeBasePriceUsd } from './economicService';
import { parseAmountToScaledBigInt, formatScaledBigInt } from './tradingPoolService';

/**
 * PHIVONEX Marketing Plan v2.0 — Canonical Qualifying Stake Engine (TASK-V2-02)
 *
 * Single source of truth for qualifying stake used by:
 *   - 16-Generation ROI-on-ROI Unilevel Engine (`roiGenerationService.ts`)
 *   - Dynamic Leadership Rank Engine (`unilevelRankService.ts`)
 *
 * Rules:
 *   - `Chrono Vaults™` (`user_vault_positions`, status='ACTIVE'): QUALIFIES
 *   - `Genesis Core™` paid active nodes (`nodes`, status IN ('ACTIVE','EMITTING')): QUALIFIES
 *   - `Genesis Core™` promo/bonus nodes (`purchase_price_usd <= 0` or in `promotional_offer_redemptions`):
 *       EXCLUDED unless `unilevel_master_configs['include_promo_nodes_in_qualification'] > 0` (default: false)
 *   - `Genesis Core™` matured nodes (`nodes`, status='MATURED'):
 *       EXCLUDED unless `unilevel_master_configs['include_matured_nodes_in_qualification'] > 0` (default: false)
 *   - `Quantum Alpha™` Trading Pool (`user_trading_positions`, status='ACTIVE'):
 *       NEVER qualifies — returned strictly as `nonQualifyingTradingPoolUsd` telemetry.
 *
 * All calculations use exact scaled BigInt arithmetic (`10^8`, NUMERIC(20,8)).
 */

export interface QualifyingStakePolicy {
  includePromoNodesInQualification: boolean;
  includeMaturedNodesInQualification: boolean;
  minActiveSponsorQualifyingUsd: string;
  minActiveSponsorQualifyingScaled: bigint;
  defaultNodeBasePriceUsd: string;
}

export interface QualifyingStakeBreakdown {
  userId: string;
  chronoVaultActiveUsd: string;
  chronoVaultActiveScaled: bigint;
  genesisNodeActiveUsd: string;
  genesisNodeActiveScaled: bigint;
  promoNodeActiveUsd: string;
  promoNodeActiveScaled: bigint;
  promoNodesCount: number;
  maturedNodeUsd: string;
  maturedNodeScaled: bigint;
  maturedNodesCount: number;
  tradingPoolActiveUsd: string;
  nonQualifyingTradingPoolUsd: string;
  tradingPoolActiveScaled: bigint;
  activeNodesCount: number;
  qualifyingNodesCount: number;
  qualifyingStakeUsd: string;
  qualifyingStakeScaled: bigint;
  policy: {
    includePromoNodesInQualification: boolean;
    includeMaturedNodesInQualification: boolean;
    minActiveSponsorQualifyingUsd: string;
  };
}

const DEFAULT_MIN_ACTIVE_SPONSOR_QUALIFYING_USD = '200.00000000';

/**
 * Reads qualifying stake policy flags from `unilevel_master_configs` with safe v2 defaults.
 */
export async function getQualifyingStakePolicy(
  client: DatabaseClient
): Promise<QualifyingStakePolicy> {
  const nodeBasePrice = await getNodeBasePriceUsd(client).catch(() => 1000);
  const cfgRes = await client
    .query<{ config_key: string; config_value: string }>(
      `
      SELECT config_key, ROUND(config_value, 8)::text AS config_value
      FROM unilevel_master_configs
      WHERE config_key IN (
        'include_promo_nodes_in_qualification',
        'include_matured_nodes_in_qualification',
        'min_active_sponsor_qualifying_usd'
      )
      `
    )
    .catch(() => ({ rows: [] as Array<{ config_key: string; config_value: string }> }));

  const map = new Map<string, string>();
  for (const row of cfgRes.rows) {
    map.set(row.config_key, row.config_value);
  }

  const includePromo = Number(map.get('include_promo_nodes_in_qualification') ?? 0) > 0;
  const includeMatured = Number(map.get('include_matured_nodes_in_qualification') ?? 0) > 0;

  const rawMinSponsor = map.get('min_active_sponsor_qualifying_usd');
  let minSponsorScaled = parseAmountToScaledBigInt(DEFAULT_MIN_ACTIVE_SPONSOR_QUALIFYING_USD);
  if (rawMinSponsor !== undefined) {
    const parsedScaled = parseAmountToScaledBigInt(rawMinSponsor);
    if (parsedScaled >= 0n) {
      minSponsorScaled = parsedScaled;
    }
  }

  const defaultNodeBasePriceUsd = formatScaledBigInt(
    parseAmountToScaledBigInt(nodeBasePrice > 0 ? nodeBasePrice : 1000)
  );

  return {
    includePromoNodesInQualification: includePromo,
    includeMaturedNodesInQualification: includeMatured,
    minActiveSponsorQualifyingUsd: formatScaledBigInt(minSponsorScaled),
    minActiveSponsorQualifyingScaled: minSponsorScaled,
    defaultNodeBasePriceUsd,
  };
}

/**
 * Checks whether `promotional_offer_redemptions` exists in the current schema.
 */
async function hasPromoRedemptionsTable(client: DatabaseClient): Promise<boolean> {
  try {
    const res = await client.query<{ exists_flag: boolean }>(
      `
      SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'promotional_offer_redemptions'
      ) AS exists_flag
      `
    );
    return Boolean(res.rows[0]?.exists_flag);
  } catch {
    return false;
  }
}

function buildPromoNodeConditionSql(hasPromoTable: boolean): string {
  if (!hasPromoTable) {
    return `(COALESCE(n.purchase_price_usd, $2::numeric(20,8)) <= 0)`;
  }
  return `(
    COALESCE(n.purchase_price_usd, $2::numeric(20,8)) <= 0
    OR EXISTS (
      SELECT 1
      FROM promotional_offer_redemptions por
      WHERE por.allocated_node_id = n.id
        OR (
          por.allocated_nodes IS NOT NULL
          AND jsonb_typeof(por.allocated_nodes) = 'array'
          AND por.allocated_nodes @> jsonb_build_array(jsonb_build_object('nodeId', n.id::text))
        )
    )
  )`;
}

function buildBreakdownFromRow(
  userId: string,
  row:
    | {
        trading_active_usd?: string;
        vault_active_usd?: string;
        paid_node_active_usd?: string;
        paid_active_nodes_count?: string | number;
        promo_node_active_usd?: string;
        promo_active_nodes_count?: string | number;
        matured_node_usd?: string;
        matured_nodes_count?: string | number;
        total_active_nodes_count?: string | number;
      }
    | undefined,
  policy: QualifyingStakePolicy
): QualifyingStakeBreakdown {
  const tradingScaled = parseAmountToScaledBigInt(row?.trading_active_usd || '0');
  const vaultScaled = parseAmountToScaledBigInt(row?.vault_active_usd || '0');
  const paidNodeScaled = parseAmountToScaledBigInt(row?.paid_node_active_usd || '0');
  const promoNodeScaled = parseAmountToScaledBigInt(row?.promo_node_active_usd || '0');
  const maturedNodeScaled = parseAmountToScaledBigInt(row?.matured_node_usd || '0');

  const paidActiveCount = Number(row?.paid_active_nodes_count || 0);
  const promoActiveCount = Number(row?.promo_active_nodes_count || 0);
  const maturedCount = Number(row?.matured_nodes_count || 0);
  const totalActiveCount = Number(row?.total_active_nodes_count || 0);

  // STRICT v2 RULE: Quantum Alpha™ Trading Pool NEVER contributes to qualifyingStakeScaled.
  let qualifyingStakeScaled = vaultScaled + paidNodeScaled;
  let qualifyingNodesCount = paidActiveCount;

  if (policy.includePromoNodesInQualification) {
    qualifyingStakeScaled += promoNodeScaled;
    qualifyingNodesCount += promoActiveCount;
  }
  if (policy.includeMaturedNodesInQualification) {
    qualifyingStakeScaled += maturedNodeScaled;
    qualifyingNodesCount += maturedCount;
  }

  return {
    userId,
    chronoVaultActiveUsd: formatScaledBigInt(vaultScaled),
    chronoVaultActiveScaled: vaultScaled,
    genesisNodeActiveUsd: formatScaledBigInt(paidNodeScaled),
    genesisNodeActiveScaled: paidNodeScaled,
    promoNodeActiveUsd: formatScaledBigInt(promoNodeScaled),
    promoNodeActiveScaled: promoNodeScaled,
    promoNodesCount: promoActiveCount,
    maturedNodeUsd: formatScaledBigInt(maturedNodeScaled),
    maturedNodeScaled: maturedNodeScaled,
    maturedNodesCount: maturedCount,
    tradingPoolActiveUsd: formatScaledBigInt(tradingScaled),
    nonQualifyingTradingPoolUsd: formatScaledBigInt(tradingScaled),
    tradingPoolActiveScaled: tradingScaled,
    activeNodesCount: totalActiveCount,
    qualifyingNodesCount,
    qualifyingStakeUsd: formatScaledBigInt(qualifyingStakeScaled),
    qualifyingStakeScaled,
    policy: {
      includePromoNodesInQualification: policy.includePromoNodesInQualification,
      includeMaturedNodesInQualification: policy.includeMaturedNodesInQualification,
      minActiveSponsorQualifyingUsd: policy.minActiveSponsorQualifyingUsd,
    },
  };
}

/**
 * Computes qualifying stake breakdown for a single user in one SQL round-trip.
 */
export async function getUserQualifyingStakeBreakdown(
  client: DatabaseClient,
  userId: string,
  preloadedPolicy?: QualifyingStakePolicy
): Promise<QualifyingStakeBreakdown> {
  const map = await getBatchQualifyingStakeBreakdowns(client, [userId], preloadedPolicy);
  return map.get(userId) || buildBreakdownFromRow(userId, undefined, preloadedPolicy || (await getQualifyingStakePolicy(client)));
}

/**
 * Set-based batch qualifying stake query for multiple users in ONE SQL query (zero N+1).
 */
export async function getBatchQualifyingStakeBreakdowns(
  client: DatabaseClient,
  userIds: string[],
  preloadedPolicy?: QualifyingStakePolicy
): Promise<Map<string, QualifyingStakeBreakdown>> {
  const result = new Map<string, QualifyingStakeBreakdown>();
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return result;
  }

  const policy = preloadedPolicy || (await getQualifyingStakePolicy(client));
  const hasPromoTable = await hasPromoRedemptionsTable(client);
  const promoPredicate = buildPromoNodeConditionSql(hasPromoTable);

  const res = await client.query<{
    user_id: string;
    trading_active_usd: string;
    vault_active_usd: string;
    paid_node_active_usd: string;
    paid_active_nodes_count: string | number;
    promo_node_active_usd: string;
    promo_active_nodes_count: string | number;
    matured_node_usd: string;
    matured_nodes_count: string | number;
    total_active_nodes_count: string | number;
  }>(
    `
    WITH target_users AS (
      SELECT DISTINCT UNNEST($1::uuid[]) AS user_id
    ),
    trading_agg AS (
      SELECT user_id, COALESCE(SUM(principal_amount), 0) AS trading_active_usd
      FROM user_trading_positions
      WHERE status = 'ACTIVE' AND user_id = ANY($1::uuid[])
      GROUP BY user_id
    ),
    vault_agg AS (
      SELECT user_id, COALESCE(SUM(principal_amount), 0) AS vault_active_usd
      FROM user_vault_positions
      WHERE status = 'ACTIVE' AND user_id = ANY($1::uuid[])
      GROUP BY user_id
    ),
    node_classified AS (
      SELECT
        n.owner_user_id AS user_id,
        n.status,
        COALESCE(n.purchase_price_usd, $2::numeric(20,8)) AS effective_price_usd,
        ${promoPredicate} AS is_promo
      FROM nodes n
      WHERE n.owner_user_id = ANY($1::uuid[])
        AND n.status IN ('ACTIVE', 'EMITTING', 'MATURED')
    ),
    node_agg AS (
      SELECT
        user_id,
        COALESCE(SUM(CASE WHEN status IN ('ACTIVE', 'EMITTING') AND NOT is_promo THEN effective_price_usd ELSE 0 END), 0) AS paid_node_active_usd,
        COUNT(*) FILTER (WHERE status IN ('ACTIVE', 'EMITTING') AND NOT is_promo)::int AS paid_active_nodes_count,
        COALESCE(SUM(CASE WHEN status IN ('ACTIVE', 'EMITTING') AND is_promo THEN effective_price_usd ELSE 0 END), 0) AS promo_node_active_usd,
        COUNT(*) FILTER (WHERE status IN ('ACTIVE', 'EMITTING') AND is_promo)::int AS promo_active_nodes_count,
        COALESCE(SUM(CASE WHEN status = 'MATURED' THEN effective_price_usd ELSE 0 END), 0) AS matured_node_usd,
        COUNT(*) FILTER (WHERE status = 'MATURED')::int AS matured_nodes_count,
        COUNT(*) FILTER (WHERE status IN ('ACTIVE', 'EMITTING'))::int AS total_active_nodes_count
      FROM node_classified
      GROUP BY user_id
    )
    SELECT
      tu.user_id,
      ROUND(COALESCE(ta.trading_active_usd, 0), 8)::text AS trading_active_usd,
      ROUND(COALESCE(va.vault_active_usd, 0), 8)::text AS vault_active_usd,
      ROUND(COALESCE(na.paid_node_active_usd, 0), 8)::text AS paid_node_active_usd,
      COALESCE(na.paid_active_nodes_count, 0)::int AS paid_active_nodes_count,
      ROUND(COALESCE(na.promo_node_active_usd, 0), 8)::text AS promo_node_active_usd,
      COALESCE(na.promo_active_nodes_count, 0)::int AS promo_active_nodes_count,
      ROUND(COALESCE(na.matured_node_usd, 0), 8)::text AS matured_node_usd,
      COALESCE(na.matured_nodes_count, 0)::int AS matured_nodes_count,
      COALESCE(na.total_active_nodes_count, 0)::int AS total_active_nodes_count
    FROM target_users tu
    LEFT JOIN trading_agg ta ON ta.user_id = tu.user_id
    LEFT JOIN vault_agg va ON va.user_id = tu.user_id
    LEFT JOIN node_agg na ON na.user_id = tu.user_id
    `,
    [uniqueIds, policy.defaultNodeBasePriceUsd]
  );

  const byId = new Map(res.rows.map((r) => [r.user_id, r]));
  for (const uid of uniqueIds) {
    result.set(uid, buildBreakdownFromRow(uid, byId.get(uid), policy));
  }

  return result;
}

/**
 * Single set-based query counting distinct direct referrals of `sponsorUserId`
 * whose qualifying stake (Chrono Vaults™ + Genesis Core™, plus optional DB flags)
 * meets or exceeds `min_active_sponsor_qualifying_usd` (default $200.00000000).
 * Eliminates the legacy N+1 per-referral loop.
 */
export async function countDirectActiveQualifyingSponsors(
  client: DatabaseClient,
  sponsorUserId: string,
  preloadedPolicy?: QualifyingStakePolicy
): Promise<number> {
  const policy = preloadedPolicy || (await getQualifyingStakePolicy(client));
  const hasPromoTable = await hasPromoRedemptionsTable(client);
  const promoPredicate = buildPromoNodeConditionSql(hasPromoTable);

  const res = await client.query<{ qualified_count: number }>(
    `
    WITH directs AS (
      SELECT DISTINCT ur.user_id
      FROM user_referrals ur
      WHERE ur.sponsor_user_id = $1
    ),
    vault_agg AS (
      SELECT uvp.user_id, COALESCE(SUM(uvp.principal_amount), 0) AS vault_active_usd
      FROM user_vault_positions uvp
      JOIN directs d ON d.user_id = uvp.user_id
      WHERE uvp.status = 'ACTIVE'
      GROUP BY uvp.user_id
    ),
    node_classified AS (
      SELECT
        n.owner_user_id AS user_id,
        n.status,
        COALESCE(n.purchase_price_usd, $2::numeric(20,8)) AS effective_price_usd,
        ${promoPredicate} AS is_promo
      FROM nodes n
      JOIN directs d ON d.user_id = n.owner_user_id
      WHERE n.status IN ('ACTIVE', 'EMITTING', 'MATURED')
    ),
    node_agg AS (
      SELECT
        user_id,
        COALESCE(SUM(CASE WHEN status IN ('ACTIVE', 'EMITTING') AND NOT is_promo THEN effective_price_usd ELSE 0 END), 0) AS paid_node_active_usd,
        COALESCE(SUM(CASE WHEN status IN ('ACTIVE', 'EMITTING') AND is_promo THEN effective_price_usd ELSE 0 END), 0) AS promo_node_active_usd,
        COALESCE(SUM(CASE WHEN status = 'MATURED' THEN effective_price_usd ELSE 0 END), 0) AS matured_node_usd
      FROM node_classified
      GROUP BY user_id
    ),
    qualifying AS (
      SELECT
        d.user_id,
        (
          COALESCE(va.vault_active_usd, 0)
          + COALESCE(na.paid_node_active_usd, 0)
          + CASE WHEN $3::boolean THEN COALESCE(na.promo_node_active_usd, 0) ELSE 0 END
          + CASE WHEN $4::boolean THEN COALESCE(na.matured_node_usd, 0) ELSE 0 END
        ) AS qualifying_usd
      FROM directs d
      LEFT JOIN vault_agg va ON va.user_id = d.user_id
      LEFT JOIN node_agg na ON na.user_id = d.user_id
    )
    SELECT COUNT(*)::int AS qualified_count
    FROM qualifying
    WHERE qualifying_usd >= $5::numeric(20,8)
      AND qualifying_usd > 0
    `,
    [
      sponsorUserId,
      policy.defaultNodeBasePriceUsd,
      policy.includePromoNodesInQualification,
      policy.includeMaturedNodesInQualification,
      policy.minActiveSponsorQualifyingUsd,
    ]
  );

  return Number(res.rows[0]?.qualified_count || 0);
}
