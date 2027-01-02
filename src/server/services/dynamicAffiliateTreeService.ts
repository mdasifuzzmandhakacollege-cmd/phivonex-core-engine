import { getDb, DatabaseClient } from '../db/db';
import { formatScaledBigInt } from './tradingPoolService';
import {
  getQualifyingStakePolicy,
  getBatchQualifyingStakeBreakdowns,
  QualifyingStakeBreakdown,
} from './qualifyingStakeService';

/**
 * PHIVONEX Marketing Plan v2.0 — Dynamic Affiliate Tree & Team Volume Backend API (TASK-V2-06)
 *
 * Strictly read-only, zero N+1 queries using cycle-safe PostgreSQL recursive CTEs and batch maps.
 * Uses canonical NUMERIC(20,8) scaled BigInt arithmetic via `qualifyingStakeService.ts`.
 *
 * Strictly isolates:
 *   - Qualifying Volume: `Chrono Vaults™` + paid active `Genesis Core™`
 *   - Non-Qualifying Volume: `Quantum Alpha™` Trading Pool (visibility telemetry only)
 */

export type AffiliateTreeMode = 'binary' | 'unilevel';
export type NodeQualificationStatus = 'QUALIFIED' | 'TRADING_ONLY' | 'INACTIVE';
export type NodeBinarySide = 'ROOT' | 'LEFT' | 'RIGHT' | null;

export interface DynamicAffiliateTreeOptions {
  mode?: string;
  rootUserId?: string;
  maxDepth?: number | string;
  search?: string;
}

export interface DynamicAffiliateTreeNode {
  userId: string;
  userCode: string;
  displayName: string;
  maskedEmail: string;
  rankLevel: number;
  rankTitle: string;
  qualificationStatus: NodeQualificationStatus;
  personalQualifyingUsd: string;
  personalTradingPoolUsd: string;
  subtreeTotalQualifyingUsd: string;
  subtreeTradingPoolUsd: string;
  directActiveCount: number;
  depth: number;
  binarySide: NodeBinarySide;
  hasMoreChildren: boolean;
  childrenCount: number;
  children: DynamicAffiliateTreeNode[];
}

export interface DynamicAffiliateSearchMatch {
  userId: string;
  userCode: string;
  displayName: string;
  maskedEmail: string;
  rankLevel: number;
  rankTitle: string;
  qualificationStatus: NodeQualificationStatus;
  personalQualifyingUsd: string;
  personalTradingPoolUsd: string;
  subtreeTotalQualifyingUsd: string;
  depth: number;
  binarySide: NodeBinarySide;
}

export interface DynamicAffiliateTreeOverview {
  mode: AffiliateTreeMode;
  authenticatedUserId: string;
  rootUserId: string;
  maxDepth: number;
  totalTeamQualifyingVolumeUsd: string;
  leftLegQualifyingVolumeUsd: string;
  rightLegQualifyingVolumeUsd: string;
  totalTeamTradingPoolVolumeUsd: string;
  totalTeamMembersCount: number;
  activeQualifyingMembersCount: number;
  binaryMatchingEnabled: false;
  binaryMatchingUsd: '0.00000000';
  root: DynamicAffiliateTreeNode;
  searchMatches: DynamicAffiliateSearchMatch[];
  generatedAt: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SEARCH_RESULTS = 25;
const MAX_TRAVERSAL_DEPTH = 64;

export function maskEmail(rawEmail: string | null | undefined): string {
  const email = String(rawEmail || '').trim();
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return '***';
  const local = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1);
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

function normalizeMode(rawMode?: string): AffiliateTreeMode {
  const cleaned = String(rawMode || 'binary').trim().toLowerCase();
  return cleaned === 'unilevel' ? 'unilevel' : 'binary';
}

function normalizeMaxDepth(rawDepth?: number | string): number {
  if (rawDepth === undefined || rawDepth === null || rawDepth === '') return 4;
  const parsed = Number(rawDepth);
  if (!Number.isFinite(parsed)) return 4;
  const rounded = Math.floor(parsed);
  if (rounded < 1) return 1;
  if (rounded > 16) return 16;
  return rounded;
}

interface SubtreeEdgeRow {
  user_id: string;
  parent_id: string | null;
  depth: number;
  binary_side: string | null;
  top_leg_side: string | null;
}

interface ProfileRankRow {
  id: string;
  public_id: string;
  full_name: string | null;
  email: string | null;
  rank_level: number;
  rank_title: string | null;
}

function buildSubtreeCteSql(mode: AffiliateTreeMode): string {
  if (mode === 'binary') {
    return `
      WITH RECURSIVE tree AS (
        SELECT
          $1::uuid AS user_id,
          NULL::uuid AS parent_id,
          0 AS depth,
          'ROOT'::text AS binary_side,
          'ROOT'::text AS top_leg_side,
          ARRAY[$1::uuid] AS path
        UNION ALL
        SELECT
          bp.user_id,
          bp.parent_user_id AS parent_id,
          t.depth + 1 AS depth,
          UPPER(bp.side)::text AS binary_side,
          CASE
            WHEN t.depth = 0 THEN UPPER(bp.side)::text
            ELSE t.top_leg_side
          END AS top_leg_side,
          t.path || bp.user_id
        FROM tree t
        INNER JOIN binary_placements bp
          ON bp.parent_user_id = t.user_id
         AND UPPER(bp.side) IN ('LEFT', 'RIGHT')
         AND UPPER(bp.status) = 'PLACED'
        WHERE t.depth < ${MAX_TRAVERSAL_DEPTH}
          AND NOT (bp.user_id = ANY(t.path))
      )
      SELECT user_id, parent_id, depth, binary_side, top_leg_side
      FROM tree
      ORDER BY depth ASC, CASE WHEN binary_side = 'LEFT' THEN 0 WHEN binary_side = 'RIGHT' THEN 1 ELSE 2 END ASC, user_id ASC
    `;
  }

  return `
    WITH RECURSIVE tree AS (
      SELECT
        $1::uuid AS user_id,
        NULL::uuid AS parent_id,
        0 AS depth,
        'ROOT'::text AS binary_side,
        'ROOT'::text AS top_leg_side,
        ARRAY[$1::uuid] AS path
      UNION ALL
      SELECT
        ur.user_id,
        ur.sponsor_user_id AS parent_id,
        t.depth + 1 AS depth,
        NULL::text AS binary_side,
        NULL::text AS top_leg_side,
        t.path || ur.user_id
      FROM tree t
      INNER JOIN user_referrals ur
        ON ur.sponsor_user_id = t.user_id
      WHERE t.depth < ${MAX_TRAVERSAL_DEPTH}
        AND NOT (ur.user_id = ANY(t.path))
    )
    SELECT user_id, parent_id, depth, binary_side, top_leg_side
    FROM tree
    ORDER BY depth ASC, user_id ASC
  `;
}

async function assertRootAuthorizedInClient(
  client: DatabaseClient,
  authenticatedUserId: string,
  requestedRootUserId: string,
  mode: AffiliateTreeMode
): Promise<void> {
  if (requestedRootUserId === authenticatedUserId) return;

  if (!UUID_REGEX.test(requestedRootUserId)) {
    const err: any = new Error(
      `INVALID_ROOT_USER_ID: '${requestedRootUserId}' is not a valid UUID.`
    );
    err.code = 'INVALID_ROOT_USER_ID';
    err.statusCode = 400;
    throw err;
  }

  const authSql =
    mode === 'binary'
      ? `
        WITH RECURSIVE allowed AS (
          SELECT $1::uuid AS user_id, 0 AS depth, ARRAY[$1::uuid] AS path
          UNION ALL
          SELECT bp.user_id, a.depth + 1, a.path || bp.user_id
          FROM allowed a
          INNER JOIN binary_placements bp
            ON bp.parent_user_id = a.user_id
           AND UPPER(bp.side) IN ('LEFT', 'RIGHT')
           AND UPPER(bp.status) = 'PLACED'
          WHERE a.depth < ${MAX_TRAVERSAL_DEPTH}
            AND NOT (bp.user_id = ANY(a.path))
        )
        SELECT 1 AS ok FROM allowed WHERE user_id = $2::uuid LIMIT 1
      `
      : `
        WITH RECURSIVE allowed AS (
          SELECT $1::uuid AS user_id, 0 AS depth, ARRAY[$1::uuid] AS path
          UNION ALL
          SELECT ur.user_id, a.depth + 1, a.path || ur.user_id
          FROM allowed a
          INNER JOIN user_referrals ur
            ON ur.sponsor_user_id = a.user_id
          WHERE a.depth < ${MAX_TRAVERSAL_DEPTH}
            AND NOT (ur.user_id = ANY(a.path))
        )
        SELECT 1 AS ok FROM allowed WHERE user_id = $2::uuid LIMIT 1
      `;

  const check = await client.query<{ ok: number }>(authSql, [
    authenticatedUserId,
    requestedRootUserId,
  ]);

  if (check.rows.length === 0) {
    const err: any = new Error(
      `FORBIDDEN_SUBTREE_ACCESS: Requested rootUserId is outside your authorized ${mode} downline subtree.`
    );
    err.code = 'FORBIDDEN_SUBTREE_ACCESS';
    err.statusCode = 403;
    throw err;
  }
}

export async function getDynamicAffiliateTreeOverviewInClient(
  client: DatabaseClient,
  authenticatedUserId: string,
  options?: DynamicAffiliateTreeOptions
): Promise<DynamicAffiliateTreeOverview> {
  const mode = normalizeMode(options?.mode);
  const maxDepth = normalizeMaxDepth(options?.maxDepth);
  const effectiveRootUserId = String(options?.rootUserId || authenticatedUserId).trim();
  const searchQuery = String(options?.search || '').trim().toLowerCase();

  // 1. Authorization check: requested root must equal authenticated user or be inside their downline
  await assertRootAuthorizedInClient(client, authenticatedUserId, effectiveRootUserId, mode);

  // 2. Verify root exists
  const rootExists = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE id = $1::uuid LIMIT 1`,
    [effectiveRootUserId]
  );
  if (rootExists.rows.length === 0) {
    const err: any = new Error(`USER_NOT_FOUND: User '${effectiveRootUserId}' does not exist.`);
    err.code = 'USER_NOT_FOUND';
    err.statusCode = 404;
    throw err;
  }

  // 3. Cycle-safe recursive CTE traversal of the subtree rooted at effectiveRootUserId
  const cteRes = await client.query<SubtreeEdgeRow>(buildSubtreeCteSql(mode), [
    effectiveRootUserId,
  ]);

  // Deduplicate defensively by keeping the shallowest entry per user_id
  const nodeMetaMap = new Map<
    string,
    {
      userId: string;
      parentId: string | null;
      depth: number;
      binarySide: NodeBinarySide;
      topLegSide: string | null;
    }
  >();
  const childrenByParent = new Map<string, string[]>();

  for (const row of cteRes.rows) {
    if (nodeMetaMap.has(row.user_id)) continue;
    const rawSide = row.binary_side ? String(row.binary_side).toUpperCase() : null;
    const binarySide: NodeBinarySide =
      rawSide === 'ROOT' || rawSide === 'LEFT' || rawSide === 'RIGHT' ? rawSide : null;

    nodeMetaMap.set(row.user_id, {
      userId: row.user_id,
      parentId: row.parent_id,
      depth: Number(row.depth),
      binarySide,
      topLegSide: row.top_leg_side,
    });

    if (row.parent_id) {
      let arr = childrenByParent.get(row.parent_id);
      if (!arr) {
        arr = [];
        childrenByParent.set(row.parent_id, arr);
      }
      arr.push(row.user_id);
    }
  }

  const subtreeUserIds = Array.from(nodeMetaMap.keys());

  // 4. Batch-load user profiles, rank labels, and direct referral edges (zero N+1)
  const profilesRes = await client.query<ProfileRankRow>(
    `
    SELECT
      u.id,
      COALESCE(u.public_id, '') AS public_id,
      COALESCE(u.full_name, u.public_id, 'Operator') AS full_name,
      u.email,
      COALESCE(ur.current_rank_level, 0)::int AS rank_level,
      COALESCE(ulr.rank_name, 'Initiate Member') AS rank_title
    FROM users u
    LEFT JOIN user_unilevel_ranks ur ON ur.user_id = u.id
    LEFT JOIN unilevel_leadership_ranks ulr ON ulr.rank_level = COALESCE(ur.current_rank_level, 0)
    WHERE u.id = ANY($1::uuid[])
    `,
    [subtreeUserIds]
  );

  const profileMap = new Map<string, ProfileRankRow>();
  for (const p of profilesRes.rows) {
    profileMap.set(p.id, p);
  }

  const directEdgesRes = await client.query<{ sponsor_user_id: string; user_id: string }>(
    `
    SELECT sponsor_user_id, user_id
    FROM user_referrals
    WHERE sponsor_user_id = ANY($1::uuid[])
    `,
    [subtreeUserIds]
  );

  const directChildIdsBySponsor = new Map<string, string[]>();
  const stakeUserIdSet = new Set<string>(subtreeUserIds);
  for (const edge of directEdgesRes.rows) {
    let arr = directChildIdsBySponsor.get(edge.sponsor_user_id);
    if (!arr) {
      arr = [];
      directChildIdsBySponsor.set(edge.sponsor_user_id, arr);
    }
    arr.push(edge.user_id);
    stakeUserIdSet.add(edge.user_id);
  }

  // 5. Batch-load canonical qualifying stake & non-qualifying Trading Pool (zero N+1)
  const qsPolicy = await getQualifyingStakePolicy(client);
  const stakeMap: Map<string, QualifyingStakeBreakdown> = await getBatchQualifyingStakeBreakdowns(
    client,
    Array.from(stakeUserIdSet),
    qsPolicy
  );

  // 6. Compute direct active counts in O(E) memory
  const directActiveCountMap = new Map<string, number>();
  for (const [sponsorId, childIds] of directChildIdsBySponsor.entries()) {
    let activeCount = 0;
    for (const cid of childIds) {
      const s = stakeMap.get(cid);
      if (s && s.qualifyingStakeScaled >= qsPolicy.minActiveSponsorQualifyingScaled) {
        activeCount++;
      }
    }
    directActiveCountMap.set(sponsorId, activeCount);
  }

  // 7. Bottom-up exact BigInt volume roll-up (deepest nodes first)
  const orderedByDepthDesc = Array.from(nodeMetaMap.values()).sort((a, b) => b.depth - a.depth);
  const subtreeQualScaledMap = new Map<string, bigint>();
  const subtreeTradeScaledMap = new Map<string, bigint>();

  let totalTeamMembersCount = 0;
  let activeQualifyingMembersCount = 0;

  for (const meta of orderedByDepthDesc) {
    const ownStake = stakeMap.get(meta.userId);
    const ownQual = ownStake?.qualifyingStakeScaled ?? 0n;
    const ownTrade = ownStake?.tradingPoolActiveScaled ?? 0n;

    if (meta.userId !== effectiveRootUserId) {
      totalTeamMembersCount++;
      if (ownQual > 0n) {
        activeQualifyingMembersCount++;
      }
    }

    let rollQual = ownQual;
    let rollTrade = ownTrade;
    const childIds = childrenByParent.get(meta.userId) || [];
    for (const cid of childIds) {
      rollQual += subtreeQualScaledMap.get(cid) ?? 0n;
      rollTrade += subtreeTradeScaledMap.get(cid) ?? 0n;
    }

    subtreeQualScaledMap.set(meta.userId, rollQual);
    subtreeTradeScaledMap.set(meta.userId, rollTrade);
  }

  // 8. Compute root summary metrics (strictly downline — excluding root personal stake)
  const rootOwnStake = stakeMap.get(effectiveRootUserId);
  const rootOwnQual = rootOwnStake?.qualifyingStakeScaled ?? 0n;
  const rootOwnTrade = rootOwnStake?.tradingPoolActiveScaled ?? 0n;
  const totalTeamQualifyingScaled =
    (subtreeQualScaledMap.get(effectiveRootUserId) ?? 0n) - rootOwnQual;
  const totalTeamTradingScaled =
    (subtreeTradeScaledMap.get(effectiveRootUserId) ?? 0n) - rootOwnTrade;

  // Always compute Left/Right binary leg qualifying volumes from binary_placements for consistency
  let leftLegQualScaled = 0n;
  let rightLegQualScaled = 0n;

  if (mode === 'binary') {
    const rootChildren = childrenByParent.get(effectiveRootUserId) || [];
    for (const cid of rootChildren) {
      const meta = nodeMetaMap.get(cid);
      const legVol = subtreeQualScaledMap.get(cid) ?? 0n;
      if (meta?.binarySide === 'LEFT') leftLegQualScaled += legVol;
      else if (meta?.binarySide === 'RIGHT') rightLegQualScaled += legVol;
    }
  } else {
    // In unilevel mode, also query root's binary placement legs in a single cycle-safe CTE
    const binLegsRes = await client.query<{ user_id: string; top_leg_side: string }>(
      `
      WITH RECURSIVE btree AS (
        SELECT
          bp.user_id,
          UPPER(bp.side)::text AS top_leg_side,
          1 AS depth,
          ARRAY[$1::uuid, bp.user_id] AS path
        FROM binary_placements bp
        WHERE bp.parent_user_id = $1::uuid
          AND UPPER(bp.side) IN ('LEFT', 'RIGHT')
          AND UPPER(bp.status) = 'PLACED'
        UNION ALL
        SELECT
          bp.user_id,
          bt.top_leg_side,
          bt.depth + 1,
          bt.path || bp.user_id
        FROM btree bt
        INNER JOIN binary_placements bp
          ON bp.parent_user_id = bt.user_id
         AND UPPER(bp.side) IN ('LEFT', 'RIGHT')
         AND UPPER(bp.status) = 'PLACED'
        WHERE bt.depth < ${MAX_TRAVERSAL_DEPTH}
          AND NOT (bp.user_id = ANY(bt.path))
      )
      SELECT user_id, top_leg_side FROM btree
      `,
      [effectiveRootUserId]
    );

    const missingBinaryIds: string[] = [];
    for (const r of binLegsRes.rows) {
      if (!stakeMap.has(r.user_id)) missingBinaryIds.push(r.user_id);
    }
    if (missingBinaryIds.length > 0) {
      const extraMap = await getBatchQualifyingStakeBreakdowns(
        client,
        Array.from(new Set(missingBinaryIds)),
        qsPolicy
      );
      for (const [k, v] of extraMap.entries()) {
        stakeMap.set(k, v);
      }
    }

    const seenBin = new Set<string>();
    for (const r of binLegsRes.rows) {
      if (seenBin.has(r.user_id)) continue;
      seenBin.add(r.user_id);
      const q = stakeMap.get(r.user_id)?.qualifyingStakeScaled ?? 0n;
      if (r.top_leg_side === 'LEFT') leftLegQualScaled += q;
      else if (r.top_leg_side === 'RIGHT') rightLegQualScaled += q;
    }
  }

  const getQualificationStatus = (
    qualScaled: bigint,
    tradeScaled: bigint
  ): NodeQualificationStatus => {
    if (qualScaled > 0n) return 'QUALIFIED';
    if (tradeScaled > 0n) return 'TRADING_ONLY';
    return 'INACTIVE';
  };

  // 9. Build nested tree up to maxDepth
  const buildNode = (userId: string): DynamicAffiliateTreeNode => {
    const meta = nodeMetaMap.get(userId)!;
    const profile = profileMap.get(userId);
    const ownStake = stakeMap.get(userId);
    const ownQual = ownStake?.qualifyingStakeScaled ?? 0n;
    const ownTrade = ownStake?.tradingPoolActiveScaled ?? 0n;
    const subQual = subtreeQualScaledMap.get(userId) ?? ownQual;
    const subTrade = subtreeTradeScaledMap.get(userId) ?? ownTrade;
    const directChildIds = [...(childrenByParent.get(userId) || [])];

    // Deterministic sorting
    if (mode === 'binary') {
      directChildIds.sort((a, b) => {
        const sa = nodeMetaMap.get(a)?.binarySide === 'LEFT' ? 0 : 1;
        const sb = nodeMetaMap.get(b)?.binarySide === 'LEFT' ? 0 : 1;
        return sa - sb;
      });
    } else {
      directChildIds.sort((a, b) => {
        const va = subtreeQualScaledMap.get(a) ?? 0n;
        const vb = subtreeQualScaledMap.get(b) ?? 0n;
        if (vb !== va) return vb > va ? 1 : -1;
        const ca = profileMap.get(a)?.public_id || '';
        const cb = profileMap.get(b)?.public_id || '';
        return ca.localeCompare(cb);
      });
    }

    const canExpand = meta.depth < maxDepth;
    const children = canExpand ? directChildIds.map((cid) => buildNode(cid)) : [];

    return {
      userId,
      userCode: profile?.public_id || '',
      displayName: profile?.full_name || profile?.public_id || 'Operator',
      maskedEmail: maskEmail(profile?.email),
      rankLevel: Number(profile?.rank_level || 0),
      rankTitle: profile?.rank_title || 'Initiate Member',
      qualificationStatus: getQualificationStatus(ownQual, ownTrade),
      personalQualifyingUsd: formatScaledBigInt(ownQual),
      personalTradingPoolUsd: formatScaledBigInt(ownTrade),
      subtreeTotalQualifyingUsd: formatScaledBigInt(subQual),
      subtreeTradingPoolUsd: formatScaledBigInt(subTrade),
      directActiveCount: directActiveCountMap.get(userId) ?? 0,
      depth: meta.depth,
      binarySide: meta.binarySide,
      hasMoreChildren: !canExpand && directChildIds.length > 0,
      childrenCount: directChildIds.length,
      children,
    };
  };

  // 10. Search across entire authorized subtree (capped at 25 matches)
  const searchMatches: DynamicAffiliateSearchMatch[] = [];
  if (searchQuery.length > 0) {
    for (const meta of nodeMetaMap.values()) {
      if (searchMatches.length >= MAX_SEARCH_RESULTS) break;
      const profile = profileMap.get(meta.userId);
      const userCode = profile?.public_id || '';
      const displayName = profile?.full_name || userCode || 'Operator';
      const maskedEmail = maskEmail(profile?.email);

      if (
        userCode.toLowerCase().includes(searchQuery) ||
        displayName.toLowerCase().includes(searchQuery) ||
        maskedEmail.toLowerCase().includes(searchQuery)
      ) {
        const ownStake = stakeMap.get(meta.userId);
        const ownQual = ownStake?.qualifyingStakeScaled ?? 0n;
        const ownTrade = ownStake?.tradingPoolActiveScaled ?? 0n;
        const subQual = subtreeQualScaledMap.get(meta.userId) ?? ownQual;
        searchMatches.push({
          userId: meta.userId,
          userCode,
          displayName,
          maskedEmail,
          rankLevel: Number(profile?.rank_level || 0),
          rankTitle: profile?.rank_title || 'Initiate Member',
          qualificationStatus: getQualificationStatus(ownQual, ownTrade),
          personalQualifyingUsd: formatScaledBigInt(ownQual),
          personalTradingPoolUsd: formatScaledBigInt(ownTrade),
          subtreeTotalQualifyingUsd: formatScaledBigInt(subQual),
          depth: meta.depth,
          binarySide: meta.binarySide,
        });
      }
    }
  }

  return {
    mode,
    authenticatedUserId,
    rootUserId: effectiveRootUserId,
    maxDepth,
    totalTeamQualifyingVolumeUsd: formatScaledBigInt(
      totalTeamQualifyingScaled > 0n ? totalTeamQualifyingScaled : 0n
    ),
    leftLegQualifyingVolumeUsd: formatScaledBigInt(leftLegQualScaled),
    rightLegQualifyingVolumeUsd: formatScaledBigInt(rightLegQualScaled),
    totalTeamTradingPoolVolumeUsd: formatScaledBigInt(
      totalTeamTradingScaled > 0n ? totalTeamTradingScaled : 0n
    ),
    totalTeamMembersCount,
    activeQualifyingMembersCount,
    binaryMatchingEnabled: false,
    binaryMatchingUsd: '0.00000000',
    root: buildNode(effectiveRootUserId),
    searchMatches,
    generatedAt: new Date().toISOString(),
  };
}

export async function getDynamicAffiliateTreeOverview(
  authenticatedUserId: string,
  options?: DynamicAffiliateTreeOptions
): Promise<DynamicAffiliateTreeOverview> {
  const db = await getDb();
  return getDynamicAffiliateTreeOverviewInClient(db, authenticatedUserId, options);
}
