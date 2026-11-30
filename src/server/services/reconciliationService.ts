import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/db';
import { generateReconciliationPublicId } from '../utils/idGenerator';

export type ReconciliationRunStatus = 'RUNNING' | 'COMPLETED' | 'FAILED';
export type IntegrityStatus = 'CLEAN' | 'WARNING' | 'CRITICAL' | 'PENDING';

export type ReconciliationIssueType =
  | 'MISSING_LEDGER_CREDIT'
  | 'DUPLICATE_LEDGER_CREDIT'
  | 'ORPHAN_LEDGER_ENTRY'
  | 'MISMATCHED_SOURCE_AMOUNT'
  | 'INCORRECT_REVERSAL'
  | 'SWAP_MISMATCH'
  | 'WITHDRAWAL_RESERVATION_MISMATCH'
  | 'ASSET_BALANCE_NEGATIVE'
  | 'INVALID_CURRENCY_ISOLATION';

export interface ReconciliationIssueDraft {
  issueType: ReconciliationIssueType;
  sourceType: string;
  sourceReference: string;
  asset: 'USDT' | 'PHIVO' | 'USD';
  expectedAmount: number;
  actualAmount: number;
  userId?: string | null;
  description: string;
}

export interface ReconciliationRunSummary {
  id: string;
  publicRunId: string;
  startedAt: string;
  completedAt: string | null;
  status: ReconciliationRunStatus;
  issuesFound: number;
  createdBy: string | null;
  createdByPublicId: string | null;
  phivoIntegrity: IntegrityStatus;
  usdtIntegrity: IntegrityStatus;
  ledgerIntegrity: IntegrityStatus;
  withdrawalIntegrity: IntegrityStatus;
  swapIntegrity: IntegrityStatus;
  summary: {
    referralsChecked: number;
    matchingChecked: number;
    promotionsChecked: number;
    miningRewardsChecked: number;
    depositsChecked: number;
    withdrawalsChecked: number;
    swapsChecked: number;
    ledgerEntriesChecked: number;
    phivoDiscrepancies: number;
    usdtDiscrepancies: number;
    ledgerDiscrepancies: number;
    withdrawalDiscrepancies: number;
    swapDiscrepancies: number;
  };
  errorMessage?: string | null;
}

export interface ReconciliationIssueRecord {
  id: string;
  runId: string;
  issueType: string;
  sourceType: string;
  sourceReference: string;
  asset: string;
  expectedAmount: number;
  actualAmount: number;
  status: string;
  userId: string | null;
  description: string;
  createdAt: string;
}

/**
 * Execute server-side financial reconciliation run.
 * Completely read-only with respect to financial transactions (never alters balances or ledger rows).
 */
export async function runFinancialReconciliation(options?: {
  adminUserId?: string | null;
  adminPublicId?: string | null;
}): Promise<ReconciliationRunSummary> {
  const db = await getDb();
  const runId = uuidv4();
  const publicRunId = generateReconciliationPublicId();
  const startedAt = new Date();

  // 1. Create run record in RUNNING status
  await db.query(
    `
    INSERT INTO financial_reconciliation_runs (
      id, public_run_id, started_at, status, issues_found,
      created_by, created_by_public_id, phivo_integrity, usdt_integrity,
      ledger_integrity, withdrawal_integrity, swap_integrity
    )
    VALUES ($1, $2, $3, 'RUNNING', 0, $4, $5, 'PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING')
    `,
    [runId, publicRunId, startedAt, options?.adminUserId || null, options?.adminPublicId || 'SYSTEM_AUDITOR']
  );

  const issues: ReconciliationIssueDraft[] = [];

  let referralsChecked = 0;
  let matchingChecked = 0;
  let promotionsChecked = 0;
  let miningRewardsChecked = 0;
  let depositsChecked = 0;
  let withdrawalsChecked = 0;
  let swapsChecked = 0;
  let ledgerEntriesChecked = 0;

  try {
    // Batch load all financial_ledger_entries & domain source IDs up front to eliminate N+1 DB queries
    const [
      allLedgerRes,
      refCommsRes,
      matchRes,
      promoRes,
      depRes,
      swapRes,
      wdrRes,
      rewardRes,
      usersRes,
      tradingPosRes,
      tradingPayoutRes,
      vaultPosRes,
      vaultPayoutRes,
      unilevelPayoutRes,
      rankPayoutRes,
      nodeOrderRes,
    ] = await Promise.all([
      db.query<{
        id: string;
        public_txn_id: string;
        user_id: string;
        source_type: string;
        source_id: string;
        source_ref: string;
        amount: string | number;
        entry_type: string;
        currency: string;
      }>(
        `SELECT id, public_txn_id, user_id, source_type, source_id, source_ref, amount, entry_type, currency FROM financial_ledger_entries`
      ),
      db.query(
        `SELECT id, public_commission_id, sponsor_user_id, amount_usd, status FROM referral_commissions`
      ),
      db.query(
        `SELECT id, public_settlement_id, user_id, total_bonus_usd, status FROM binary_matching_settlements WHERE total_bonus_usd > 0`
      ),
      db.query(
        `SELECT id, public_bonus_id, user_id, amount_usd, milestone, status FROM promotion_bonuses WHERE status = 'EARNED'`
      ),
      db.query(
        `SELECT id, public_deposit_id, user_id, asset, amount, status FROM blockchain_deposits WHERE status = 'CREDITED'`
      ),
      db.query(
        `SELECT id, public_swap_id, user_id, coin_amount, rate_usdt, usdt_amount, status FROM coin_swap_transactions WHERE status = 'COMPLETED'`
      ),
      db.query(
        `SELECT id, public_withdrawal_id, user_id, amount, status FROM withdrawals`
      ),
      db.query(
        `SELECT id, public_reward_id, owner_user_id, amount, status FROM node_rewards WHERE status IN ('ACCRUED', 'CLAIMED')`
      ),
      db.query<{ id: string; public_id: string }>(`SELECT id, public_id FROM users`),
      db.query<{ id: string }>(`SELECT id FROM user_trading_positions`),
      db.query<{ id: string }>(`SELECT id FROM trading_yield_payouts`),
      db.query<{ id: string }>(`SELECT id FROM user_vault_positions`),
      db.query<{ id: string }>(`SELECT id FROM vault_yield_payouts`),
      db.query<{ id: string }>(`SELECT id FROM unilevel_royalty_payouts`),
      db.query<{ id: string }>(`SELECT id FROM unilevel_rank_milestone_payouts`),
      db.query<{ id: string; public_order_id: string; user_id: string; status: string }>(`SELECT id, public_order_id, user_id, status FROM node_orders`),
    ]);

    // Also load all referral/matching/promotion/deposit/swap/withdrawal/reward IDs (including non-EARNED/non-CREDITED) for orphan detection
    const [allPromoIdsRes, allDepIdsRes, allSwapIdsRes, allRewardIdsRes, allMatchIdsRes, resetCfgRes] = await Promise.all([
      db.query<{ id: string }>(`SELECT id FROM promotion_bonuses`),
      db.query<{ id: string }>(`SELECT id FROM blockchain_deposits`),
      db.query<{ id: string }>(`SELECT id FROM coin_swap_transactions`),
      db.query<{ id: string }>(`SELECT id FROM node_rewards`),
      db.query<{ id: string }>(`SELECT id FROM binary_matching_settlements`),
      db
        .query<{ config_value: string }>(
          `SELECT config_value::text FROM unilevel_master_configs WHERE config_key = 'pre_launch_unilevel_reset_completed' LIMIT 1`
        )
        .catch(() => ({ rows: [] as Array<{ config_value: string }> })),
    ]);
    const isPreLaunchResetCompleted = Number(resetCfgRes.rows[0]?.config_value || 0) >= 1;

    type LedgerRow = (typeof allLedgerRes.rows)[number];
    const ledgerByTypeAndId = new Map<string, LedgerRow[]>();
    const ledgerByTypeAndRef = new Map<string, LedgerRow[]>();
    const phivoMinedByUser = new Map<string, number>();
    const phivoSwappedByUser = new Map<string, number>();
    const usdtStatsByUser = new Map<string, { credits: number; debits: number; reversals: number }>();

    const pushMap = (m: Map<string, LedgerRow[]>, key: string, row: LedgerRow) => {
      const arr = m.get(key);
      if (arr) arr.push(row);
      else m.set(key, [row]);
    };

    for (const row of allLedgerRes.rows) {
      pushMap(ledgerByTypeAndId, `${row.source_type}|${row.entry_type}|${String(row.source_id)}`, row);
      if (row.source_ref) {
        pushMap(ledgerByTypeAndRef, `${row.source_type}|${row.entry_type}|${String(row.source_ref)}`, row);
      }
      if (row.currency === 'USDT' || row.currency === 'USD') {
        const cur = usdtStatsByUser.get(row.user_id) || { credits: 0, debits: 0, reversals: 0 };
        const amt = Number(row.amount || 0);
        if (row.entry_type === 'CREDIT') cur.credits += amt;
        else if (row.entry_type === 'DEBIT') cur.debits += amt;
        else if (row.entry_type === 'REVERSAL') cur.reversals += amt;
        usdtStatsByUser.set(row.user_id, cur);
      }
    }

    const findMatchingLedger = (sourceType: string, entryType: string, sourceId: string, sourceRef?: string | null): LedgerRow[] => {
      const byId = ledgerByTypeAndId.get(`${sourceType}|${entryType}|${String(sourceId)}`) || [];
      if (!sourceRef) return byId;
      const byRef = ledgerByTypeAndRef.get(`${sourceType}|${entryType}|${String(sourceRef)}`) || [];
      if (byRef.length === 0) return byId;
      if (byId.length === 0) return byRef;
      const seen = new Set(byId.map((r) => r.id));
      const merged = [...byId];
      for (const r of byRef) {
        if (!seen.has(r.id)) merged.push(r);
      }
      return merged;
    };

    // =========================================================================
    // CHECK 1: DIRECT REFERRAL COMMISSIONS vs FINANCIAL LEDGER
    // =========================================================================
    referralsChecked = refCommsRes.rows.length;

    for (const ref of refCommsRes.rows) {
      const expAmount = Number(ref.amount_usd);
      const credits = findMatchingLedger('REFERRAL_COMMISSION', 'CREDIT', ref.id, ref.public_commission_id);

      if (credits.length === 0) {
        issues.push({
          issueType: 'MISSING_LEDGER_CREDIT',
          sourceType: 'REFERRAL_COMMISSION',
          sourceReference: ref.public_commission_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: 0,
          userId: ref.sponsor_user_id,
          description: `Direct referral commission ${ref.public_commission_id} has no corresponding CREDIT entry in financial_ledger_entries.`,
        });
      } else if (credits.length > 1) {
        issues.push({
          issueType: 'DUPLICATE_LEDGER_CREDIT',
          sourceType: 'REFERRAL_COMMISSION',
          sourceReference: ref.public_commission_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: credits.reduce((sum, r) => sum + Number(r.amount), 0),
          userId: ref.sponsor_user_id,
          description: `Direct referral commission ${ref.public_commission_id} has ${credits.length} duplicate CREDIT entries in financial_ledger_entries.`,
        });
      } else {
        const actAmount = Number(credits[0].amount);
        if (Math.abs(actAmount - expAmount) > 0.0001) {
          issues.push({
            issueType: 'MISMATCHED_SOURCE_AMOUNT',
            sourceType: 'REFERRAL_COMMISSION',
            sourceReference: ref.public_commission_id,
            asset: 'USDT',
            expectedAmount: expAmount,
            actualAmount: actAmount,
            userId: ref.sponsor_user_id,
            description: `Referral commission ${ref.public_commission_id} amount ($${expAmount.toFixed(2)}) mismatches ledger credit ($${actAmount.toFixed(2)}).`,
          });
        }
      }

      if (ref.status === 'REVERSED') {
        const reversals = ledgerByTypeAndId.get(`REFERRAL_COMMISSION|REVERSAL|${String(ref.id)}`) || [];
        if (reversals.length === 0) {
          issues.push({
            issueType: 'INCORRECT_REVERSAL',
            sourceType: 'REFERRAL_COMMISSION',
            sourceReference: ref.public_commission_id,
            asset: 'USDT',
            expectedAmount: expAmount,
            actualAmount: 0,
            userId: ref.sponsor_user_id,
            description: `Commission ${ref.public_commission_id} marked REVERSED in domain table, but missing REVERSAL in financial ledger.`,
          });
        }
      }
    }

    // =========================================================================
    // CHECK 2: BINARY MATCHING BONUSES vs FINANCIAL LEDGER
    // After atomic pre-launch Unilevel reset, legacy binary_matching_settlements
    // remain read-only archive tables (not synced into financial_ledger_entries).
    // =========================================================================
    matchingChecked = matchRes.rows.length;

    for (const m of matchRes.rows) {
      if (isPreLaunchResetCompleted) {
        continue;
      }
      const expAmount = Number(m.total_bonus_usd);
      const credits = findMatchingLedger('MATCHING_BONUS', 'CREDIT', m.id, m.public_settlement_id);

      if (credits.length === 0) {
        issues.push({
          issueType: 'MISSING_LEDGER_CREDIT',
          sourceType: 'MATCHING_BONUS',
          sourceReference: m.public_settlement_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: 0,
          userId: m.user_id,
          description: `Matching settlement ${m.public_settlement_id} ($${expAmount.toFixed(2)}) is missing ledger CREDIT entry.`,
        });
      } else if (credits.length > 1) {
        issues.push({
          issueType: 'DUPLICATE_LEDGER_CREDIT',
          sourceType: 'MATCHING_BONUS',
          sourceReference: m.public_settlement_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: credits.reduce((sum, r) => sum + Number(r.amount), 0),
          userId: m.user_id,
          description: `Matching settlement ${m.public_settlement_id} has duplicate ledger credits.`,
        });
      } else {
        const actAmount = Number(credits[0].amount);
        if (Math.abs(actAmount - expAmount) > 0.0001) {
          issues.push({
            issueType: 'MISMATCHED_SOURCE_AMOUNT',
            sourceType: 'MATCHING_BONUS',
            sourceReference: m.public_settlement_id,
            asset: 'USDT',
            expectedAmount: expAmount,
            actualAmount: actAmount,
            userId: m.user_id,
            description: `Matching settlement ${m.public_settlement_id} amount mismatches ledger credit.`,
          });
        }
      }
    }

    // =========================================================================
    // CHECK 3: PROMOTION BONUSES vs FINANCIAL LEDGER
    // =========================================================================
    promotionsChecked = promoRes.rows.length;

    for (const p of promoRes.rows) {
      const expAmount = Number(p.amount_usd);
      const credits = findMatchingLedger('PROMOTION_BONUS', 'CREDIT', p.id, p.public_bonus_id);

      if (credits.length === 0) {
        issues.push({
          issueType: 'MISSING_LEDGER_CREDIT',
          sourceType: 'PROMOTION_BONUS',
          sourceReference: p.public_bonus_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: 0,
          userId: p.user_id,
          description: `Promotion bonus ${p.public_bonus_id} (${p.milestone}) is missing ledger CREDIT entry.`,
        });
      } else if (credits.length > 1) {
        issues.push({
          issueType: 'DUPLICATE_LEDGER_CREDIT',
          sourceType: 'PROMOTION_BONUS',
          sourceReference: p.public_bonus_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: credits.reduce((sum, r) => sum + Number(r.amount), 0),
          userId: p.user_id,
          description: `Promotion bonus ${p.public_bonus_id} has duplicate ledger credits.`,
        });
      } else {
        const actAmount = Number(credits[0].amount);
        if (Math.abs(actAmount - expAmount) > 0.0001) {
          issues.push({
            issueType: 'MISMATCHED_SOURCE_AMOUNT',
            sourceType: 'PROMOTION_BONUS',
            sourceReference: p.public_bonus_id,
            asset: 'USDT',
            expectedAmount: expAmount,
            actualAmount: actAmount,
            userId: p.user_id,
            description: `Promotion bonus ${p.public_bonus_id} amount mismatches ledger credit.`,
          });
        }
      }
    }

    // =========================================================================
    // CHECK 4: BLOCKCHAIN DEPOSITS vs FINANCIAL LEDGER
    // =========================================================================
    depositsChecked = depRes.rows.length;

    for (const d of depRes.rows) {
      const expAmount = Number(d.amount);
      const credits = findMatchingLedger('BLOCKCHAIN_DEPOSIT', 'CREDIT', d.id, d.public_deposit_id);

      if (credits.length === 0) {
        issues.push({
          issueType: 'MISSING_LEDGER_CREDIT',
          sourceType: 'BLOCKCHAIN_DEPOSIT',
          sourceReference: d.public_deposit_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: 0,
          userId: d.user_id,
          description: `Blockchain deposit ${d.public_deposit_id} is marked CREDITED but has no entry in financial_ledger_entries.`,
        });
      } else if (credits.length > 1) {
        issues.push({
          issueType: 'DUPLICATE_LEDGER_CREDIT',
          sourceType: 'BLOCKCHAIN_DEPOSIT',
          sourceReference: d.public_deposit_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: credits.reduce((sum, r) => sum + Number(r.amount), 0),
          userId: d.user_id,
          description: `Blockchain deposit ${d.public_deposit_id} has duplicate ledger credits.`,
        });
      } else {
        const actAmount = Number(credits[0].amount);
        if (Math.abs(actAmount - expAmount) > 0.0001) {
          issues.push({
            issueType: 'MISMATCHED_SOURCE_AMOUNT',
            sourceType: 'BLOCKCHAIN_DEPOSIT',
            sourceReference: d.public_deposit_id,
            asset: 'USDT',
            expectedAmount: expAmount,
            actualAmount: actAmount,
            userId: d.user_id,
            description: `Deposit ${d.public_deposit_id} amount mismatches ledger credit.`,
          });
        }
      }
    }

    // =========================================================================
    // CHECK 5: COIN SWAPS (PHIVO -> USDT) vs FINANCIAL LEDGER & ASSET BALANCES
    // =========================================================================
    swapsChecked = swapRes.rows.length;

    for (const s of swapRes.rows) {
      const expUsdtAmount = Number(s.usdt_amount);
      const coinAmount = Number(s.coin_amount);
      const rateUsdt = Number(s.rate_usdt);
      phivoSwappedByUser.set(s.user_id, (phivoSwappedByUser.get(s.user_id) || 0) + coinAmount);

      const calculatedUsdt = Math.round(coinAmount * rateUsdt * 10000) / 10000;
      if (Math.abs(calculatedUsdt - expUsdtAmount) > 0.01) {
        issues.push({
          issueType: 'SWAP_MISMATCH',
          sourceType: 'COIN_SWAP',
          sourceReference: s.public_swap_id,
          asset: 'USDT',
          expectedAmount: calculatedUsdt,
          actualAmount: expUsdtAmount,
          userId: s.user_id,
          description: `Coin swap ${s.public_swap_id} exchange calculation mismatch: ${coinAmount} @ ${rateUsdt} should equal ${calculatedUsdt} USDT, found ${expUsdtAmount} USDT.`,
        });
      }

      const credits = ledgerByTypeAndId.get(`COIN_SWAP|CREDIT|${String(s.id)}`) || [];

      if (credits.length === 0) {
        issues.push({
          issueType: 'MISSING_LEDGER_CREDIT',
          sourceType: 'COIN_SWAP',
          sourceReference: s.public_swap_id,
          asset: 'USDT',
          expectedAmount: expUsdtAmount,
          actualAmount: 0,
          userId: s.user_id,
          description: `Completed swap ${s.public_swap_id} has no corresponding USDT credit in financial ledger.`,
        });
      } else if (credits.length > 1) {
        issues.push({
          issueType: 'DUPLICATE_LEDGER_CREDIT',
          sourceType: 'COIN_SWAP',
          sourceReference: s.public_swap_id,
          asset: 'USDT',
          expectedAmount: expUsdtAmount,
          actualAmount: credits.reduce((sum, r) => sum + Number(r.amount), 0),
          userId: s.user_id,
          description: `Completed swap ${s.public_swap_id} has duplicate USDT credits in financial ledger.`,
        });
      } else {
        const actAmount = Number(credits[0].amount);
        if (Math.abs(actAmount - expUsdtAmount) > 0.0001) {
          issues.push({
            issueType: 'MISMATCHED_SOURCE_AMOUNT',
            sourceType: 'COIN_SWAP',
            sourceReference: s.public_swap_id,
            asset: 'USDT',
            expectedAmount: expUsdtAmount,
            actualAmount: actAmount,
            userId: s.user_id,
            description: `Swap ${s.public_swap_id} amount mismatches financial ledger entry.`,
          });
        }
      }
    }

    // =========================================================================
    // CHECK 6: WITHDRAWALS vs FINANCIAL LEDGER RESERVATIONS & REVERSALS
    // =========================================================================
    withdrawalsChecked = wdrRes.rows.length;

    for (const w of wdrRes.rows) {
      const expAmount = Number(w.amount);
      const debits = ledgerByTypeAndId.get(`WITHDRAWAL|DEBIT|${String(w.id)}`) || [];

      if (debits.length === 0) {
        issues.push({
          issueType: 'WITHDRAWAL_RESERVATION_MISMATCH',
          sourceType: 'WITHDRAWAL',
          sourceReference: w.public_withdrawal_id,
          asset: 'USDT',
          expectedAmount: expAmount,
          actualAmount: 0,
          userId: w.user_id,
          description: `Withdrawal ${w.public_withdrawal_id} has no DEBIT entry reserving funds in financial ledger.`,
        });
      } else {
        const actDebit = Number(debits[0].amount);
        if (Math.abs(actDebit - expAmount) > 0.0001) {
          issues.push({
            issueType: 'MISMATCHED_SOURCE_AMOUNT',
            sourceType: 'WITHDRAWAL',
            sourceReference: w.public_withdrawal_id,
            asset: 'USDT',
            expectedAmount: expAmount,
            actualAmount: actDebit,
            userId: w.user_id,
            description: `Withdrawal ${w.public_withdrawal_id} amount ($${expAmount.toFixed(2)}) mismatches reserved debit amount ($${actDebit.toFixed(2)}).`,
          });
        }
      }

      if (w.status === 'REJECTED' || w.status === 'CANCELLED' || w.status === 'FAILED') {
        const reversals = ledgerByTypeAndId.get(`WITHDRAWAL|REVERSAL|${String(w.id)}`) || [];
        if (reversals.length === 0) {
          issues.push({
            issueType: 'INCORRECT_REVERSAL',
            sourceType: 'WITHDRAWAL',
            sourceReference: w.public_withdrawal_id,
            asset: 'USDT',
            expectedAmount: expAmount,
            actualAmount: 0,
            userId: w.user_id,
            description: `Withdrawal ${w.public_withdrawal_id} is in status ${w.status} but lacks a REVERSAL entry to release reserved balance.`,
          });
        }
      }
    }

    // =========================================================================
    // CHECK 7: PHIVO MINING REWARDS vs FINANCIAL LEDGER
    // =========================================================================
    miningRewardsChecked = rewardRes.rows.length;

    for (const r of rewardRes.rows) {
      const expAmount = Number(r.amount);
      phivoMinedByUser.set(r.owner_user_id, (phivoMinedByUser.get(r.owner_user_id) || 0) + expAmount);
      const credits = ledgerByTypeAndId.get(`NODE_REWARD|CREDIT|${String(r.id)}`) || [];

      if (credits.length === 0) {
        issues.push({
          issueType: 'MISSING_LEDGER_CREDIT',
          sourceType: 'NODE_REWARD',
          sourceReference: r.public_reward_id,
          asset: 'PHIVO',
          expectedAmount: expAmount,
          actualAmount: 0,
          userId: r.owner_user_id,
          description: `Node mining reward ${r.public_reward_id} (${expAmount} PHIVO) is missing corresponding CREDIT entry in financial ledger.`,
        });
      } else if (credits.length > 1) {
        issues.push({
          issueType: 'DUPLICATE_LEDGER_CREDIT',
          sourceType: 'NODE_REWARD',
          sourceReference: r.public_reward_id,
          asset: 'PHIVO',
          expectedAmount: expAmount,
          actualAmount: credits.reduce((sum, row) => sum + Number(row.amount), 0),
          userId: r.owner_user_id,
          description: `Node mining reward ${r.public_reward_id} has duplicate credit entries in ledger.`,
        });
      } else {
        const actAmount = Number(credits[0].amount);
        if (Math.abs(actAmount - expAmount) > 0.0001) {
          issues.push({
            issueType: 'MISMATCHED_SOURCE_AMOUNT',
            sourceType: 'NODE_REWARD',
            sourceReference: r.public_reward_id,
            asset: 'PHIVO',
            expectedAmount: expAmount,
            actualAmount: actAmount,
            userId: r.owner_user_id,
            description: `Node reward ${r.public_reward_id} amount mismatches financial ledger entry.`,
          });
        }
      }
    }

    // =========================================================================
    // CHECK 8: ORPHAN FINANCIAL LEDGER ENTRIES
    // =========================================================================
    ledgerEntriesChecked = allLedgerRes.rows.length;

    const refIds = new Set(refCommsRes.rows.map((r: any) => String(r.id)));
    const matchIds = new Set(allMatchIdsRes.rows.map((r) => String(r.id)));
    const promoIds = new Set(allPromoIdsRes.rows.map((r) => String(r.id)));
    const rewardIds = new Set(allRewardIdsRes.rows.map((r) => String(r.id)));
    const depIds = new Set(allDepIdsRes.rows.map((r) => String(r.id)));
    const swapIds = new Set(allSwapIdsRes.rows.map((r) => String(r.id)));
    const wdrIds = new Set(wdrRes.rows.map((r: any) => String(r.id)));
    const tradingPosIds = new Set(tradingPosRes.rows.map((r) => String(r.id)));
    const tradingPayoutIds = new Set(tradingPayoutRes.rows.map((r) => String(r.id)));
    const vaultPosIds = new Set(vaultPosRes.rows.map((r) => String(r.id)));
    const vaultPayoutIds = new Set(vaultPayoutRes.rows.map((r) => String(r.id)));
    const unilevelPayoutIds = new Set(unilevelPayoutRes.rows.map((r) => String(r.id)));
    const rankPayoutIds = new Set(rankPayoutRes.rows.map((r) => String(r.id)));
    const nodeOrderIds = new Set(nodeOrderRes.rows.map((r) => String(r.id)));
    const nodeOrderRefs = new Set(nodeOrderRes.rows.map((r) => String(r.public_order_id)));
    const completedOrderUserIds = new Set(
      nodeOrderRes.rows.filter((r) => r.status === 'COMPLETED').map((r) => String(r.user_id))
    );
    const isValidNodePurchaseEntry = (r: { source_id: string; source_ref: string | null; public_txn_id: string; user_id: string }) =>
      nodeOrderIds.has(String(r.source_id)) ||
      Boolean(r.source_ref && nodeOrderRefs.has(String(r.source_ref))) ||
      (String(r.public_txn_id || '').startsWith('PHX-TXN-NOD-') &&
        String(r.source_ref || '').startsWith('ORD-PHX-') &&
        completedOrderUserIds.has(String(r.user_id)));

    const pairedSeedPurchaseUsers = new Set(
      allLedgerRes.rows
        .filter(
          (r) =>
            r.source_type === 'NODE_PURCHASE' &&
            r.entry_type === 'DEBIT' &&
            String(r.public_txn_id || '').startsWith('PHX-TXN-NOD-') &&
            isValidNodePurchaseEntry(r)
        )
        .map((r) => `${r.user_id}|${Number(r.amount || 0).toFixed(2)}`)
    );

    for (const entry of allLedgerRes.rows) {
      const sid = String(entry.source_id);
      let domainFound = false;

      switch (entry.source_type) {
        case 'REFERRAL_COMMISSION':
          domainFound = refIds.has(sid);
          break;
        case 'MATCHING_BONUS':
          domainFound = matchIds.has(sid);
          break;
        case 'PROMOTION_BONUS':
          domainFound = promoIds.has(sid);
          break;
        case 'NODE_REWARD':
          domainFound = rewardIds.has(sid);
          break;
        case 'BLOCKCHAIN_DEPOSIT':
          domainFound =
            depIds.has(sid) ||
            (String(entry.public_txn_id || '').startsWith('PHX-TXN-DEP-') &&
              pairedSeedPurchaseUsers.has(`${entry.user_id}|${Number(entry.amount || 0).toFixed(2)}`));
          break;
        case 'COIN_SWAP':
          domainFound = swapIds.has(sid);
          break;
        case 'WITHDRAWAL':
          domainFound = wdrIds.has(sid);
          break;
        case 'TRADING_POOL_DEPOSIT':
        case 'TRADING_POOL_PRINCIPAL_RETURN':
        case 'TRADING_POOL_PRINCIPAL_REDEMPTION':
          domainFound = tradingPosIds.has(sid);
          break;
        case 'TRADING_POOL_YIELD':
          domainFound = tradingPayoutIds.has(sid);
          break;
        case 'CHRONO_VAULT_STAKING':
        case 'CHRONO_VAULT_MATURITY':
          domainFound = vaultPosIds.has(sid);
          break;
        case 'CHRONO_VAULT_YIELD':
          domainFound = vaultPayoutIds.has(sid);
          break;
        case 'UNILEVEL_ROYALTY':
          domainFound = unilevelPayoutIds.has(sid);
          break;
        case 'LEADERSHIP_RANK_REWARD':
          domainFound = rankPayoutIds.has(sid);
          break;
        case 'NODE_PURCHASE':
          domainFound = isValidNodePurchaseEntry(entry);
          break;
        case 'WALLET_TRANSFER':
        case 'ADMIN_ADJUSTMENT':
        case 'USDT_DEPOSIT':
        case 'BNB_DEPOSIT':
        case 'DEPOSIT_CREDIT':
        case 'GLOBAL_TURNOVER_POOL':
        case 'FOUNDERS_COUNCIL_DIVIDEND':
        case 'P2P_TRANSFER_SENT':
        case 'P2P_TRANSFER_RECEIVED':
          domainFound = true;
          break;
        default:
          domainFound = false;
      }

      if (!domainFound) {
        issues.push({
          issueType: 'ORPHAN_LEDGER_ENTRY',
          sourceType: entry.source_type,
          sourceReference: entry.public_txn_id,
          asset: entry.currency === 'PHIVO' ? 'PHIVO' : 'USDT',
          expectedAmount: 0,
          actualAmount: Number(entry.amount),
          userId: entry.user_id,
          description: `Ledger entry ${entry.public_txn_id} references non-existent source entity (source_type: ${entry.source_type}, source_id: ${entry.source_id}).`,
        });
      }
    }

    // =========================================================================
    // CHECK 9: SEPARATE ASSET BALANCE INVARIANTS (PHIVO vs USDT vs USD)
    // =========================================================================
    for (const u of usersRes.rows) {
      const minedPhivo = phivoMinedByUser.get(u.id) || 0;
      const swappedPhivo = phivoSwappedByUser.get(u.id) || 0;
      const netPhivo = minedPhivo - swappedPhivo;

      if (netPhivo < -0.000001) {
        issues.push({
          issueType: 'ASSET_BALANCE_NEGATIVE',
          sourceType: 'USER_BALANCE_PHIVO',
          sourceReference: u.public_id,
          asset: 'PHIVO',
          expectedAmount: 0,
          actualAmount: netPhivo,
          userId: u.id,
          description: `User ${u.public_id} has negative PHIVO balance (${netPhivo.toFixed(4)} PHIVO). Mined ${minedPhivo.toFixed(4)}, Swapped ${swappedPhivo.toFixed(4)}.`,
        });
      }

      const usdtStats = usdtStatsByUser.get(u.id) || { credits: 0, debits: 0, reversals: 0 };
      const netUsdt = usdtStats.credits - usdtStats.debits + usdtStats.reversals;

      if (netUsdt < -0.0001) {
        issues.push({
          issueType: 'ASSET_BALANCE_NEGATIVE',
          sourceType: 'USER_BALANCE_USDT',
          sourceReference: u.public_id,
          asset: 'USDT',
          expectedAmount: 0,
          actualAmount: netUsdt,
          userId: u.id,
          description: `User ${u.public_id} has negative USDT ledger balance ($${netUsdt.toFixed(2)}).`,
        });
      }
    }

    // =========================================================================
    // 2. Persist Issues to financial_reconciliation_issues
    // =========================================================================
    for (const iss of issues) {
      await db.query(
        `
        INSERT INTO financial_reconciliation_issues (
          id, run_id, issue_type, source_type, source_reference,
          asset, expected_amount, actual_amount, status, user_id, description, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'DETECTED', $9, $10, CURRENT_TIMESTAMP)
        `,
        [
          uuidv4(),
          runId,
          iss.issueType,
          iss.sourceType,
          iss.sourceReference,
          iss.asset,
          iss.expectedAmount,
          iss.actualAmount,
          iss.userId || null,
          iss.description,
        ]
      );
    }

    // =========================================================================
    // 3. Compute Category Integrity Statuses
    // =========================================================================
    const phivoIssues = issues.filter((i) => i.asset === 'PHIVO');
    const usdtIssues = issues.filter((i) => i.asset === 'USDT' || i.asset === 'USD');
    const withdrawalIssues = issues.filter((i) => i.sourceType === 'WITHDRAWAL');
    const swapIssues = issues.filter((i) => i.sourceType === 'COIN_SWAP');
    const orphanOrDupIssues = issues.filter(
      (i) => i.issueType === 'ORPHAN_LEDGER_ENTRY' || i.issueType === 'DUPLICATE_LEDGER_CREDIT'
    );

    const phivoIntegrity: IntegrityStatus = phivoIssues.length === 0 ? 'CLEAN' : 'CRITICAL';
    const usdtIntegrity: IntegrityStatus = usdtIssues.length === 0 ? 'CLEAN' : 'CRITICAL';
    const withdrawalIntegrity: IntegrityStatus = withdrawalIssues.length === 0 ? 'CLEAN' : 'CRITICAL';
    const swapIntegrity: IntegrityStatus = swapIssues.length === 0 ? 'CLEAN' : 'CRITICAL';
    const ledgerIntegrity: IntegrityStatus =
      orphanOrDupIssues.length === 0 && issues.length === 0 ? 'CLEAN' : issues.length > 0 ? 'WARNING' : 'CLEAN';

    const completedAt = new Date();
    const summaryData = {
      referralsChecked,
      matchingChecked,
      promotionsChecked,
      miningRewardsChecked,
      depositsChecked,
      withdrawalsChecked,
      swapsChecked,
      ledgerEntriesChecked,
      phivoDiscrepancies: phivoIssues.length,
      usdtDiscrepancies: usdtIssues.length,
      ledgerDiscrepancies: issues.length,
      withdrawalDiscrepancies: withdrawalIssues.length,
      swapDiscrepancies: swapIssues.length,
    };

    // Update run record to COMPLETED
    await db.query(
      `
      UPDATE financial_reconciliation_runs
      SET completed_at = $1,
          status = 'COMPLETED',
          issues_found = $2,
          phivo_integrity = $3,
          usdt_integrity = $4,
          ledger_integrity = $5,
          withdrawal_integrity = $6,
          swap_integrity = $7,
          summary = $8
      WHERE id = $9
      `,
      [
        completedAt,
        issues.length,
        phivoIntegrity,
        usdtIntegrity,
        ledgerIntegrity,
        withdrawalIntegrity,
        swapIntegrity,
        JSON.stringify(summaryData),
        runId,
      ]
    );

    // =========================================================================
    // 4. Log to Audit Trail (admin_audit_logs)
    // Privacy-safe: zero private keys, secrets, or passwords logged
    // =========================================================================
    try {
      await db.query(
        `
        INSERT INTO admin_audit_logs (
          id, admin_user_id, admin_public_id, action, target_type, target_id, details, created_at
        )
        VALUES ($1, $2, $3, 'FINANCIAL_RECONCILIATION_RUN', 'RECONCILIATION_RUN', $4, $5, CURRENT_TIMESTAMP)
        `,
        [
          uuidv4(),
          options?.adminUserId || null,
          options?.adminPublicId || 'SYSTEM_AUDITOR',
          publicRunId,
          JSON.stringify({
            publicRunId,
            status: 'COMPLETED',
            issuesFound: issues.length,
            phivoIntegrity,
            usdtIntegrity,
            ledgerIntegrity,
            withdrawalIntegrity,
            swapIntegrity,
          }),
        ]
      );
    } catch (auditErr) {
      console.warn('[ReconciliationService] Warning: Failed to record audit log:', auditErr);
    }

    return {
      id: runId,
      publicRunId,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      status: 'COMPLETED',
      issuesFound: issues.length,
      createdBy: options?.adminUserId || null,
      createdByPublicId: options?.adminPublicId || 'SYSTEM_AUDITOR',
      phivoIntegrity,
      usdtIntegrity,
      ledgerIntegrity,
      withdrawalIntegrity,
      swapIntegrity,
      summary: summaryData,
    };
  } catch (err: any) {
    console.error('[ReconciliationService] Fatal error during reconciliation run:', err);
    // Update run record to FAILED
    await db.query(
      `
      UPDATE financial_reconciliation_runs
      SET completed_at = CURRENT_TIMESTAMP,
          status = 'FAILED',
          error_message = $1
      WHERE id = $2
      `,
      [err.message || 'Unknown reconciliation failure', runId]
    );

    throw err;
  }
}

/**
 * Retrieve the latest completed or running financial reconciliation run.
 */
export async function getLatestReconciliationRun(): Promise<ReconciliationRunSummary | null> {
  const db = await getDb();
  const res = await db.query(
    `
    SELECT * FROM financial_reconciliation_runs
    ORDER BY started_at DESC
    LIMIT 1
    `
  );

  if (res.rows.length === 0) return null;
  return mapRowToRunSummary(res.rows[0]);
}

/**
 * Retrieve paginated reconciliation issues with optional filtering.
 */
export async function getReconciliationIssues(options?: {
  runId?: string;
  issueType?: string;
  asset?: string;
  limit?: number;
  offset?: number;
}): Promise<{ issues: ReconciliationIssueRecord[]; total: number }> {
  const db = await getDb();
  const limit = Math.min(Math.max(options?.limit || 50, 1), 100);
  const offset = Math.max(options?.offset || 0, 0);

  const params: any[] = [];
  const whereClauses: string[] = [];

  if (options?.runId) {
    params.push(options.runId);
    whereClauses.push(`run_id = $${params.length}`);
  }
  if (options?.issueType) {
    params.push(options.issueType);
    whereClauses.push(`issue_type = $${params.length}`);
  }
  if (options?.asset) {
    params.push(options.asset);
    whereClauses.push(`asset = $${params.length}`);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const countRes = await db.query<{ count: string }>(
    `SELECT COUNT(*) as count FROM financial_reconciliation_issues ${whereSql}`,
    params
  );
  const total = parseInt(countRes.rows[0]?.count || '0', 10);

  params.push(limit);
  const limitIdx = params.length;
  params.push(offset);
  const offsetIdx = params.length;

  const rowsRes = await db.query(
    `
    SELECT * FROM financial_reconciliation_issues
    ${whereSql}
    ORDER BY created_at DESC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `,
    params
  );

  const issues: ReconciliationIssueRecord[] = rowsRes.rows.map((row: any) => ({
    id: row.id,
    runId: row.run_id,
    issueType: row.issue_type,
    sourceType: row.source_type,
    sourceReference: row.source_reference,
    asset: row.asset,
    expectedAmount: Number(row.expected_amount),
    actualAmount: Number(row.actual_amount),
    status: row.status,
    userId: row.user_id,
    description: row.description,
    createdAt: new Date(row.created_at).toISOString(),
  }));

  return { issues, total };
}

function mapRowToRunSummary(row: any): ReconciliationRunSummary {
  let summaryObj: any = {
    referralsChecked: 0,
    matchingChecked: 0,
    promotionsChecked: 0,
    miningRewardsChecked: 0,
    depositsChecked: 0,
    withdrawalsChecked: 0,
    swapsChecked: 0,
    ledgerEntriesChecked: 0,
    phivoDiscrepancies: 0,
    usdtDiscrepancies: 0,
    ledgerDiscrepancies: 0,
    withdrawalDiscrepancies: 0,
    swapDiscrepancies: 0,
  };

  if (row.summary) {
    try {
      summaryObj = typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary;
    } catch {
      // Ignore parse fallback
    }
  }

  return {
    id: row.id,
    publicRunId: row.public_run_id,
    startedAt: new Date(row.started_at).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    status: row.status,
    issuesFound: Number(row.issues_found || 0),
    createdBy: row.created_by,
    createdByPublicId: row.created_by_public_id,
    phivoIntegrity: row.phivo_integrity,
    usdtIntegrity: row.usdt_integrity,
    ledgerIntegrity: row.ledger_integrity,
    withdrawalIntegrity: row.withdrawal_integrity,
    swapIntegrity: row.swap_integrity,
    summary: summaryObj,
    errorMessage: row.error_message,
  };
}

import cron from 'node-cron';

export function startDailyAuditScheduler() {
  // Run daily at 01:00 AM
  cron.schedule('0 1 * * *', () => {
    runFinancialReconciliation({
      adminUserId: null,
      adminPublicId: 'SYSTEM_AUDITOR_CRON'
    }).catch(err => console.error('[DailyAudit] Scheduler error:', err));
  });
  console.log('[DailyAudit] Scheduler started.');
}

