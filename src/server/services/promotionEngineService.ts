import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { getDb, DatabaseClient } from '../db/db';
import { logAdminAction } from './adminService';
import { parseAmountToScaledBigInt } from './tradingPoolService';
import { ChronoVaultPlanCode } from './unilevelConfigService';

export const GENESIS_NODE_CAP = 10000;
export const DEFAULT_BONUS_NODE_DAILY_PHIVO = '15.00';
export const DEFAULT_BONUS_NODE_LIFETIME_CAP = '10000.00';

export const DEFAULT_ELIGIBLE_VAULT_PLANS: ChronoVaultPlanCode[] = [
  'CHRONO_200D',
  'CHRONO_1Y',
  'CHRONO_2Y',
  'CHRONO_5Y',
  'CHRONO_10Y',
];

export type PromotionOfferType =
  | 'CHRONO_STAKE_FREE_NODE'
  | 'BOGO_FREE_NODE'
  | 'FREE_BONUS_NODE'
  | 'DISCOUNT'
  | 'CUSTOM';

export interface PromotionEngineOffer {
  id: string;
  title: string;
  description: string;
  bannerImage: string;
  offerType: PromotionOfferType;
  minStakeAmountUsd: number;
  eligibleVaultPlans: string[];
  maxRedemptionsPerUser: number;
  bonusNodesCount: number;
  bonusMiningRewards: boolean;
  bonusMatchingEnabled: boolean;
  bonusReferralCommission: boolean;
  promotionalPriceUsd: number;
  discountPercent: number;
  badgeTag: string;
  totalAllocatedSlots: number;
  claimedSlots: number;
  startDate: string;
  endDate: string;
  status: 'ACTIVE' | 'INACTIVE';
  isActive: boolean;
  targetAudience: 'ALL' | 'NEW' | 'VIP';
  priorityOrder: number;
  createdAt: string;
  totalFreeNodesIssued?: number;
  uniqueUsersClaimed?: number;
  userRedemptionsCount?: number;
  userRemainingRedemptions?: number | null;
}

export interface GlobalGenesisNodeSupply {
  totalCap: number;
  allocatedCount: number;
  activeCount: number;
  availableCount: number;
  remainingSupply: number;
}

export interface BonusNodeAllocationDetails {
  offerId: string;
  offerTitle: string;
  offerType: 'CHRONO_STAKE_FREE_NODE';
  redemptionId: string;
  nodeId: string;
  publicNodeId: string;
  nodeNumber: number;
  purchasePriceUsd: '0.00000000';
  status: 'ACTIVE';
  dailyPhivoEmission: string;
  lifetimePhivoCap: string;
  bonusNodesCount: number;
  spotCommissionUsd: '0.00000000';
  binaryVolumeAddedUsd: '0.00000000';
  allAllocatedNodes: Array<{
    nodeId: string;
    publicNodeId: string;
    nodeNumber: number;
  }>;
}

function parseEligibleVaultPlans(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const cleaned = raw
      .map((item) => String(item || '').trim().toUpperCase())
      .filter((code) => DEFAULT_ELIGIBLE_VAULT_PLANS.includes(code as ChronoVaultPlanCode));
    return cleaned.length > 0 ? cleaned : [...DEFAULT_ELIGIBLE_VAULT_PLANS];
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parseEligibleVaultPlans(parsed);
    } catch {
      return [...DEFAULT_ELIGIBLE_VAULT_PLANS];
    }
  }
  return [...DEFAULT_ELIGIBLE_VAULT_PLANS];
}

function mapOfferRow(r: any): PromotionEngineOffer {
  const isActive =
    r.is_active !== undefined && r.is_active !== null
      ? Boolean(r.is_active) && String(r.status || 'ACTIVE').toUpperCase() === 'ACTIVE'
      : String(r.status || 'ACTIVE').toUpperCase() === 'ACTIVE';

  return {
    id: r.id,
    title: r.title,
    description: r.description || '',
    bannerImage: r.banner_image || '',
    offerType: (r.offer_type || 'BOGO_FREE_NODE') as PromotionOfferType,
    minStakeAmountUsd: Number(r.min_stake_amount_usd ?? 1000),
    eligibleVaultPlans: parseEligibleVaultPlans(r.eligible_vault_plans),
    maxRedemptionsPerUser: Number(r.max_redemptions_per_user ?? 5),
    bonusNodesCount: Number(r.bonus_nodes_count ?? 1),
    bonusMiningRewards: r.bonus_mining_rewards !== false,
    bonusMatchingEnabled: Boolean(r.bonus_matching_enabled),
    bonusReferralCommission: Boolean(r.bonus_referral_commission),
    promotionalPriceUsd: Number(r.promotional_price_usd ?? 1000),
    discountPercent: Number(r.discount_percent ?? 0),
    badgeTag: r.badge_tag || 'PROMO',
    totalAllocatedSlots: Number(r.total_allocated_slots ?? 1000),
    claimedSlots: Number(r.claimed_slots ?? 0),
    startDate: new Date(r.start_date).toISOString(),
    endDate: new Date(r.end_date).toISOString(),
    status: isActive ? 'ACTIVE' : 'INACTIVE',
    isActive,
    targetAudience: (r.target_audience || 'ALL') as 'ALL' | 'NEW' | 'VIP',
    priorityOrder: Number(r.priority_order ?? 1),
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    totalFreeNodesIssued:
      r.total_free_nodes_issued !== undefined ? Number(r.total_free_nodes_issued) : undefined,
    uniqueUsersClaimed:
      r.unique_users_claimed !== undefined ? Number(r.unique_users_claimed) : undefined,
  };
}

/**
 * Queries global Genesis Core™ Node supply metrics against the 10,000 hard cap.
 */
export async function getGlobalGenesisNodeSupply(
  dbClient?: DatabaseClient
): Promise<GlobalGenesisNodeSupply> {
  const db = dbClient || (await getDb());
  const res = await db.query<{
    active_count: number;
    allocated_count: number;
    available_count: number;
  }>(`
    SELECT
      COUNT(*) FILTER (WHERE status IN ('ACTIVE', 'EMITTING', 'MATURED'))::int AS active_count,
      COUNT(*) FILTER (WHERE status IN ('ACTIVE', 'EMITTING', 'MATURED', 'PURCHASED', 'RESERVED'))::int AS allocated_count,
      COUNT(*) FILTER (WHERE status = 'AVAILABLE' AND node_number <= ${GENESIS_NODE_CAP})::int AS available_count
    FROM nodes
  `);

  const row = res.rows[0] || { active_count: 0, allocated_count: 0, available_count: 0 };
  const allocatedCount = Number(row.allocated_count || 0);
  const activeCount = Number(row.active_count || 0);
  const availableCount = Number(row.available_count || 0);
  const remainingSupply = Math.max(0, Math.min(availableCount, GENESIS_NODE_CAP - allocatedCount));

  return {
    totalCap: GENESIS_NODE_CAP,
    allocatedCount,
    activeCount,
    availableCount,
    remainingSupply,
  };
}

/**
 * Lightweight public/user read endpoint helper for `GET /api/promotions/active`.
 * Returns active, in-window promotions enriched with global Genesis Node supply
 * and (when logged in) the user's current redemption count.
 */
export async function getActivePromotionsForPublic(
  userId?: string | null,
  dbClient?: DatabaseClient
): Promise<{
  promotions: PromotionEngineOffer[];
  genesisNodeSupply: GlobalGenesisNodeSupply;
}> {
  const db = dbClient || (await getDb());

  const [offersRes, supply] = await Promise.all([
    db.query<any>(`
      SELECT
        po.id, po.title, po.description, po.banner_image, po.offer_type,
        COALESCE(po.min_stake_amount_usd, 1000.00000000) AS min_stake_amount_usd,
        COALESCE(po.eligible_vault_plans, '["CHRONO_200D","CHRONO_1Y","CHRONO_2Y","CHRONO_5Y","CHRONO_10Y"]'::jsonb) AS eligible_vault_plans,
        COALESCE(po.max_redemptions_per_user, 5) AS max_redemptions_per_user,
        COALESCE(po.bonus_nodes_count, 1) AS bonus_nodes_count,
        COALESCE(po.bonus_mining_rewards, TRUE) AS bonus_mining_rewards,
        COALESCE(po.bonus_matching_enabled, FALSE) AS bonus_matching_enabled,
        COALESCE(po.bonus_referral_commission, FALSE) AS bonus_referral_commission,
        COALESCE(po.promotional_price_usd, 1000.00) AS promotional_price_usd,
        COALESCE(po.discount_percent, 0.00) AS discount_percent,
        COALESCE(po.badge_tag, 'EXCLUSIVE_PROMO') AS badge_tag,
        COALESCE(po.total_allocated_slots, 1000) AS total_allocated_slots,
        COALESCE(po.claimed_slots, 0) AS claimed_slots,
        po.start_date, po.end_date, po.status,
        COALESCE(po.is_active, po.status = 'ACTIVE') AS is_active,
        po.target_audience, po.priority_order, po.created_at,
        COALESCE(r.nodes_issued, 0)::int AS total_free_nodes_issued,
        COALESCE(r.unique_users, 0)::int AS unique_users_claimed
      FROM promotional_offers po
      LEFT JOIN (
        SELECT
          offer_id,
          COALESCE(SUM(bonus_nodes_issued), COUNT(*))::int AS nodes_issued,
          COUNT(DISTINCT user_id)::int AS unique_users
        FROM promotional_offer_redemptions
        GROUP BY offer_id
      ) r ON r.offer_id = po.id
      WHERE po.status = 'ACTIVE'
        AND COALESCE(po.is_active, TRUE) = TRUE
        AND po.start_date <= CURRENT_TIMESTAMP
        AND po.end_date >= CURRENT_TIMESTAMP
      ORDER BY po.priority_order ASC, po.created_at DESC
    `),
    getGlobalGenesisNodeSupply(db),
  ]);

  const userCountsByOffer = new Map<string, number>();
  if (userId) {
    const userRedRes = await db.query<{ offer_id: string; cnt: number }>(
      `
      SELECT offer_id, COUNT(*)::int AS cnt
      FROM promotional_offer_redemptions
      WHERE user_id = $1
      GROUP BY offer_id
      `,
      [userId]
    );
    for (const row of userRedRes.rows) {
      userCountsByOffer.set(row.offer_id, Number(row.cnt || 0));
    }
  }

  const promotions = offersRes.rows.map((row) => {
    const mapped = mapOfferRow(row);
    if (userId) {
      const used = userCountsByOffer.get(mapped.id) || 0;
      mapped.userRedemptionsCount = used;
      mapped.userRemainingRedemptions =
        mapped.maxRedemptionsPerUser > 0
          ? Math.max(0, mapped.maxRedemptionsPerUser - used)
          : null;
    }
    return mapped;
  });

  return {
    promotions,
    genesisNodeSupply: supply,
  };
}

/**
 * Admin overview for `GET /api/admin/promotions`.
 * Returns all offers (active & inactive) with exact free nodes issued and remaining Genesis supply.
 */
export async function getAdminPromotionsOverview(
  dbClient?: DatabaseClient
): Promise<{
  promotions: PromotionEngineOffer[];
  genesisNodeSupply: GlobalGenesisNodeSupply;
  totalCampaignNodesIssued: number;
}> {
  const db = dbClient || (await getDb());

  const [offersRes, supply] = await Promise.all([
    db.query<any>(`
      SELECT
        po.id, po.title, po.description, po.banner_image, po.offer_type,
        COALESCE(po.min_stake_amount_usd, 1000.00000000) AS min_stake_amount_usd,
        COALESCE(po.eligible_vault_plans, '["CHRONO_200D","CHRONO_1Y","CHRONO_2Y","CHRONO_5Y","CHRONO_10Y"]'::jsonb) AS eligible_vault_plans,
        COALESCE(po.max_redemptions_per_user, 5) AS max_redemptions_per_user,
        COALESCE(po.bonus_nodes_count, 1) AS bonus_nodes_count,
        COALESCE(po.bonus_mining_rewards, TRUE) AS bonus_mining_rewards,
        COALESCE(po.bonus_matching_enabled, FALSE) AS bonus_matching_enabled,
        COALESCE(po.bonus_referral_commission, FALSE) AS bonus_referral_commission,
        COALESCE(po.promotional_price_usd, 1000.00) AS promotional_price_usd,
        COALESCE(po.discount_percent, 0.00) AS discount_percent,
        COALESCE(po.badge_tag, 'EXCLUSIVE_PROMO') AS badge_tag,
        COALESCE(po.total_allocated_slots, 1000) AS total_allocated_slots,
        COALESCE(po.claimed_slots, 0) AS claimed_slots,
        po.start_date, po.end_date, po.status,
        COALESCE(po.is_active, po.status = 'ACTIVE') AS is_active,
        po.target_audience, po.priority_order, po.created_at,
        COALESCE(r.nodes_issued, 0)::int AS total_free_nodes_issued,
        COALESCE(r.unique_users, 0)::int AS unique_users_claimed
      FROM promotional_offers po
      LEFT JOIN (
        SELECT
          offer_id,
          COALESCE(SUM(bonus_nodes_issued), COUNT(*))::int AS nodes_issued,
          COUNT(DISTINCT user_id)::int AS unique_users
        FROM promotional_offer_redemptions
        GROUP BY offer_id
      ) r ON r.offer_id = po.id
      ORDER BY
        CASE WHEN po.offer_type = 'CHRONO_STAKE_FREE_NODE' THEN 0 ELSE 1 END ASC,
        po.priority_order ASC,
        po.created_at DESC
    `),
    getGlobalGenesisNodeSupply(db),
  ]);

  const promotions = offersRes.rows.map(mapOfferRow);
  const totalCampaignNodesIssued = promotions.reduce(
    (sum, p) => sum + Number(p.totalFreeNodesIssued || 0),
    0
  );

  return {
    promotions,
    genesisNodeSupply: supply,
    totalCampaignNodesIssued,
  };
}

/**
 * Admin creation for `POST /api/admin/promotions`.
 */
export async function createAdminPromotion(
  admin: { id: string; publicId: string; email?: string },
  input: {
    title: string;
    description?: string;
    bannerImage?: string;
    offerType?: PromotionOfferType;
    minStakeAmountUsd?: number;
    eligibleVaultPlans?: string[];
    maxRedemptionsPerUser?: number;
    bonusNodesCount?: number;
    bonusMiningRewards?: boolean;
    bonusMatchingEnabled?: boolean;
    bonusReferralCommission?: boolean;
    promotionalPriceUsd?: number;
    discountPercent?: number;
    badgeTag?: string;
    totalAllocatedSlots?: number;
    startDate?: string;
    endDate?: string;
    status?: 'ACTIVE' | 'INACTIVE';
    isActive?: boolean;
    targetAudience?: 'ALL' | 'NEW' | 'VIP';
    priorityOrder?: number;
  }
): Promise<PromotionEngineOffer> {
  const db = await getDb();
  const id = uuidv4();
  const offerType: PromotionOfferType = input.offerType || 'CHRONO_STAKE_FREE_NODE';
  const isActive =
    input.isActive !== undefined
      ? Boolean(input.isActive)
      : (input.status || 'ACTIVE') === 'ACTIVE';
  const status: 'ACTIVE' | 'INACTIVE' = isActive ? 'ACTIVE' : 'INACTIVE';
  const minStakeAmountUsd = Math.max(0, Number(input.minStakeAmountUsd ?? 1000));
  const eligibleVaultPlans = parseEligibleVaultPlans(input.eligibleVaultPlans);
  const maxRedemptionsPerUser = Math.max(0, Math.floor(Number(input.maxRedemptionsPerUser ?? 5)));
  const bonusNodesCount = Math.max(1, Math.min(10, Math.floor(Number(input.bonusNodesCount ?? 1))));
  const startDate = input.startDate
    ? new Date(input.startDate).toISOString()
    : new Date().toISOString();
  const endDate = input.endDate
    ? new Date(input.endDate).toISOString()
    : new Date(Date.now() + 180 * 86400000).toISOString();

  const res = await db.query<any>(
    `
    INSERT INTO promotional_offers (
      id, title, description, banner_image, offer_type,
      min_stake_amount_usd, eligible_vault_plans, max_redemptions_per_user,
      bonus_nodes_count, bonus_mining_rewards, bonus_matching_enabled, bonus_referral_commission,
      promotional_price_usd, discount_percent, badge_tag, total_allocated_slots, claimed_slots,
      start_date, end_date, status, is_active, target_audience, priority_order
    )
    VALUES (
      $1, $2, $3, $4, $5,
      $6::numeric(20,8), $7::jsonb, $8,
      $9, $10, $11, $12,
      $13, $14, $15, $16, 0,
      $17::timestamptz, $18::timestamptz, $19, $20, $21, $22
    )
    RETURNING *
    `,
    [
      id,
      input.title.trim(),
      (input.description || '').trim() ||
        'Stake $1,000+ USDT in Chrono Vaults™ and unlock 1 Free Genesis Core™ Node ($1,000 Value) automatically.',
      (input.bannerImage || '').trim() || '',
      offerType,
      minStakeAmountUsd.toFixed(8),
      JSON.stringify(eligibleVaultPlans),
      maxRedemptionsPerUser,
      bonusNodesCount,
      input.bonusMiningRewards !== false,
      Boolean(input.bonusMatchingEnabled),
      Boolean(input.bonusReferralCommission),
      Number(input.promotionalPriceUsd ?? minStakeAmountUsd),
      Number(input.discountPercent ?? 0),
      (input.badgeTag || 'EXCLUSIVE_PROMO').trim(),
      Math.max(1, Math.floor(Number(input.totalAllocatedSlots ?? 1000))),
      startDate,
      endDate,
      status,
      isActive,
      input.targetAudience || 'ALL',
      Number(input.priorityOrder ?? 1),
    ]
  );

  const created = mapOfferRow(res.rows[0]);

  await db.query(
    `
    INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
    VALUES ($1, $2, 'ADMIN_PROMOTION_CREATED', 'INFO', $3::jsonb, NOW())
    `,
    [
      `TRACE-PROMO-CREATE-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      admin.id || null,
      JSON.stringify({
        adminEmail: admin.email || null,
        offerId: created.id,
        offerType: created.offerType,
        title: created.title,
        minStakeAmountUsd: created.minStakeAmountUsd,
        bonusNodesCount: created.bonusNodesCount,
        maxRedemptionsPerUser: created.maxRedemptionsPerUser,
        eligibleVaultPlans: created.eligibleVaultPlans,
        isActive: created.isActive,
      }),
    ]
  );

  await logAdminAction({
    adminUserId: admin.id,
    adminPublicId: admin.publicId,
    action: 'CREATE_PROMOTIONAL_OFFER',
    targetType: 'promotional_offers',
    targetId: created.id,
    details: `Created ${created.offerType} promotion "${created.title}" (minStake=$${created.minStakeAmountUsd}, bonusNodes=${created.bonusNodesCount})`,
  }).catch(() => {});

  return created;
}

/**
 * Admin partial update (`PATCH /api/admin/promotions/:id`) with immutable audit log.
 * Supports one-click toggle (`isActive` / `status`), minStakeAmountUsd, bonusNodesCount,
 * maxRedemptionsPerUser, eligibleVaultPlans, and date window edits.
 */
export async function patchAdminPromotion(
  admin: { id: string; publicId: string; email?: string },
  id: string,
  patch: Partial<{
    title: string;
    description: string;
    bannerImage: string;
    offerType: PromotionOfferType;
    minStakeAmountUsd: number;
    eligibleVaultPlans: string[];
    maxRedemptionsPerUser: number;
    bonusNodesCount: number;
    bonusMiningRewards: boolean;
    bonusMatchingEnabled: boolean;
    bonusReferralCommission: boolean;
    promotionalPriceUsd: number;
    discountPercent: number;
    badgeTag: string;
    totalAllocatedSlots: number;
    startDate: string;
    endDate: string;
    status: 'ACTIVE' | 'INACTIVE';
    isActive: boolean;
    targetAudience: 'ALL' | 'NEW' | 'VIP';
    priorityOrder: number;
  }>
): Promise<PromotionEngineOffer> {
  const db = await getDb();

  const existingRes = await db.query<any>(`SELECT * FROM promotional_offers WHERE id = $1`, [id]);
  if (existingRes.rows.length === 0) {
    const err: any = new Error('Promotional offer not found.');
    err.code = 'NOT_FOUND';
    err.statusCode = 404;
    throw err;
  }

  const prev = mapOfferRow(existingRes.rows[0]);

  let nextIsActive = prev.isActive;
  if (patch.isActive !== undefined) {
    nextIsActive = Boolean(patch.isActive);
  } else if (patch.status !== undefined) {
    nextIsActive = String(patch.status).toUpperCase() === 'ACTIVE';
  }
  const nextStatus: 'ACTIVE' | 'INACTIVE' = nextIsActive ? 'ACTIVE' : 'INACTIVE';

  const nextTitle = patch.title !== undefined ? String(patch.title).trim() : prev.title;
  const nextDescription =
    patch.description !== undefined ? String(patch.description).trim() : prev.description;
  const nextBannerImage =
    patch.bannerImage !== undefined ? String(patch.bannerImage).trim() : prev.bannerImage;
  const nextOfferType = (patch.offerType || prev.offerType) as PromotionOfferType;
  const nextMinStake =
    patch.minStakeAmountUsd !== undefined
      ? Math.max(0, Number(patch.minStakeAmountUsd))
      : prev.minStakeAmountUsd;
  const nextEligiblePlans =
    patch.eligibleVaultPlans !== undefined
      ? parseEligibleVaultPlans(patch.eligibleVaultPlans)
      : prev.eligibleVaultPlans;
  const nextMaxRedemptions =
    patch.maxRedemptionsPerUser !== undefined
      ? Math.max(0, Math.floor(Number(patch.maxRedemptionsPerUser)))
      : prev.maxRedemptionsPerUser;
  const nextBonusNodes =
    patch.bonusNodesCount !== undefined
      ? Math.max(1, Math.min(10, Math.floor(Number(patch.bonusNodesCount))))
      : prev.bonusNodesCount;
  const nextBonusMining =
    patch.bonusMiningRewards !== undefined
      ? Boolean(patch.bonusMiningRewards)
      : prev.bonusMiningRewards;
  const nextBonusMatching =
    patch.bonusMatchingEnabled !== undefined
      ? Boolean(patch.bonusMatchingEnabled)
      : prev.bonusMatchingEnabled;
  const nextBonusReferral =
    patch.bonusReferralCommission !== undefined
      ? Boolean(patch.bonusReferralCommission)
      : prev.bonusReferralCommission;
  const nextPromoPrice =
    patch.promotionalPriceUsd !== undefined
      ? Math.max(0, Number(patch.promotionalPriceUsd))
      : prev.promotionalPriceUsd;
  const nextDiscount =
    patch.discountPercent !== undefined
      ? Math.max(0, Math.min(100, Number(patch.discountPercent)))
      : prev.discountPercent;
  const nextBadgeTag =
    patch.badgeTag !== undefined ? String(patch.badgeTag).trim() : prev.badgeTag;
  const nextTotalSlots =
    patch.totalAllocatedSlots !== undefined
      ? Math.max(1, Math.floor(Number(patch.totalAllocatedSlots)))
      : prev.totalAllocatedSlots;
  const nextStartDate =
    patch.startDate !== undefined ? new Date(patch.startDate).toISOString() : prev.startDate;
  const nextEndDate =
    patch.endDate !== undefined ? new Date(patch.endDate).toISOString() : prev.endDate;
  const nextAudience = (patch.targetAudience || prev.targetAudience) as 'ALL' | 'NEW' | 'VIP';
  const nextPriority =
    patch.priorityOrder !== undefined ? Number(patch.priorityOrder) : prev.priorityOrder;

  const updatedRes = await db.query<any>(
    `
    UPDATE promotional_offers
    SET
      title = $1,
      description = $2,
      banner_image = $3,
      offer_type = $4,
      min_stake_amount_usd = $5::numeric(20,8),
      eligible_vault_plans = $6::jsonb,
      max_redemptions_per_user = $7,
      bonus_nodes_count = $8,
      bonus_mining_rewards = $9,
      bonus_matching_enabled = $10,
      bonus_referral_commission = $11,
      promotional_price_usd = $12,
      discount_percent = $13,
      badge_tag = $14,
      total_allocated_slots = $15,
      start_date = $16::timestamptz,
      end_date = $17::timestamptz,
      status = $18,
      is_active = $19,
      target_audience = $20,
      priority_order = $21
    WHERE id = $22
    RETURNING *
    `,
    [
      nextTitle,
      nextDescription,
      nextBannerImage,
      nextOfferType,
      nextMinStake.toFixed(8),
      JSON.stringify(nextEligiblePlans),
      nextMaxRedemptions,
      nextBonusNodes,
      nextBonusMining,
      nextBonusMatching,
      nextBonusReferral,
      nextPromoPrice,
      nextDiscount,
      nextBadgeTag,
      nextTotalSlots,
      nextStartDate,
      nextEndDate,
      nextStatus,
      nextIsActive,
      nextAudience,
      nextPriority,
      id,
    ]
  );

  const updated = mapOfferRow(updatedRes.rows[0]);

  await db.query(
    `
    INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
    VALUES ($1, $2, 'ADMIN_PROMOTION_UPDATED', 'INFO', $3::jsonb, NOW())
    `,
    [
      `TRACE-PROMO-PATCH-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      admin.id || null,
      JSON.stringify({
        adminEmail: admin.email || null,
        offerId: id,
        before: {
          isActive: prev.isActive,
          minStakeAmountUsd: prev.minStakeAmountUsd,
          bonusNodesCount: prev.bonusNodesCount,
          maxRedemptionsPerUser: prev.maxRedemptionsPerUser,
          eligibleVaultPlans: prev.eligibleVaultPlans,
          startDate: prev.startDate,
          endDate: prev.endDate,
        },
        after: {
          isActive: updated.isActive,
          minStakeAmountUsd: updated.minStakeAmountUsd,
          bonusNodesCount: updated.bonusNodesCount,
          maxRedemptionsPerUser: updated.maxRedemptionsPerUser,
          eligibleVaultPlans: updated.eligibleVaultPlans,
          startDate: updated.startDate,
          endDate: updated.endDate,
        },
      }),
    ]
  );

  await logAdminAction({
    adminUserId: admin.id,
    adminPublicId: admin.publicId,
    action: 'UPDATE_PROMOTIONAL_OFFER',
    targetType: 'promotional_offers',
    targetId: id,
    details: `Updated ${updated.offerType} "${updated.title}" (isActive=${updated.isActive}, minStake=$${updated.minStakeAmountUsd}, bonusNodes=${updated.bonusNodesCount}, maxPerUser=${updated.maxRedemptionsPerUser})`,
  }).catch(() => {});

  // Best-effort Firestore mirror (skipped in tests)
  if (process.env.NODE_ENV !== 'test') {
    try {
      const { adminFirestore } = await import('../../lib/firebase-admin');
      await adminFirestore.collection('promotional_offers').doc(id).set(
        {
          ...updated,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
    } catch {
      // Non-fatal
    }
  }

  return updated;
}

/**
 * Atomically evaluates and allocates 1 (or `bonus_nodes_count`) Free Genesis Core™ Node
 * inside the SAME PostgreSQL transaction (`trx`) as `subscribeChronoVault`.
 *
 * Guarantees:
 * - Idempotency enforced by `UNIQUE(offer_id, source_vault_position_id)` on `promotional_offer_redemptions`.
 * - Hard supply cap check (`GENESIS_NODE_CAP = 10000`) + `FOR UPDATE SKIP LOCKED` node reservation.
 * - Zero spot referral commission, zero binary volume, and zero spurious ledger entries (`$0.00000000` discrepancy).
 * - Allocated node starts `ACTIVE` at `purchase_price_usd = 0.00`, `15.00 PHIVO/day` emission up to `10,000.00 PHIVO` cap.
 */
export async function allocateChronoVaultPromoNodeInTx(
  trx: DatabaseClient,
  params: {
    userId: string;
    vaultPositionId: string;
    planCode: ChronoVaultPlanCode | string;
    principalAmountStr: string;
    activatedAt: Date;
  }
): Promise<BonusNodeAllocationDetails | null> {
  const { userId, vaultPositionId, planCode, principalAmountStr, activatedAt } = params;
  const normalizedPlanCode = String(planCode || '').trim().toUpperCase();
  const principalScaled = parseAmountToScaledBigInt(principalAmountStr);

  // 1. Lock the active CHRONO_STAKE_FREE_NODE offer (FOR UPDATE) inside the current transaction
  const offerRes = await trx.query<any>(
    `
    SELECT
      id, title, offer_type,
      COALESCE(min_stake_amount_usd, 1000.00000000)::text AS min_stake_amount_usd,
      COALESCE(eligible_vault_plans, '["CHRONO_200D","CHRONO_1Y","CHRONO_2Y","CHRONO_5Y","CHRONO_10Y"]'::jsonb) AS eligible_vault_plans,
      COALESCE(max_redemptions_per_user, 5) AS max_redemptions_per_user,
      COALESCE(bonus_nodes_count, 1) AS bonus_nodes_count,
      COALESCE(bonus_mining_rewards, TRUE) AS bonus_mining_rewards,
      COALESCE(total_allocated_slots, 1000) AS total_allocated_slots,
      COALESCE(claimed_slots, 0) AS claimed_slots
    FROM promotional_offers
    WHERE offer_type = 'CHRONO_STAKE_FREE_NODE'
      AND status = 'ACTIVE'
      AND COALESCE(is_active, TRUE) = TRUE
      AND start_date <= CURRENT_TIMESTAMP
      AND end_date >= CURRENT_TIMESTAMP
    ORDER BY priority_order ASC, created_at DESC
    LIMIT 1
    FOR UPDATE
    `
  );

  if (offerRes.rows.length === 0) {
    return null;
  }

  const offer = offerRes.rows[0];
  const minStakeScaled = parseAmountToScaledBigInt(offer.min_stake_amount_usd);

  // 2. Verify principal >= min_stake_amount_usd
  if (principalScaled < minStakeScaled) {
    return null;
  }

  // 3. Verify vault plan is in eligible_vault_plans
  const eligiblePlans = parseEligibleVaultPlans(offer.eligible_vault_plans);
  if (!eligiblePlans.includes(normalizedPlanCode)) {
    return null;
  }

  // 4. Idempotency check by (offer_id, source_vault_position_id)
  const existingRedRes = await trx.query<any>(
    `
    SELECT id, allocated_node_id, allocated_public_node_id, allocated_node_number,
           bonus_nodes_issued, allocated_nodes
    FROM promotional_offer_redemptions
    WHERE offer_id = $1 AND source_vault_position_id = $2
    LIMIT 1
    `,
    [offer.id, vaultPositionId]
  );

  if (existingRedRes.rows.length > 0) {
    const existing = existingRedRes.rows[0];
    const parsedNodes = Array.isArray(existing.allocated_nodes)
      ? existing.allocated_nodes
      : existing.allocated_node_id
      ? [
          {
            nodeId: existing.allocated_node_id,
            publicNodeId: existing.allocated_public_node_id,
            nodeNumber: Number(existing.allocated_node_number),
          },
        ]
      : [];

    return {
      offerId: offer.id,
      offerTitle: offer.title,
      offerType: 'CHRONO_STAKE_FREE_NODE',
      redemptionId: existing.id,
      nodeId: existing.allocated_node_id,
      publicNodeId: existing.allocated_public_node_id,
      nodeNumber: Number(existing.allocated_node_number),
      purchasePriceUsd: '0.00000000',
      status: 'ACTIVE',
      dailyPhivoEmission: DEFAULT_BONUS_NODE_DAILY_PHIVO,
      lifetimePhivoCap: DEFAULT_BONUS_NODE_LIFETIME_CAP,
      bonusNodesCount: Number(existing.bonus_nodes_issued || parsedNodes.length || 1),
      spotCommissionUsd: '0.00000000',
      binaryVolumeAddedUsd: '0.00000000',
      allAllocatedNodes: parsedNodes,
    };
  }

  // 5. Check max_redemptions_per_user (0 = unlimited)
  const maxPerUser = Number(offer.max_redemptions_per_user ?? 5);
  if (maxPerUser > 0) {
    const userRedCountRes = await trx.query<{ cnt: number }>(
      `
      SELECT COUNT(*)::int AS cnt
      FROM promotional_offer_redemptions
      WHERE offer_id = $1 AND user_id = $2
      `,
      [offer.id, userId]
    );
    const currentUserCount = Number(userRedCountRes.rows[0]?.cnt || 0);
    if (currentUserCount >= maxPerUser) {
      return null;
    }
  }

  // 6. Check global campaign slots cap if configured
  const totalSlots = Number(offer.total_allocated_slots ?? 1000);
  const claimedSlots = Number(offer.claimed_slots ?? 0);
  if (totalSlots > 0 && claimedSlots >= totalSlots) {
    return null;
  }

  // 7. Verify global Genesis Node hard supply cap (< 10,000)
  const supplyRes = await trx.query<{ allocated_count: number }>(
    `
    SELECT COUNT(*)::int AS allocated_count
    FROM nodes
    WHERE status IN ('ACTIVE', 'EMITTING', 'MATURED', 'PURCHASED', 'RESERVED')
    `
  );
  const currentAllocatedGlobal = Number(supplyRes.rows[0]?.allocated_count || 0);
  if (currentAllocatedGlobal >= GENESIS_NODE_CAP) {
    console.warn('[PromotionEngine] Global Genesis Node 10,000 supply cap reached. Skipping bonus node allocation.');
    return null;
  }

  const desiredBonusCount = Math.max(1, Math.min(10, Number(offer.bonus_nodes_count || 1)));
  const remainingGlobalCap = GENESIS_NODE_CAP - currentAllocatedGlobal;
  const countToAllocate = Math.min(desiredBonusCount, remainingGlobalCap);

  // 8. Lock available Genesis Node(s) strictly within 1..10,000 cap
  const availNodesRes = await trx.query<{
    id: string;
    node_number: number;
    public_node_id: string;
  }>(
    `
    SELECT id, node_number, public_node_id
    FROM nodes
    WHERE status = 'AVAILABLE'
      AND node_number >= 1
      AND node_number <= $1
    ORDER BY node_number ASC
    LIMIT $2
    FOR UPDATE SKIP LOCKED
    `,
    [GENESIS_NODE_CAP, countToAllocate]
  );

  if (availNodesRes.rows.length === 0) {
    return null;
  }

  const activatedIso = activatedAt.toISOString();
  const allocatedNodes: Array<{
    nodeId: string;
    publicNodeId: string;
    nodeNumber: number;
  }> = [];

  for (const avail of availNodesRes.rows) {
    const updRes = await trx.query<{
      id: string;
      public_node_id: string;
      node_number: number;
    }>(
      `
      UPDATE nodes
      SET
        owner_user_id = $1,
        reserved_by_user_id = NULL,
        status = 'ACTIVE',
        product_version = COALESCE(product_version, 'GENESIS_V1'),
        purchase_price_usd = 0.00,
        purchase_timestamp = $2::timestamptz,
        activated_at = $2::timestamptz,
        maturity_timestamp = NULL,
        lifetime_phivo_allocation = 10000.00,
        daily_phivo_emission = 15.00,
        distributed_phivo = 0.00,
        remaining_phivo = 10000.00,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $3 AND status = 'AVAILABLE'
      RETURNING id, public_node_id, node_number
      `,
      [userId, activatedIso, avail.id]
    );

    if (updRes.rows.length === 0) continue;
    const nodeRow = updRes.rows[0];

    await trx.query(
      `
      UPDATE node_owners
      SET is_current_owner = FALSE
      WHERE node_id = $1 AND is_current_owner = TRUE AND user_id != $2
      `,
      [nodeRow.id, userId]
    );

    await trx.query(
      `
      INSERT INTO node_owners (id, node_id, user_id, acquired_via, acquired_at, is_current_owner)
      VALUES ($1, $2, $3, 'CHRONO_VAULT_PROMO_BONUS', $4::timestamptz, TRUE)
      ON CONFLICT (node_id, user_id) DO UPDATE SET
        is_current_owner = TRUE,
        acquired_via = 'CHRONO_VAULT_PROMO_BONUS',
        acquired_at = EXCLUDED.acquired_at
      `,
      [uuidv4(), nodeRow.id, userId, activatedIso]
    );

    allocatedNodes.push({
      nodeId: nodeRow.id,
      publicNodeId: nodeRow.public_node_id,
      nodeNumber: Number(nodeRow.node_number),
    });
  }

  if (allocatedNodes.length === 0) {
    return null;
  }

  const primaryNode = allocatedNodes[0];
  const redemptionId = uuidv4();

  // 9. Insert idempotent redemption record keyed by UNIQUE(offer_id, source_vault_position_id)
  const insertRedRes = await trx.query<{ id: string }>(
    `
    INSERT INTO promotional_offer_redemptions (
      id, offer_id, user_id, source_vault_position_id,
      allocated_node_id, allocated_public_node_id, allocated_node_number,
      bonus_nodes_issued, allocated_nodes, stake_amount_usd, vault_plan_code, created_at
    )
    VALUES (
      $1, $2, $3, $4,
      $5, $6, $7,
      $8, $9::jsonb, $10::numeric(20,8), $11, $12::timestamptz
    )
    ON CONFLICT (offer_id, source_vault_position_id) DO NOTHING
    RETURNING id
    `,
    [
      redemptionId,
      offer.id,
      userId,
      vaultPositionId,
      primaryNode.nodeId,
      primaryNode.publicNodeId,
      primaryNode.nodeNumber,
      allocatedNodes.length,
      JSON.stringify(allocatedNodes),
      principalAmountStr,
      normalizedPlanCode,
      activatedIso,
    ]
  );

  if (insertRedRes.rows.length === 0) {
    // Concurrent duplicate — roll back transaction cleanly via conflict error
    const err: any = new Error('DUPLICATE_PROMO_REDEMPTION: Redemption already processed for this vault position.');
    err.code = 'DUPLICATE_PROMO_REDEMPTION';
    err.statusCode = 409;
    throw err;
  }

  // 10. Atomically increment claimed_slots on promotional_offers
  await trx.query(
    `
    UPDATE promotional_offers
    SET claimed_slots = COALESCE(claimed_slots, 0) + $1
    WHERE id = $2
    `,
    [allocatedNodes.length, offer.id]
  );

  // 11. Immutable security audit trail (zero referral commission, zero binary volume, zero ledger discrepancy)
  await trx.query(
    `
    INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
    VALUES ($1, $2, 'PROMO_CHRONO_FREE_NODE_ALLOCATED', 'INFO', $3::jsonb, NOW())
    `,
    [
      `TRACE-PROMO-CVNODE-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      userId,
      JSON.stringify({
        offerId: offer.id,
        offerTitle: offer.title,
        offerType: 'CHRONO_STAKE_FREE_NODE',
        redemptionId,
        sourceVaultPositionId: vaultPositionId,
        vaultPlanCode: normalizedPlanCode,
        stakeAmountUsd: principalAmountStr,
        allocatedNodes,
        purchasePriceUsd: '0.00000000',
        dailyPhivoEmission: DEFAULT_BONUS_NODE_DAILY_PHIVO,
        lifetimePhivoCap: DEFAULT_BONUS_NODE_LIFETIME_CAP,
        spotCommissionUsd: '0.00000000',
        binaryVolumeAddedUsd: '0.00000000',
      }),
    ]
  );

  return {
    offerId: offer.id,
    offerTitle: offer.title,
    offerType: 'CHRONO_STAKE_FREE_NODE',
    redemptionId,
    nodeId: primaryNode.nodeId,
    publicNodeId: primaryNode.publicNodeId,
    nodeNumber: primaryNode.nodeNumber,
    purchasePriceUsd: '0.00000000',
    status: 'ACTIVE',
    dailyPhivoEmission: DEFAULT_BONUS_NODE_DAILY_PHIVO,
    lifetimePhivoCap: DEFAULT_BONUS_NODE_LIFETIME_CAP,
    bonusNodesCount: allocatedNodes.length,
    spotCommissionUsd: '0.00000000',
    binaryVolumeAddedUsd: '0.00000000',
    allAllocatedNodes: allocatedNodes,
  };
}
