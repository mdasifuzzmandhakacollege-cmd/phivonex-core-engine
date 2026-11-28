import 'dotenv/config';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../src/server/db/db';
import { ensureUnilevelMultiProductSchema } from '../src/server/db/migrations/unilevelMultiProductMigration';
import { executeAdminWalletAdjustment } from '../src/server/services/adminService';
import {
  investInTradingPool,
  getUserMainUsdtBalanceExact,
  parseAmountToScaledBigInt,
  formatScaledBigInt,
} from '../src/server/services/tradingPoolService';
import { settleTradingYieldForDate } from '../src/server/services/tradingYieldEpochService';
import { subscribeChronoVault } from '../src/server/services/chronoVaultService';
import { settleChronoVaultsForDate } from '../src/server/services/chronoVaultEpochService';
import { processNodePurchaseWithAssetBalance } from '../src/server/services/nodePurchaseBalanceService';
import {
  createRewardEpoch,
  closeAndSettleEpoch,
  reconcileNodeRewardsConsistency,
} from '../src/server/services/nodeRewardService';
import { executeP2pInternalTransfer } from '../src/server/services/p2pTransferService';
import { getWalletSummary } from '../src/server/services/walletLedgerService';
import {
  verifyUserLedgerReconciliation,
  verifyAllUsersLedgerReconciliation,
} from '../src/server/services/unifiedLedgerService';
import { hashToken } from '../src/server/utils/crypto';

function assertEq(label: string, actual: string | number | boolean, expected: string | number | boolean) {
  if (actual !== expected) {
    throw new Error(`ASSERTION FAILED [${label}]: expected=${expected} actual=${actual}`);
  }
  console.log(`  ✅ [PASS] ${label}: ${actual}`);
}

async function main() {
  const db = await getDb();

  // Capture pristine production baseline BEFORE running simulation
  const baselineRes = await db.query<{
    users: number;
    active_nodes: number;
    ledger_entries: number;
  }>(`
    SELECT
      (SELECT COUNT(*)::int FROM users) AS users,
      (SELECT COUNT(*)::int FROM nodes WHERE status IN ('ACTIVE', 'EMITTING')) AS active_nodes,
      (SELECT COUNT(*)::int FROM financial_ledger_entries) AS ledger_entries
  `);
  const baseline = baselineRes.rows[0];
  console.log('=== LIVE CLOUD SQL PRE-TEST BASELINE ===');
  console.log(JSON.stringify(baseline));

  // Fetch an existing ADMIN user ID & public_id strictly for the admin wallet credit actor FK
  const adminRes = await db.query<{ id: string; public_id: string }>(
    `SELECT id, public_id FROM users WHERE role = 'ADMIN' ORDER BY created_at ASC LIMIT 1`
  );
  const adminUserId = adminRes.rows[0]?.id;
  const adminPublicId = adminRes.rows[0]?.public_id || 'ADMIN';
  if (!adminUserId) {
    throw new Error('No ADMIN user found in database to execute test wallet credit.');
  }

  // Unique ephemeral test identities
  const ts = Date.now();
  const userAId = uuidv4();
  const userBId = uuidv4();
  const userAPublicId = `PHX-AUD-A${String(ts).slice(-5)}`;
  const userBPublicId = `PHX-AUD-B${String(ts).slice(-5)}`;
  const userAEmail = `audit.multiday.a.${ts}@phivonex.test`;
  const userBEmail = `audit.multiday.b.${ts}@phivonex.test`;
  const userARefCode = `AUDITA${String(ts).slice(-5)}`;
  const userBRefCode = `AUDITB${String(ts).slice(-5)}`;

  // Three consecutive Mon–Wed UTC dates strictly isolated in the future (2099-01-05..07)
  // so no real production user epochs or active schedulers are ever touched!
  const DAY1_DATE = '2099-01-05'; // Monday
  const DAY2_DATE = '2099-01-06'; // Tuesday
  const DAY3_DATE = '2099-01-07'; // Wednesday
  const TEST_DATES = [DAY1_DATE, DAY2_DATE, DAY3_DATE];

  let purchasedNodeId: string | null = null;
  let purchasedNodePublicId: string | null = null;
  let purchasedOrderPublicId: string | null = null;
  let alphaPositionId: string | null = null;
  let vaultPositionId: string | null = null;
  const createdEpochIds: string[] = [];
  let testFailure: unknown = null;

  try {
    console.log('\n--- STEP 1: Provision Ephemeral Test Users A & B ---');
    await db.query(
      `
      INSERT INTO users (id, public_id, full_name, email, country, password_hash, status, role, email_verified_at, created_at, updated_at)
      VALUES
        ($1, $2, 'Audit Test User A', $3, 'Global', '$argon2id$v=19$m=65536,t=3,p=4$testaudit', 'ACTIVE', 'USER', NOW(), NOW(), NOW()),
        ($4, $5, 'Audit Test User B', $6, 'Global', '$argon2id$v=19$m=65536,t=3,p=4$testaudit', 'ACTIVE', 'USER', NOW(), NOW(), NOW())
      `,
      [userAId, userAPublicId, userAEmail, userBId, userBPublicId, userBEmail]
    );

    await db.query(
      `
      INSERT INTO user_referrals (user_id, referral_code, sponsor_user_id, created_at)
      VALUES ($1, $2, NULL, NOW()), ($3, $4, NULL, NOW())
      `,
      [userAId, userARefCode, userBId, userBRefCode]
    );

    // 1. Credit $2,000.00 USDT to Test User A
    console.log('\n--- STEP 2: Credit $2,000.00 USDT to Test User A ---');
    await executeAdminWalletAdjustment({
      adminUserId,
      adminPublicId,
      targetUserId: userAId,
      asset: 'USDT',
      direction: 'CREDIT',
      amount: 2000,
      reason: 'Multi-day persistence audit initial funding',
      idempotencyKey: `audit-fund-${ts}`,
    });

    const balAfterCredit = await getUserMainUsdtBalanceExact(userAId, db);
    assertEq('User A Main USDT after $2,000 credit', balAfterCredit.availableBalanceStr, '2000.00000000');

    // 2. Purchase all 3 products + P2P Transfer
    console.log('\n--- STEP 3: Atomic Purchase of All 3 Products + P2P Transfer ---');
    const alphaRes = await investInTradingPool({
      userId: userAId,
      amountUsd: 500,
      activatedAt: new Date(`${DAY1_DATE}T00:00:00.000Z`),
    });
    alphaPositionId = alphaRes.position.id;
    console.log(`  -> Bought Quantum Alpha™ ($500.00): position=${alphaPositionId}, tier=${alphaRes.tier.tierCode}`);

    const nodeRes = await processNodePurchaseWithAssetBalance(
      userAId,
      'USDT',
      `audit-node-${ts}`
    );
    purchasedNodePublicId = nodeRes.node.publicNodeId;
    purchasedOrderPublicId = nodeRes.order.publicOrderId;
    const nodeRowRes = await db.query<{ id: string }>(
      `SELECT id FROM nodes WHERE public_node_id = $1`,
      [purchasedNodePublicId]
    );
    purchasedNodeId = nodeRowRes.rows[0].id;
    console.log(`  -> Bought Genesis Core™ (1 Node = $${nodeRes.deductedAmount.toFixed(2)}): node=${purchasedNodePublicId}`);

    const vaultRes = await subscribeChronoVault({
      userId: userAId,
      planCode: 'CHRONO_200D',
      amountUsd: 300,
      activatedAt: new Date(`${DAY1_DATE}T00:00:00.000Z`),
    });
    vaultPositionId = vaultRes.position.id;
    console.log(`  -> Bought Chrono Vaults™ ($300.00, CHRONO_200D @ 0.35%/day): position=${vaultPositionId}`);

    // Insert OTP token for User A to authorize real P2P transfer of $50.00 USDT to User B
    const rawOtp = '654321';
    await db.query(
      `INSERT INTO auth_tokens (id, user_id, token_hash, type, expires_at, created_at)
       VALUES ($1, $2, $3, 'P2P_TRANSFER_OTP', NOW() + INTERVAL '10 minutes', NOW())`,
      [uuidv4(), userAId, hashToken(rawOtp)]
    );

    const p2pRes = await executeP2pInternalTransfer({
      senderUserId: userAId,
      recipientQuery: userBPublicId,
      assetType: 'USDT',
      amount: 50,
      note: 'Audit P2P transfer persistence check',
      otpCode: rawOtp,
      idempotencyKey: `audit-p2p-${ts}`,
    });
    console.log(`  -> Sent P2P $50.00 USDT to User B: ref=${p2pRes.transferRef}`);

    const balAfterSpendA = await getUserMainUsdtBalanceExact(userAId, db);
    const balAfterP2pB = await getUserMainUsdtBalanceExact(userBId, db);
    if (balAfterSpendA.availableBalanceStr !== '150.00000000') {
      const ledgerDump = await db.query(
        `SELECT entry_type, source_type, source_ref, ROUND(amount, 8)::text AS amount, currency, status, description, created_at FROM financial_ledger_entries WHERE user_id = $1 ORDER BY created_at ASC`,
        [userAId]
      );
      console.error('  [DEBUG USER A LEDGER ON STEP 3 MISMATCH]:', JSON.stringify(ledgerDump.rows, null, 2));
    }
    assertEq('User A Main USDT after 3 products + P2P (2000-500-1000-300-50)', balAfterSpendA.availableBalanceStr, '150.00000000');
    assertEq('User B Main USDT after P2P receive', balAfterP2pB.availableBalanceStr, '50.00000000');

    const principalBaseScaled = parseAmountToScaledBigInt('150.00000000');

    // 3. Day 1 Daily Yield Sweep (2099-01-05, Monday) + Idempotency Replay Test
    console.log(`\n--- STEP 4: Day 1 Daily Yield Sweep (${DAY1_DATE}) + Idempotency Replay ---`);
    const d1Alpha = await settleTradingYieldForDate(DAY1_DATE, {
      positionId: alphaPositionId,
      singleDateOnly: true,
    });
    const d1Vault = await settleChronoVaultsForDate(DAY1_DATE, {
      positionId: vaultPositionId,
      singleDateOnly: true,
    });
    const ep1 = await createRewardEpoch({ businessDateStr: DAY1_DATE });
    createdEpochIds.push(ep1.id);
    const d1Node = await closeAndSettleEpoch(ep1.id, {
      targetNodeId: purchasedNodeId,
      dedupeByBusinessDate: true,
      settleTimestamp: new Date(`${DAY1_DATE}T12:00:00.000Z`),
      suppressEmails: true,
    });

    // Idempotency replay on Day 1: running Day 1 a second time MUST create 0 duplicate payouts!
    const d1AlphaReplay = await settleTradingYieldForDate(DAY1_DATE, {
      positionId: alphaPositionId,
      singleDateOnly: true,
    });
    const d1VaultReplay = await settleChronoVaultsForDate(DAY1_DATE, {
      positionId: vaultPositionId,
      singleDateOnly: true,
    });
    const d1NodeReplay = await closeAndSettleEpoch(ep1.id, {
      targetNodeId: purchasedNodeId,
      dedupeByBusinessDate: true,
      suppressEmails: true,
    });
    assertEq('Day 1 Quantum Alpha replay payoutsCreated', d1AlphaReplay.payoutsCreated, 0);
    assertEq('Day 1 Chrono Vault replay payoutsCreated', d1VaultReplay.payoutsCreated, 0);
    assertEq('Day 1 Genesis Node replay rewardsCreated', d1NodeReplay.rewardsCreated, 0);

    const day1AlphaScaled = parseAmountToScaledBigInt(d1Alpha.totalYieldDistributedUsd);
    const day1VaultScaled = parseAmountToScaledBigInt(d1Vault.totalYieldDistributedUsd);
    const day1NodePhivoScaled = parseAmountToScaledBigInt(d1Node.totalRewardsDistributedUsd);
    const expectedDay1Usdt = formatScaledBigInt(principalBaseScaled + day1AlphaScaled + day1VaultScaled);
    const expectedDay1Phivo = formatScaledBigInt(day1NodePhivoScaled);

    const balDay1A = await getUserMainUsdtBalanceExact(userAId, db);
    const walletDay1A = await getWalletSummary(userAId, db);
    if (balDay1A.availableBalanceStr !== expectedDay1Usdt) {
      const ledgerDump = await db.query(
        `SELECT entry_type, source_type, source_ref, ROUND(amount, 8)::text AS amount, currency, status, description FROM financial_ledger_entries WHERE user_id = $1 ORDER BY created_at ASC`,
        [userAId]
      );
      console.error('  [DEBUG USER A LEDGER ON DAY 1 MISMATCH]:', JSON.stringify(ledgerDump.rows, null, 2));
      console.error('  [DEBUG d1Alpha]:', JSON.stringify(d1Alpha));
      console.error('  [DEBUG d1Vault]:', JSON.stringify(d1Vault));
      console.error('  [DEBUG d1Node]:', JSON.stringify(d1Node));
    }
    assertEq('Day 1 User A Main USDT (150 + Day1_Alpha + Day1_Vault)', balDay1A.availableBalanceStr, expectedDay1Usdt);
    assertEq('Day 1 User A Node Reward PHIVO', formatScaledBigInt(parseAmountToScaledBigInt(walletDay1A.unclaimedAccruedPhivo || 0)), expectedDay1Phivo);
    console.log(`  -> Day 1 Breakdown: Alpha=+$${d1Alpha.totalYieldDistributedUsd}, Vault=+$${d1Vault.totalYieldDistributedUsd}, Node=+${expectedDay1Phivo} PHIVO`);

    // 4. SIMULATE NEW ROLLOUT / SERVER RESTART
    console.log('\n--- STEP 5: Simulate New Deployment Rollout & Full DB Pool Restart + Boot Migrations ---');
    if (globalThis.__phivonexPool) {
      await globalThis.__phivonexPool.end();
    }
    globalThis.__phivonexPool = undefined;
    globalThis.__phivonexDb = undefined;
    globalThis.__phivonexDbPromise = undefined;

    const freshDb = await getDb();
    await ensureUnilevelMultiProductSchema(freshDb);
    await reconcileNodeRewardsConsistency();

    const balPostRolloutA = await getUserMainUsdtBalanceExact(userAId, freshDb);
    const balPostRolloutB = await getUserMainUsdtBalanceExact(userBId, freshDb);
    const walletPostRolloutA = await getWalletSummary(userAId, freshDb);
    const productsCheckRes = await freshDb.query<{
      alpha_active: number;
      vault_active: number;
      node_active: number;
      p2p_rows: number;
    }>(
      `
      SELECT
        (SELECT COUNT(*)::int FROM user_trading_positions WHERE id = $1 AND status = 'ACTIVE') AS alpha_active,
        (SELECT COUNT(*)::int FROM user_vault_positions WHERE id = $2 AND status = 'ACTIVE') AS vault_active,
        (SELECT COUNT(*)::int FROM nodes WHERE id = $3 AND owner_user_id = $4 AND status = 'ACTIVE') AS node_active,
        (SELECT COUNT(*)::int FROM p2p_internal_transfers WHERE sender_user_id = $4 AND recipient_user_id = $5) AS p2p_rows
      `,
      [alphaPositionId, vaultPositionId, purchasedNodeId, userAId, userBId]
    );
    const pc = productsCheckRes.rows[0];
    assertEq('Post-Rollout User A Main USDT preserved', balPostRolloutA.availableBalanceStr, expectedDay1Usdt);
    assertEq('Post-Rollout User B Main USDT preserved', balPostRolloutB.availableBalanceStr, '50.00000000');
    assertEq('Post-Rollout User A Node PHIVO preserved', formatScaledBigInt(parseAmountToScaledBigInt(walletPostRolloutA.unclaimedAccruedPhivo || 0)), expectedDay1Phivo);
    assertEq('Post-Rollout Quantum Alpha ACTIVE count', pc.alpha_active, 1);
    assertEq('Post-Rollout Chrono Vault ACTIVE count', pc.vault_active, 1);
    assertEq('Post-Rollout Genesis Node ACTIVE count', pc.node_active, 1);
    assertEq('Post-Rollout P2P transfer record preserved', pc.p2p_rows, 1);

    // 5. Day 2 Daily Yield Sweep (2099-01-06, Tuesday)
    console.log(`\n--- STEP 6: Day 2 Daily Yield Sweep (${DAY2_DATE}) — Cumulative Check ---`);
    const d2Alpha = await settleTradingYieldForDate(DAY2_DATE, {
      positionId: alphaPositionId,
      singleDateOnly: true,
    });
    const d2Vault = await settleChronoVaultsForDate(DAY2_DATE, {
      positionId: vaultPositionId,
      singleDateOnly: true,
    });
    const ep2 = await createRewardEpoch({ businessDateStr: DAY2_DATE });
    createdEpochIds.push(ep2.id);
    const d2Node = await closeAndSettleEpoch(ep2.id, {
      targetNodeId: purchasedNodeId,
      dedupeByBusinessDate: true,
      settleTimestamp: new Date(`${DAY2_DATE}T12:00:00.000Z`),
      suppressEmails: true,
    });

    const day2AlphaScaled = parseAmountToScaledBigInt(d2Alpha.totalYieldDistributedUsd);
    const day2VaultScaled = parseAmountToScaledBigInt(d2Vault.totalYieldDistributedUsd);
    const day2NodePhivoScaled = parseAmountToScaledBigInt(d2Node.totalRewardsDistributedUsd);

    const expectedDay2Usdt = formatScaledBigInt(
      principalBaseScaled + day1AlphaScaled + day1VaultScaled + day2AlphaScaled + day2VaultScaled
    );
    const expectedDay2Phivo = formatScaledBigInt(day1NodePhivoScaled + day2NodePhivoScaled);

    const balDay2A = await getUserMainUsdtBalanceExact(userAId, freshDb);
    const walletDay2A = await getWalletSummary(userAId, freshDb);
    assertEq('Day 2 User A Main USDT (150 + Day1 + Day2)', balDay2A.availableBalanceStr, expectedDay2Usdt);
    assertEq('Day 2 User A Node Reward PHIVO (Day1 + Day2)', formatScaledBigInt(parseAmountToScaledBigInt(walletDay2A.unclaimedAccruedPhivo || 0)), expectedDay2Phivo);
    console.log(`  -> Day 2 Breakdown: Alpha=+$${d2Alpha.totalYieldDistributedUsd}, Vault=+$${d2Vault.totalYieldDistributedUsd}, Node=+${formatScaledBigInt(day2NodePhivoScaled)} PHIVO`);

    // 6. Day 3 Daily Yield Sweep (2099-01-07, Wednesday)
    console.log(`\n--- STEP 7: Day 3 Daily Yield Sweep (${DAY3_DATE}) — Cumulative & Zero-Sum Check ---`);
    const d3Alpha = await settleTradingYieldForDate(DAY3_DATE, {
      positionId: alphaPositionId,
      singleDateOnly: true,
    });
    const d3Vault = await settleChronoVaultsForDate(DAY3_DATE, {
      positionId: vaultPositionId,
      singleDateOnly: true,
    });
    const ep3 = await createRewardEpoch({ businessDateStr: DAY3_DATE });
    createdEpochIds.push(ep3.id);
    const d3Node = await closeAndSettleEpoch(ep3.id, {
      targetNodeId: purchasedNodeId,
      dedupeByBusinessDate: true,
      settleTimestamp: new Date(`${DAY3_DATE}T12:00:00.000Z`),
      suppressEmails: true,
    });

    const day3AlphaScaled = parseAmountToScaledBigInt(d3Alpha.totalYieldDistributedUsd);
    const day3VaultScaled = parseAmountToScaledBigInt(d3Vault.totalYieldDistributedUsd);
    const day3NodePhivoScaled = parseAmountToScaledBigInt(d3Node.totalRewardsDistributedUsd);

    const expectedDay3Usdt = formatScaledBigInt(
      principalBaseScaled +
      day1AlphaScaled + day1VaultScaled +
      day2AlphaScaled + day2VaultScaled +
      day3AlphaScaled + day3VaultScaled
    );
    const expectedDay3Phivo = formatScaledBigInt(
      day1NodePhivoScaled + day2NodePhivoScaled + day3NodePhivoScaled
    );

    const balDay3A = await getUserMainUsdtBalanceExact(userAId, freshDb);
    const walletDay3A = await getWalletSummary(userAId, freshDb);
    const recA = await verifyUserLedgerReconciliation(freshDb, userAId);
    const recB = await verifyUserLedgerReconciliation(freshDb, userBId);

    // Check additive position columns directly in PostgreSQL
    const posTotalsRes = await freshDb.query<{
      alpha_total_yield: string;
      vault_total_yield: string;
      vault_days_settled: number;
      node_distributed_phivo: string;
      node_accrued_phivo: string;
    }>(
      `
      SELECT
        (SELECT ROUND(total_yield_earned, 8)::text FROM user_trading_positions WHERE id = $1) AS alpha_total_yield,
        (SELECT ROUND(total_yield_earned, 8)::text FROM user_vault_positions WHERE id = $2) AS vault_total_yield,
        (SELECT days_settled FROM user_vault_positions WHERE id = $2) AS vault_days_settled,
        (SELECT ROUND(distributed_phivo, 8)::text FROM nodes WHERE id = $3) AS node_distributed_phivo,
        (SELECT ROUND(accrued_phivo, 8)::text FROM nodes WHERE id = $3) AS node_accrued_phivo
      `,
      [alphaPositionId, vaultPositionId, purchasedNodeId]
    );
    const pt = posTotalsRes.rows[0];

    assertEq('Day 3 User A Main USDT (150 + Day1 + Day2 + Day3)', balDay3A.availableBalanceStr, expectedDay3Usdt);
    assertEq('Day 3 User A Node Reward PHIVO (Day1 + Day2 + Day3)', formatScaledBigInt(parseAmountToScaledBigInt(walletDay3A.unclaimedAccruedPhivo || 0)), expectedDay3Phivo);
    assertEq('Day 3 user_trading_positions.total_yield_earned', pt.alpha_total_yield, formatScaledBigInt(day1AlphaScaled + day2AlphaScaled + day3AlphaScaled));
    assertEq('Day 3 user_vault_positions.total_yield_earned', pt.vault_total_yield, formatScaledBigInt(day1VaultScaled + day2VaultScaled + day3VaultScaled));
    assertEq('Day 3 user_vault_positions.days_settled', pt.vault_days_settled, 3);
    assertEq('Day 3 nodes.distributed_phivo', pt.node_distributed_phivo, expectedDay3Phivo);
    assertEq('Day 3 nodes.accrued_phivo', pt.node_accrued_phivo, expectedDay3Phivo);
    assertEq('Day 3 User A zero-sum discrepancyUsd', recA.discrepancyUsd, '0.00000000');
    assertEq('Day 3 User A isBalanced', recA.isBalanced, true);
    assertEq('Day 3 User B zero-sum discrepancyUsd', recB.discrepancyUsd, '0.00000000');
    assertEq('Day 3 User B isBalanced', recB.isBalanced, true);

    console.log('\n=== SIMULATION SUMMARY JSON ===');
    console.log(JSON.stringify({
      initialFundingUsd: '2000.00000000',
      purchases: {
        quantumAlphaUsd: '500.00000000',
        genesisCoreUsd: '1000.00000000',
        chronoVaultsUsd: '300.00000000',
        p2pSentToUserBUsd: '50.00000000',
      },
      afterSpend: {
        userAMainUsdt: balAfterSpendA.availableBalanceStr,
        userBMainUsdt: balAfterP2pB.availableBalanceStr,
      },
      day1: {
        date: DAY1_DATE,
        alphaYieldUsd: d1Alpha.totalYieldDistributedUsd,
        vaultYieldUsd: d1Vault.totalYieldDistributedUsd,
        nodePhivo: expectedDay1Phivo,
        userAMainUsdt: balDay1A.availableBalanceStr,
        userAPhivoAccrued: formatScaledBigInt(parseAmountToScaledBigInt(walletDay1A.unclaimedAccruedPhivo || 0)),
      },
      postRollout: {
        userAMainUsdt: balPostRolloutA.availableBalanceStr,
        userBMainUsdt: balPostRolloutB.availableBalanceStr,
        userAPhivoAccrued: formatScaledBigInt(parseAmountToScaledBigInt(walletPostRolloutA.unclaimedAccruedPhivo || 0)),
        allProductsActive: pc.alpha_active === 1 && pc.vault_active === 1 && pc.node_active === 1 && pc.p2p_rows === 1,
      },
      day2: {
        date: DAY2_DATE,
        alphaYieldUsd: d2Alpha.totalYieldDistributedUsd,
        vaultYieldUsd: d2Vault.totalYieldDistributedUsd,
        nodePhivoAdded: formatScaledBigInt(day2NodePhivoScaled),
        userAMainUsdt: balDay2A.availableBalanceStr,
        userAPhivoAccrued: formatScaledBigInt(parseAmountToScaledBigInt(walletDay2A.unclaimedAccruedPhivo || 0)),
      },
      day3: {
        date: DAY3_DATE,
        alphaYieldUsd: d3Alpha.totalYieldDistributedUsd,
        vaultYieldUsd: d3Vault.totalYieldDistributedUsd,
        nodePhivoAdded: formatScaledBigInt(day3NodePhivoScaled),
        userAMainUsdt: balDay3A.availableBalanceStr,
        userAPhivoAccrued: formatScaledBigInt(parseAmountToScaledBigInt(walletDay3A.unclaimedAccruedPhivo || 0)),
        userADiscrepancyUsd: recA.discrepancyUsd,
        userBDiscrepancyUsd: recB.discrepancyUsd,
      },
    }, null, 2));
  } catch (err) {
    testFailure = err;
    console.error('\n❌ TEST ASSERTION / EXECUTION ERROR:', err);
  } finally {
    console.log('\n--- STEP 8: Clean Ephemeral Test Teardown (Restoring Pristine Cloud SQL Baseline) ---');
    const cleanupDb = await getDb();
    const testUserIds = [userAId, userBId];

    // 1. Delete test yield payouts, node rewards, epochs, yield events, settlement cycles, and test yield rates
    await cleanupDb.query(`DELETE FROM unilevel_royalty_payouts WHERE source_user_id = ANY($1::uuid[]) OR beneficiary_user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM unilevel_yield_events WHERE source_user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM trading_yield_payouts WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM vault_yield_payouts WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM node_rewards WHERE owner_user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    if (createdEpochIds.length > 0) {
      await cleanupDb.query(`DELETE FROM reward_epochs WHERE id = ANY($1::uuid[])`, [createdEpochIds]).catch(() => {});
    }
    await cleanupDb.query(`DELETE FROM ecosystem_yield_settlement_cycles WHERE epoch_date = ANY($1::date[])`, [TEST_DATES]).catch(() => {});
    await cleanupDb.query(`DELETE FROM daily_trading_yield_rates WHERE trading_date = ANY($1::date[])`, [TEST_DATES]).catch(() => {});

    // 2. Delete test product positions, P2P transfers, node orders, ledger entries
    await cleanupDb.query(`DELETE FROM user_trading_positions WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM user_vault_positions WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM p2p_internal_transfers WHERE sender_user_id = ANY($1::uuid[]) OR recipient_user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM node_orders WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM node_owners WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM financial_ledger_entries WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});

    // 3. Restore ALL test-owned nodes (including any BOGO promo node) cleanly back to AVAILABLE inventory
    await cleanupDb.query(
      `
      UPDATE nodes
      SET
        status = 'AVAILABLE',
        owner_user_id = NULL,
        reserved_by_user_id = NULL,
        reserved_at = NULL,
        purchase_timestamp = NULL,
        activated_at = NULL,
        maturity_timestamp = NULL,
        purchase_price_usd = 1000.00,
        phivo_reference_price_at_purchase = 0.1000,
        daily_phivo_emission = 50.00,
        distributed_phivo = 0.00,
        remaining_phivo = 10000.00,
        accrued_phivo = 0.00000000,
        claimed_phivo = 0.00000000,
        last_reward_date = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE owner_user_id = ANY($1::uuid[]) OR ($2::uuid IS NOT NULL AND id = $2::uuid)
      `,
      [testUserIds, purchasedNodeId]
    );

    // 4. Delete auxiliary test audit/notification/email/rank/referral rows & ephemeral users
    await cleanupDb.query(`DELETE FROM security_audit_logs WHERE actor_user_id = ANY($1::uuid[]) OR payload::text LIKE $2 OR payload::text LIKE $3`, [testUserIds, `%${userAId}%`, `%${userBId}%`]).catch(() => {});
    await cleanupDb.query(`DELETE FROM security_events WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM admin_action_logs WHERE target_user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM email_delivery_logs WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM auth_tokens WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM user_unilevel_ranks WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM binary_volume_balances WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM binary_placements WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM user_referrals WHERE user_id = ANY($1::uuid[])`, [testUserIds]).catch(() => {});
    await cleanupDb.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [testUserIds]);

    // 5. Verify post-cleanup baseline & live system reconciliation
    const postRes = await cleanupDb.query<{
      users: number;
      active_nodes: number;
      ledger_entries: number;
    }>(`
      SELECT
        (SELECT COUNT(*)::int FROM users) AS users,
        (SELECT COUNT(*)::int FROM nodes WHERE status IN ('ACTIVE', 'EMITTING')) AS active_nodes,
        (SELECT COUNT(*)::int FROM financial_ledger_entries) AS ledger_entries
    `);
    const post = postRes.rows[0];
    const sysRec = await verifyAllUsersLedgerReconciliation(500);

    console.log('=== LIVE CLOUD SQL POST-CLEANUP VERIFICATION ===');
    console.log(JSON.stringify({
      baseline,
      postCleanup: post,
      baselineExactMatch:
        post.users === baseline.users &&
        post.active_nodes === baseline.active_nodes &&
        post.ledger_entries === baseline.ledger_entries,
      systemReconciliation: {
        totalUsersAudited: sysRec.totalUsersAudited,
        isSystemBalanced: sysRec.isSystemBalanced,
        totalSystemDiscrepancyUsd: sysRec.totalSystemDiscrepancyUsd,
      },
    }, null, 2));

    if (post.users !== baseline.users || post.active_nodes !== baseline.active_nodes || post.ledger_entries !== baseline.ledger_entries) {
      throw new Error('CLEANUP VERIFICATION WARNING: Post-cleanup counts differed from pre-test baseline!');
    }
    if (!sysRec.isSystemBalanced || sysRec.totalSystemDiscrepancyUsd !== '0.00000000') {
      throw new Error(`SYSTEM RECONCILIATION FAILED: discrepancy=${sysRec.totalSystemDiscrepancyUsd}`);
    }
  }

  if (testFailure) {
    throw testFailure;
  }

  console.log('\n🎉 ALL MULTI-DAY ACCUMULATION, ATOMIC DEDUCTION, ROLLOUT PERSISTENCE & ZERO-SUM CHECKS PASSED 100%!');
  process.exit(0);
}

main().catch((err) => {
  console.error('\n❌ AUDIT SCRIPT FAILED:', err);
  process.exit(1);
});
