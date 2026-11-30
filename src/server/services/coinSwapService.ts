import { DatabaseClient, getDb } from '../db/db';
import { v4 as uuidv4 } from 'uuid';
import { generateSwapPublicId } from '../utils/idGenerator';
import { getEconomicConfigByKey, isCoinSwapEnabled } from './economicService';
import { postLedgerCredit } from './walletLedgerService';
import { notifyPhivoSwapCompleted } from './notificationService';
import { isFeatureSwitchEnabled } from './unilevelConfigService';

export interface CoinSwapTransactionRecord {
  id: string;
  publicSwapId: string;
  userId: string;
  coinAmount: number;
  rateUsdt: number;
  usdtAmount: number;
  status: 'PENDING' | 'COMPLETED' | 'REVERSED';
  rateVersion: number;
  idempotencyKey: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface SwapQuoteResponse {
  coinAmount: number;
  rate: number;
  usdtAmount: number;
  rateVersion: number;
  swapEnabled: boolean;
  coinSymbol: string;
  effectiveFrom: string;
}

export interface UserCoinBalanceResponse {
  availableCoinBalance: number;
  totalEarnedCoins: number;
  totalSwappedCoins: number;
  unclaimedAccruedPhivo: number;
  claimedPhivo: number;
  coinSymbol: string;
}

// In-memory mutex for serializing user swap transactions to prevent race conditions
const userSwapLocks = new Map<string, Promise<any>>();

async function runWithUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const currentLock = userSwapLocks.get(userId) || Promise.resolve();
  let releaseLock: () => void;
  const newLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });

  userSwapLocks.set(userId, currentLock.then(() => newLock));

  try {
    await currentLock;
    return await fn();
  } finally {
    releaseLock!();
    if (userSwapLocks.get(userId) === newLock) {
      userSwapLocks.delete(userId);
    }
  }
}

/**
 * Calculates authenticated user's authoritative PHIVONEX reward coin balance.
 * Total Earned = Node Mining Rewards accrued/claimed (status != 'REVERSED')
 * Total Swapped = Completed coin_swap_transactions
 * Available = Math.max(0, Total Earned - Total Swapped)
 */
export async function getUserCoinBalance(userId: string, dbClient?: DatabaseClient): Promise<UserCoinBalanceResponse> {
  const db = dbClient || (await getDb());

  // 1. Total earned reward coins from node mining rewards (split by ACCRUED vs CLAIMED)
  const rewardsRes = await db.query<{ status: string; total: string | number }>(
    `
    SELECT status, COALESCE(SUM(amount), 0) AS total
    FROM node_rewards
    WHERE owner_user_id = $1 AND status IN ('ACCRUED', 'CLAIMED')
    GROUP BY status
    `,
    [userId]
  );
  let unclaimedAccruedPhivo = 0;
  let claimedPhivo = 0;
  for (const r of rewardsRes.rows) {
    if (r.status === 'ACCRUED') unclaimedAccruedPhivo += Number(r.total || 0);
    else if (r.status === 'CLAIMED') claimedPhivo += Number(r.total || 0);
  }
  const totalEarnedRewards = unclaimedAccruedPhivo + claimedPhivo;

  // 2. Total purchased coins (USDT swapped to PHIVO)
  const boughtRes = await db.query<{ total: string | number }>(
    `
    SELECT COALESCE(SUM(coin_amount), 0) AS total
    FROM coin_swap_transactions
    WHERE user_id = $1 AND status = 'COMPLETED' AND direction = 'USDT_TO_COIN' AND coin_amount > 0
    `,
    [userId]
  );
  const totalBoughtCoins = Number(boughtRes.rows[0]?.total || 0);

  // 3. Total sold coins (PHIVO swapped to USDT)
  const soldRes = await db.query<{ total: string | number }>(
    `
    SELECT COALESCE(SUM(coin_amount), 0) AS total
    FROM coin_swap_transactions
    WHERE user_id = $1 AND status = 'COMPLETED' AND (direction = 'COIN_TO_USDT' OR direction IS NULL) AND coin_amount > 0
    `,
    [userId]
  );
  const totalSoldCoins = Number(soldRes.rows[0]?.total || 0);

  // 4. Ledger PHIVO credits & debits (Admin adjustments, Unilevel PHIVO royalties, and P2P PHIVO transfers)
  const adminPhivoRes = await db.query<{ entry_type: string; total: string | number }>(
    `
    SELECT entry_type, COALESCE(SUM(amount), 0) AS total
    FROM financial_ledger_entries
    WHERE user_id = $1
      AND currency = 'PHIVO'
      AND status = 'SETTLED'
      AND source_type IN ('ADMIN_ADJUSTMENT', 'UNILEVEL_ROYALTY', 'P2P_TRANSFER_SENT', 'P2P_TRANSFER_RECEIVED')
    GROUP BY entry_type
    `,
    [userId]
  );

  let adminPhivoCredits = 0;
  let adminPhivoDebits = 0;
  for (const row of adminPhivoRes.rows) {
    if (row.entry_type === 'CREDIT') adminPhivoCredits += Number(row.total);
    else if (row.entry_type === 'DEBIT' || row.entry_type === 'REVERSAL') adminPhivoDebits += Number(row.total);
  }

  const totalEarnedCoins = totalEarnedRewards + totalBoughtCoins + adminPhivoCredits;
  const availableCoinBalance = Math.max(0, Number((totalEarnedCoins - totalSoldCoins - adminPhivoDebits).toFixed(6)));

  return {
    availableCoinBalance,
    totalEarnedCoins,
    totalSwappedCoins: totalSoldCoins,
    unclaimedAccruedPhivo,
    claimedPhivo,
    coinSymbol: 'PHIVO',
  };
}

/**
 * Generates an informational real-time swap quote based on current active admin economic rate.
 */
export async function getSwapQuote(coinAmount: number): Promise<SwapQuoteResponse> {
  if (isNaN(coinAmount) || coinAmount <= 0) {
    throw new Error('INVALID_COIN_AMOUNT: Coin amount must be greater than zero.');
  }

  const [coinConfig, globalSwapActive, masterSwapSwitchEnabled] = await Promise.all([
    getEconomicConfigByKey('INTERNAL_COIN_PRICE_USDT'),
    isCoinSwapEnabled(),
    isFeatureSwitchEnabled('phivo_instant_swap_enabled'),
  ]);

  if (!coinConfig || coinConfig.status !== 'ACTIVE') {
    throw new Error('SWAP_RATE_NOT_CONFIGURED: Internal coin conversion rate is not configured.');
  }

  const val = coinConfig.configValue || {};
  const rateUsdt = Number(val.priceUsdt);
  if (isNaN(rateUsdt) || rateUsdt <= 0) {
    throw new Error('SWAP_RATE_NOT_CONFIGURED: Invalid coin conversion rate configured.');
  }

  const swapEnabled = masterSwapSwitchEnabled && globalSwapActive && val.swapEnabled !== false;
  const usdtAmount = Number((coinAmount * rateUsdt).toFixed(4));
  const rateVersion = coinConfig.version;
  const effectiveFrom = val.effectiveFrom || coinConfig.effectiveFrom;

  return {
    coinAmount,
    rate: rateUsdt,
    usdtAmount,
    rateVersion,
    swapEnabled,
    coinSymbol: 'PHIVO',
    effectiveFrom,
  };
}

/**
 * Authoritative Coin -> USDT Swap Execution Engine.
 *
 * Rules:
 * 1. Uses ONLY the active server-side rate & version from Task #19.
 * 2. Checks available coin balance before debiting.
 * 3. Enforces concurrency protection & idempotency key check.
 * 4. Debits coin balance atomically.
 * 5. Credits internal USDT ledger balance exactly once via postLedgerCredit.
 * 6. Historical swaps permanently record their executed rate & rate_version.
 */
export async function executeCoinToUsdtSwap(params: {
  userId: string;
  coinAmount: number;
  idempotencyKey?: string;
}): Promise<{
  success: boolean;
  swap: CoinSwapTransactionRecord;
  balances: {
    remainingCoinBalance: number;
    usdtCredited: number;
  };
}> {
  const { userId, coinAmount, idempotencyKey } = params;

  if (isNaN(coinAmount) || coinAmount <= 0) {
    throw new Error('INVALID_COIN_AMOUNT: Coin amount must be a positive number.');
  }

  return runWithUserLock(userId, async () => {
    const db = await getDb();

    // 1. Check Idempotency Key
    if (idempotencyKey && idempotencyKey.trim()) {
      const cleanKey = idempotencyKey.trim();
      const existingRes = await db.query<any>(
        `SELECT * FROM coin_swap_transactions WHERE user_id = $1 AND idempotency_key = $2`,
        [userId, cleanKey]
      );

      if (existingRes.rows.length > 0) {
        const row = existingRes.rows[0];
        const currentBal = await getUserCoinBalance(userId);
        return {
          success: true,
          swap: {
            id: row.id,
            publicSwapId: row.public_swap_id,
            userId: row.user_id,
            coinAmount: Number(row.coin_amount),
            rateUsdt: Number(row.rate_usdt),
            usdtAmount: Number(row.usdt_amount),
            status: row.status,
            rateVersion: Number(row.rate_version),
            idempotencyKey: row.idempotency_key,
            createdAt: new Date(row.created_at).toISOString(),
            completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
          },
          balances: {
            remainingCoinBalance: currentBal.availableCoinBalance,
            usdtCredited: Number(row.usdt_amount),
          },
        };
      }
    }

    // 2. Fetch authoritative active rate & check Master Feature Switch
    const [coinConfig, globalSwapActive, masterSwapSwitchEnabled] = await Promise.all([
      getEconomicConfigByKey('INTERNAL_COIN_PRICE_USDT'),
      isCoinSwapEnabled(),
      isFeatureSwitchEnabled('phivo_instant_swap_enabled', db),
    ]);

    if (!masterSwapSwitchEnabled) {
      const err: any = new Error(
        'MODULE_PAUSED: Module Temporarily Paused by Protocol Governance — PHIVO Instant Swap is currently disabled by administration.'
      );
      err.code = 'MODULE_PAUSED';
      err.statusCode = 403;
      throw err;
    }

    if (!coinConfig || coinConfig.status !== 'ACTIVE') {
      const err: any = new Error('SWAP_RATE_NOT_CONFIGURED: Internal coin conversion rate is not configured.');
      err.code = 'SWAP_RATE_NOT_CONFIGURED';
      throw err;
    }

    const val = coinConfig.configValue || {};
    const rateUsdt = Number(val.priceUsdt);
    if (isNaN(rateUsdt) || rateUsdt <= 0) {
      const err: any = new Error('SWAP_RATE_NOT_CONFIGURED: Active coin conversion rate is invalid or missing.');
      err.code = 'SWAP_RATE_NOT_CONFIGURED';
      throw err;
    }

    const isEnabled = masterSwapSwitchEnabled && globalSwapActive && val.swapEnabled !== false;
    if (!isEnabled) {
      const err: any = new Error('MODULE_PAUSED: Module Temporarily Paused by Protocol Governance — PHIVO Instant Swap is currently disabled by administration.');
      err.code = 'MODULE_PAUSED';
      err.statusCode = 403;
      throw err;
    }

    const rateVersion = coinConfig.version;

    // 3-6. Execute balance check, swap insert, accrued reward claim, and USDT ledger credit inside one ACID transaction
    const { swapRow, usdtAmount, newBalance } = await db.transaction(async (trx) => {
      await trx.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);

      const currentBal = await getUserCoinBalance(userId, trx);
      if (coinAmount > currentBal.availableCoinBalance) {
        const err: any = new Error(
          `INSUFFICIENT_COIN_BALANCE: Requested swap of ${coinAmount} PHIVO exceeds available balance of ${currentBal.availableCoinBalance} PHIVO.`
        );
        err.code = 'INSUFFICIENT_COIN_BALANCE';
        throw err;
      }

      const computedUsdtAmount = Number((coinAmount * rateUsdt).toFixed(4));
      if (computedUsdtAmount <= 0) {
        throw new Error('INVALID_SWAP_CALCULATION: Resulting USDT amount must be greater than zero.');
      }

      const id = uuidv4();
      const publicSwapId = generateSwapPublicId();
      const now = new Date();

      const insertRes = await trx.query<any>(
        `
        INSERT INTO coin_swap_transactions (
          id, public_swap_id, user_id, coin_amount, rate_usdt, usdt_amount,
          status, rate_version, idempotency_key, created_at, completed_at, direction
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'COMPLETED', $7, $8, $9, $9, 'COIN_TO_USDT')
        RETURNING *
        `,
        [
          id,
          publicSwapId,
          userId,
          coinAmount,
          rateUsdt,
          computedUsdtAmount,
          rateVersion,
          idempotencyKey ? idempotencyKey.trim() : null,
          now,
        ]
      );

      const createdSwapRow = insertRes.rows[0];

      // Atomically settle only enough oldest ACCRUED mining rewards into CLAIMED to cover
      // any shortfall beyond already-spendable non-accrued PHIVO (prevents partial swaps from over-claiming)
      const spendableBeforeAccrued = Math.max(
        0,
        Number((currentBal.availableCoinBalance - currentBal.unclaimedAccruedPhivo).toFixed(8))
      );
      const claimNeeded = Math.max(0, Number((coinAmount - spendableBeforeAccrued).toFixed(8)));

      if (claimNeeded > 0) {
        const accruedRowsRes = await trx.query<{ id: string; node_id: string | null; amount: string | number }>(
          `
          SELECT id, node_id, amount
          FROM node_rewards
          WHERE owner_user_id = $1 AND status = 'ACCRUED'
          ORDER BY accrued_at ASC, created_at ASC, id ASC
          FOR UPDATE
          `,
          [userId]
        );

        let cumulativeClaimed = 0;
        const rewardIdsToClaim: string[] = [];
        const claimedByNode = new Map<string, number>();

        for (const r of accruedRowsRes.rows) {
          if (cumulativeClaimed + 1e-8 >= claimNeeded) {
            break;
          }
          const amt = Number(r.amount || 0);
          rewardIdsToClaim.push(r.id);
          cumulativeClaimed += amt;
          if (r.node_id) {
            claimedByNode.set(r.node_id, (claimedByNode.get(r.node_id) || 0) + amt);
          }
        }

        if (rewardIdsToClaim.length > 0) {
          await trx.query(
            `
            UPDATE node_rewards
            SET status = 'CLAIMED', claimed_at = $1
            WHERE id = ANY($2::uuid[])
            `,
            [now, rewardIdsToClaim]
          );

          for (const [nodeId, claimedAmt] of claimedByNode.entries()) {
            await trx.query(
              `
              UPDATE nodes
              SET
                accrued_phivo = GREATEST(0.00000000, COALESCE(accrued_phivo, 0.00000000) - $1::numeric(20,8)),
                claimed_phivo = COALESCE(claimed_phivo, 0.00000000) + $1::numeric(20,8),
                updated_at = CURRENT_TIMESTAMP
              WHERE id = $2
              `,
              [claimedAmt.toFixed(8), nodeId]
            );
          }
        }
      }

      // Credit internal USDT financial ledger balance atomically inside the same transaction
      await postLedgerCredit({
        userId,
        sourceType: 'COIN_SWAP',
        sourceId: createdSwapRow.id,
        sourceRef: createdSwapRow.public_swap_id,
        amount: computedUsdtAmount,
        currency: 'USDT',
        description: `Internal Coin Swap - ${coinAmount} PHIVO @ $${rateUsdt.toFixed(2)} USDT (${publicSwapId})`,
        createdAt: now,
        dbClient: trx,
      });

      const updatedCoinBal = await getUserCoinBalance(userId, trx);
      return { swapRow: createdSwapRow, usdtAmount: computedUsdtAmount, newBalance: updatedCoinBal };
    });

    // Task #20: Trigger in-app notification for completed coin swap
    try {
      await notifyPhivoSwapCompleted({
        userId,
        coinAmount,
        usdtAmount,
        rateUsdt,
        swapId: swapRow.id,
      });
    } catch (notifErr) {
      console.warn('[Notification] Error triggering coin swap notification:', notifErr);
    }

    // Task #23.4: Send SWAP_COMPLETE email
    try {
      const userRes = await db.query<{ email: string; full_name: string; public_id: string }>(
        `SELECT email, full_name, public_id FROM users WHERE id = $1`,
        [userId]
      );
      if (userRes.rowCount > 0) {
        const user = userRes.rows[0];
        const { queueEventEmail } = await import('./emailService');
        
        await queueEventEmail(user.email, 'SWAP_COMPLETE', {
          displayName: user.full_name,
          publicId: user.public_id,
          fromAmount: String(coinAmount),
          toAmount: String(usdtAmount),
          rate: String(rateUsdt)
        });
      }
    } catch (emailErr) {
      console.warn('[EmailEngine] Failed to send Swap Complete email:', emailErr);
    }

    return {
      success: true,
      swap: {
        id: swapRow.id,
        publicSwapId: swapRow.public_swap_id,
        userId: swapRow.user_id,
        coinAmount: Number(swapRow.coin_amount),
        rateUsdt: Number(swapRow.rate_usdt),
        usdtAmount: Number(swapRow.usdt_amount),
        status: swapRow.status,
        rateVersion: Number(swapRow.rate_version),
        idempotencyKey: swapRow.idempotency_key,
        createdAt: new Date(swapRow.created_at).toISOString(),
        completedAt: swapRow.completed_at ? new Date(swapRow.completed_at).toISOString() : null,
      },
      balances: {
        remainingCoinBalance: newBalance.availableCoinBalance,
        usdtCredited: usdtAmount,
      },
    };
  });
}

/**
 * Returns authenticated user's swap history and aggregated totals.
 */
export async function getUserSwapHistory(
  userId: string,
  options?: { limit?: number; offset?: number }
): Promise<{
  swaps: CoinSwapTransactionRecord[];
  summary: {
    totalSwappedCoins: number;
    totalUsdtReceived: number;
    totalSwapsCount: number;
  };
  pagination: {
    limit: number;
    offset: number;
    totalCount: number;
  };
}> {
  const db = await getDb();
  const limit = Math.min(100, Math.max(1, options?.limit || 20));
  const offset = Math.max(0, options?.offset || 0);

  // Aggregated totals
  const aggRes = await db.query<{
    count: string | number;
    total_coins: string | number;
    total_usdt: string | number;
  }>(
    `
    SELECT 
      COUNT(*) as count,
      COALESCE(SUM(coin_amount), 0) as total_coins,
      COALESCE(SUM(usdt_amount), 0) as total_usdt
    FROM coin_swap_transactions
    WHERE user_id = $1 AND status = 'COMPLETED'
    `,
    [userId]
  );

  const totalSwapsCount = Number(aggRes.rows[0]?.count || 0);
  const totalSwappedCoins = Number(aggRes.rows[0]?.total_coins || 0);
  const totalUsdtReceived = Number(aggRes.rows[0]?.total_usdt || 0);

  // Paginated swaps
  const rowsRes = await db.query<any>(
    `
    SELECT * FROM coin_swap_transactions
    WHERE user_id = $1
    ORDER BY created_at DESC
    LIMIT $2 OFFSET $3
    `,
    [userId, limit, offset]
  );

  const swaps: CoinSwapTransactionRecord[] = rowsRes.rows.map((r) => ({
    id: r.id,
    publicSwapId: r.public_swap_id,
    userId: r.user_id,
    coinAmount: Number(r.coin_amount),
    rateUsdt: Number(r.rate_usdt),
    usdtAmount: Number(r.usdt_amount),
    status: r.status,
    rateVersion: Number(r.rate_version),
    idempotencyKey: r.idempotency_key,
    createdAt: new Date(r.created_at).toISOString(),
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
  }));

  return {
    swaps,
    summary: {
      totalSwappedCoins,
      totalUsdtReceived,
      totalSwapsCount,
    },
    pagination: {
      limit,
      offset,
      totalCount: totalSwapsCount,
    },
  };
}

/**
 * Authoritative USDT -> Coin Swap Execution Engine (Bidirectional Swap).
 * Debits USDT from financial ledger and credits PHIVO coin balance.
 */
export async function executeUsdtToCoinSwap(params: {
  userId: string;
  usdtAmount: number;
  idempotencyKey?: string;
}): Promise<{
  success: boolean;
  swap: CoinSwapTransactionRecord;
  balances: {
    remainingUsdtBalance: number;
    coinsCredited: number;
  };
}> {
  const { userId, usdtAmount, idempotencyKey } = params;

  if (isNaN(usdtAmount) || usdtAmount <= 0) {
    throw new Error('INVALID_USDT_AMOUNT: USDT amount must be a positive number.');
  }

  return runWithUserLock(userId, async () => {
    const db = await getDb();

    // 1. Fetch authoritative active rate & check Master Feature Switch
    const [coinConfig, globalSwapActive, masterSwapSwitchEnabled] = await Promise.all([
      getEconomicConfigByKey('INTERNAL_COIN_PRICE_USDT'),
      isCoinSwapEnabled(),
      isFeatureSwitchEnabled('phivo_instant_swap_enabled', db),
    ]);

    if (!masterSwapSwitchEnabled) {
      const err: any = new Error(
        'MODULE_PAUSED: Module Temporarily Paused by Protocol Governance — PHIVO Instant Swap is currently disabled by administration.'
      );
      err.code = 'MODULE_PAUSED';
      err.statusCode = 403;
      throw err;
    }

    if (!coinConfig || coinConfig.status !== 'ACTIVE') {
      const err: any = new Error('SWAP_RATE_NOT_CONFIGURED: Internal coin conversion rate is not configured.');
      err.code = 'SWAP_RATE_NOT_CONFIGURED';
      throw err;
    }

    const val = coinConfig.configValue || {};
    const rateUsdt = Number(val.priceUsdt);
    if (isNaN(rateUsdt) || rateUsdt <= 0) {
      const err: any = new Error('SWAP_RATE_NOT_CONFIGURED: Active coin conversion rate is invalid or missing.');
      err.code = 'SWAP_RATE_NOT_CONFIGURED';
      throw err;
    }

    const isEnabled = masterSwapSwitchEnabled && globalSwapActive && val.swapEnabled !== false;
    if (!isEnabled) {
      const err: any = new Error('MODULE_PAUSED: Module Temporarily Paused by Protocol Governance — PHIVO Instant Swap is currently disabled by administration.');
      err.code = 'MODULE_PAUSED';
      err.statusCode = 403;
      throw err;
    }

    // 2-5. Execute USDT balance check, ledger DEBIT, and coin swap insert atomically inside one ACID transaction
    const { getWalletSummary, postLedgerDebit } = await import('./walletLedgerService');
    const { swapRow, coinAmount, updatedWallet } = await db.transaction(async (trx) => {
      await trx.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);

      const wallet = await getWalletSummary(userId, trx);
      if (usdtAmount > wallet.mainWalletBalance) {
        const err: any = new Error(
          `INSUFFICIENT_USDT_BALANCE: Requested swap of $${usdtAmount.toFixed(2)} USDT exceeds available Main USDT balance of $${wallet.mainWalletBalance.toFixed(2)} USDT.`
        );
        err.code = 'INSUFFICIENT_USDT_BALANCE';
        throw err;
      }

      const computedCoinAmount = Number((usdtAmount / rateUsdt).toFixed(4));
      if (computedCoinAmount <= 0) {
        throw new Error('INVALID_SWAP_CALCULATION: Resulting coin amount must be greater than zero.');
      }

      const id = uuidv4();
      const publicSwapId = generateSwapPublicId();
      const now = new Date();

      await postLedgerDebit({
        userId,
        sourceType: 'COIN_SWAP',
        sourceId: id,
        sourceRef: publicSwapId,
        amount: usdtAmount,
        currency: 'USDT',
        description: `Internal Swap USDT -> PHIVO (${computedCoinAmount} PHIVO @ $${rateUsdt.toFixed(2)} USDT)`,
        createdAt: now,
        dbClient: trx,
      });

      const insertRes = await trx.query<any>(
        `
        INSERT INTO coin_swap_transactions (
          id, public_swap_id, user_id, coin_amount, rate_usdt, usdt_amount,
          status, rate_version, idempotency_key, created_at, completed_at, direction
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'COMPLETED', $7, $8, $9, $9, 'USDT_TO_COIN')
        RETURNING *
        `,
        [
          id,
          publicSwapId,
          userId,
          computedCoinAmount,
          rateUsdt,
          usdtAmount,
          coinConfig.version,
          idempotencyKey ? idempotencyKey.trim() : null,
          now,
        ]
      );

      const postWallet = await getWalletSummary(userId, trx);
      return {
        swapRow: insertRes.rows[0],
        coinAmount: computedCoinAmount,
        updatedWallet: postWallet,
      };
    });

    return {
      success: true,
      swap: {
        id: swapRow.id,
        publicSwapId: swapRow.public_swap_id,
        userId: swapRow.user_id,
        coinAmount: Number(swapRow.coin_amount),
        rateUsdt: Number(swapRow.rate_usdt),
        usdtAmount: Number(swapRow.usdt_amount),
        status: swapRow.status,
        rateVersion: Number(swapRow.rate_version),
        idempotencyKey: swapRow.idempotency_key,
        createdAt: new Date(swapRow.created_at).toISOString(),
        completedAt: swapRow.completed_at ? new Date(swapRow.completed_at).toISOString() : null,
      },
      balances: {
        remainingUsdtBalance: updatedWallet.availableBalance,
        coinsCredited: coinAmount,
      },
    };
  });
}
