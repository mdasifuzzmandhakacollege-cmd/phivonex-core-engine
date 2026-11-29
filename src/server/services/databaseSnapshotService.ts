import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { v4 as uuidv4 } from 'uuid';
import { getDb, DatabaseClient } from '../db/db';

export const SNAPSHOT_FORMAT = 'phivonex-postgres-snapshot-v1';

// Volatile / secret auth token tables excluded from snapshot export/import so
// session hashes, OTPs, and one-time nonces are never exported or replayed across environments.
const EXCLUDED_SNAPSHOT_TABLES = new Set([
  'sessions',
  'auth_tokens',
  'wallet_signing_nonces',
  'payout_wallet_nonces',
  'pending_registrations',
  'user_push_tokens',
]);

const VALID_SQL_IDENT_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertSafeIdentifier(ident: string): string {
  if (!VALID_SQL_IDENT_REGEX.test(ident)) {
    throw new Error(`Invalid SQL identifier encountered: ${ident}`);
  }
  return `"${ident}"`;
}

export interface SnapshotColumnMeta {
  name: string;
  dataType: string;
  udtName: string;
}

export interface DatabaseSnapshotPayload {
  format: typeof SNAPSHOT_FORMAT;
  exportedAt: string;
  exportedBy: string;
  sourceSchema: 'public';
  summary: {
    tableCount: number;
    totalRows: number;
    usersCount: number;
    activeNodesCount: number;
    totalPhivoEarned: string;
  };
  sequences: Record<string, number>;
  tableOrder: string[];
  tables: Record<
    string,
    {
      columns: SnapshotColumnMeta[];
      rows: Record<string, any>[];
    }
  >;
}

export interface SnapshotImportResult {
  success: boolean;
  restoredTables: number;
  restoredRows: number;
  summary: {
    totalUsers: number;
    activeUsers: number;
    activeNodes: number;
    availableNodes: number;
    totalPhivoEarned: string;
    ledgerEntries: number;
    nodeOrders: number;
    referrals: number;
  };
  sessionPreserved: boolean;
  restoredAt: string;
}

interface SchemaTopology {
  tableOrder: string[];
  columnsByTable: Map<string, SnapshotColumnMeta[]>;
}

async function getSchemaTopology(
  client: Pick<DatabaseClient, 'query'>,
  candidateTables?: Set<string>
): Promise<SchemaTopology> {
  const tablesRes = await client.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name ASC`
  );

  const allPublicTables = tablesRes.rows
    .map((r) => r.table_name)
    .filter((t) => !EXCLUDED_SNAPSHOT_TABLES.has(t))
    .filter((t) => !candidateTables || candidateTables.has(t));

  const tableSet = new Set(allPublicTables);

  const colsRes = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    udt_name: string;
  }>(
    `SELECT table_name, column_name, data_type, udt_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
     ORDER BY table_name ASC, ordinal_position ASC`
  );

  const columnsByTable = new Map<string, SnapshotColumnMeta[]>();
  for (const row of colsRes.rows) {
    if (!tableSet.has(row.table_name)) continue;
    const list = columnsByTable.get(row.table_name) || [];
    list.push({
      name: row.column_name,
      dataType: row.data_type,
      udtName: row.udt_name,
    });
    columnsByTable.set(row.table_name, list);
  }

  const fkRes = await client.query<{
    child_table: string;
    parent_table: string;
  }>(
    `SELECT DISTINCT tc.table_name AS child_table, ccu.table_name AS parent_table
     FROM information_schema.table_constraints tc
     JOIN information_schema.constraint_column_usage ccu
       ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
     WHERE tc.constraint_type = 'FOREIGN KEY'
       AND tc.table_schema = 'public'`
  );

  const parentsOf = new Map<string, Set<string>>();
  const childrenOf = new Map<string, Set<string>>();

  for (const t of allPublicTables) {
    parentsOf.set(t, new Set());
    childrenOf.set(t, new Set());
  }

  for (const edge of fkRes.rows) {
    if (
      edge.child_table === edge.parent_table ||
      !tableSet.has(edge.child_table) ||
      !tableSet.has(edge.parent_table)
    ) {
      continue;
    }
    parentsOf.get(edge.child_table)!.add(edge.parent_table);
    childrenOf.get(edge.parent_table)!.add(edge.child_table);
  }

  // Kahn's topological sort (parents before children)
  const inDegree = new Map<string, number>();
  const queue: string[] = [];
  for (const t of allPublicTables) {
    const deg = parentsOf.get(t)!.size;
    inDegree.set(t, deg);
    if (deg === 0) {
      queue.push(t);
    }
  }
  queue.sort();

  const sorted: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    sorted.push(current);
    const children = Array.from(childrenOf.get(current) || []).sort();
    for (const child of children) {
      const nextDeg = (inDegree.get(child) || 0) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }

  // Fallback append in deterministic order if any cycle ever existed
  if (sorted.length < allPublicTables.length) {
    for (const t of allPublicTables) {
      if (!sorted.includes(t)) {
        sorted.push(t);
      }
    }
  }

  return { tableOrder: sorted, columnsByTable };
}

function serializeExportValue(value: any, col: SnapshotColumnMeta): any {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (col.udtName === 'jsonb' || col.udtName === 'json') {
    return value;
  }
  return value;
}

function serializeImportValue(value: any, col: SnapshotColumnMeta): any {
  if (value === null || value === undefined) return null;
  if (col.udtName === 'jsonb' || col.udtName === 'json') {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  if (col.udtName === 'bool') {
    return Boolean(value);
  }
  return value;
}

export async function exportDatabaseSnapshot(
  actor: {
    id?: string | null;
    publicId?: string | null;
    email: string;
  },
  options?: {
    excludeTables?: string[];
  }
): Promise<DatabaseSnapshotPayload> {
  const db = await getDb();
  const topology = await getSchemaTopology(db);
  const extraExclude = new Set((options?.excludeTables || []).map((t) => String(t).trim()));

  const includedTables = topology.tableOrder.filter((t) => !extraExclude.has(t));
  const tables: DatabaseSnapshotPayload['tables'] = {};
  let totalRows = 0;

  for (const tableName of includedTables) {
    const quotedTable = assertSafeIdentifier(tableName);
    const cols = topology.columnsByTable.get(tableName) || [];
    if (cols.length === 0) {
      tables[tableName] = { columns: [], rows: [] };
      continue;
    }

    const colSelectSql = cols.map((c) => assertSafeIdentifier(c.name)).join(', ');
    const rowsRes = await db.query<Record<string, any>>(
      `SELECT ${colSelectSql} FROM ${quotedTable}`
    );

    const serializedRows = rowsRes.rows.map((row) => {
      const out: Record<string, any> = {};
      for (const col of cols) {
        out[col.name] = serializeExportValue(row[col.name], col);
      }
      return out;
    });

    totalRows += serializedRows.length;
    tables[tableName] = {
      columns: cols,
      rows: serializedRows,
    };
  }

  // Export live sequence values
  const sequences: Record<string, number> = {};
  try {
    const seqRes = await db.query<{ last_value: string }>(
      `SELECT last_value::text FROM bsc_deposit_derivation_index_seq`
    );
    if (seqRes.rows[0]?.last_value !== undefined) {
      sequences.bsc_deposit_derivation_index_seq = Number(seqRes.rows[0].last_value);
    }
  } catch {
    // Sequence optional
  }

  const metricsRes = await db.query<{
    users_cnt: number;
    active_nodes: number;
    total_phivo: string;
  }>(`
    SELECT
      (SELECT count(*)::int FROM users) AS users_cnt,
      (SELECT count(*)::int FROM nodes WHERE status = 'ACTIVE') AS active_nodes,
      (SELECT COALESCE(SUM(amount), 0)::text FROM node_rewards WHERE status IN ('ACCRUED', 'CLAIMED')) AS total_phivo
  `);
  const metrics = metricsRes.rows[0] || {
    users_cnt: 0,
    active_nodes: 0,
    total_phivo: '0',
  };

  try {
    await db.query(
      `INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
       VALUES ($1, $2, 'ADMIN_DATABASE_SNAPSHOT_EXPORTED', 'INFO', $3::jsonb, CURRENT_TIMESTAMP)`,
      [
        `DB-EXP-${uuidv4()}`,
        actor.id || null,
        JSON.stringify({
          exportedBy: actor.email,
          actorPublicId: actor.publicId || null,
          tableCount: includedTables.length,
          totalRows,
          usersCount: metrics.users_cnt,
          activeNodesCount: metrics.active_nodes,
          totalPhivoEarned: metrics.total_phivo,
        }),
      ]
    );
  } catch (err) {
    console.warn('[DatabaseSnapshot] Non-fatal audit log error on export:', err);
  }

  return {
    format: SNAPSHOT_FORMAT,
    exportedAt: new Date().toISOString(),
    exportedBy: actor.email,
    sourceSchema: 'public',
    summary: {
      tableCount: includedTables.length,
      totalRows,
      usersCount: Number(metrics.users_cnt || 0),
      activeNodesCount: Number(metrics.active_nodes || 0),
      totalPhivoEarned: String(metrics.total_phivo || '0'),
    },
    sequences,
    tableOrder: includedTables,
    tables,
  };
}

export async function importDatabaseSnapshot(
  snapshot: DatabaseSnapshotPayload,
  actor: {
    id?: string | null;
    publicId?: string | null;
    email?: string | null;
    sessionTokenHash?: string | null;
    dbClient?: DatabaseClient;
  }
): Promise<SnapshotImportResult> {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Invalid snapshot payload.');
  }
  if (snapshot.format !== SNAPSHOT_FORMAT) {
    throw new Error(`Unsupported snapshot format: ${String((snapshot as any).format || 'unknown')}`);
  }
  if (!snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new Error('Snapshot payload is missing tables.');
  }

  const requiredTables = ['users', 'nodes', 'user_referrals', 'financial_ledger_entries'];
  for (const reqTable of requiredTables) {
    if (!snapshot.tables[reqTable] || !Array.isArray(snapshot.tables[reqTable].rows)) {
      throw new Error(`Snapshot is missing required table '${reqTable}'.`);
    }
  }
  if (snapshot.tables.users.rows.length === 0) {
    throw new Error('Refusing to restore an empty users table snapshot.');
  }

  const db = actor.dbClient || await getDb();

  return await db.transaction(async (tx) => {
    await tx.query(`SET LOCAL statement_timeout = '120000'`);

    // 1. Preserve ALL active non-revoked, non-expired sessions mapped by user email
    //    so currently logged-in users/admins remain authenticated after restore.
    const preservedSessionsRes = await tx.query<{
      id: string;
      token_hash: string;
      user_agent: string | null;
      ip_address: string | null;
      expires_at: string | Date;
      created_at: string | Date;
      user_email: string;
    }>(
      `SELECT s.id, s.token_hash, s.user_agent, s.ip_address, s.expires_at, s.created_at, u.email AS user_email
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.revoked_at IS NULL AND s.expires_at > CURRENT_TIMESTAMP`
    );
    const preservedSessions = preservedSessionsRes.rows;

    // 2. Resolve target DB topology
    const targetTopology = await getSchemaTopology(tx);
    const targetTablesToTruncateRes = await tx.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name ASC`
    );
    const allTargetTableNames = targetTablesToTruncateRes.rows.map((r) => r.table_name);

    // 3. Clear all public tables atomically before restoring snapshot
    if (allTargetTableNames.length > 0) {
      const truncateListSql = allTargetTableNames.map(assertSafeIdentifier).join(', ');
      await tx.query(`TRUNCATE TABLE ${truncateListSql} RESTART IDENTITY CASCADE`);
    }

    // 4. Insert rows in FK-safe topological order
    let restoredTables = 0;
    let restoredRows = 0;

    for (const tableName of targetTopology.tableOrder) {
      const sourceTableData = snapshot.tables[tableName];
      if (!sourceTableData || !Array.isArray(sourceTableData.rows) || sourceTableData.rows.length === 0) {
        continue;
      }

      const targetCols = targetTopology.columnsByTable.get(tableName) || [];
      if (targetCols.length === 0) continue;

      const sourceColNames = new Set(
        (sourceTableData.columns || []).map((c) => c.name).filter((n) => VALID_SQL_IDENT_REGEX.test(n))
      );
      const activeCols = targetCols.filter((c) =>
        sourceColNames.size > 0
          ? sourceColNames.has(c.name)
          : Object.prototype.hasOwnProperty.call(sourceTableData.rows[0], c.name)
      );

      if (activeCols.length === 0) continue;

      const quotedTable = assertSafeIdentifier(tableName);
      const colNamesSql = activeCols.map((c) => assertSafeIdentifier(c.name)).join(', ');

      // Keep well below PostgreSQL's 65,535 bind parameter limit per query
      const maxBatchByParams = Math.max(1, Math.floor(30000 / activeCols.length));
      const batchSize = Math.min(200, maxBatchByParams);

      for (let offset = 0; offset < sourceTableData.rows.length; offset += batchSize) {
        const chunk = sourceTableData.rows.slice(offset, offset + batchSize);
        const params: any[] = [];
        const valueTuples: string[] = [];

        for (const row of chunk) {
          const placeholders: string[] = [];
          for (const col of activeCols) {
            params.push(serializeImportValue(row[col.name], col));
            const idx = params.length;
            if (col.udtName === 'jsonb') {
              placeholders.push(`$${idx}::jsonb`);
            } else if (col.udtName === 'json') {
              placeholders.push(`$${idx}::json`);
            } else {
              placeholders.push(`$${idx}`);
            }
          }
          valueTuples.push(`(${placeholders.join(', ')})`);
        }

        await tx.query(
          `INSERT INTO ${quotedTable} (${colNamesSql}) VALUES ${valueTuples.join(', ')}`,
          params
        );
      }

      restoredTables += 1;
      restoredRows += sourceTableData.rows.length;
    }

    // 5. Enforce primary Super Admin and View-Only Admin roles on restored users
    await tx.query(
      `UPDATE users
       SET role = 'ADMIN'
       WHERE LOWER(TRIM(email)) IN ('phivonexcore@gmail.com', 'shahjalal639832@gmail.com', 'md.asifuzzman.dhakacollege@gmail.com', 'admin@phivonex.com')
         AND COALESCE(role, 'USER') <> 'ADMIN'`
    );

    // 6. Restore sequence state
    const seqVal = Number(snapshot.sequences?.bsc_deposit_derivation_index_seq || 0);
    if (Number.isFinite(seqVal) && seqVal > 0) {
      try {
        await tx.query(
          `SELECT setval('public.bsc_deposit_derivation_index_seq', GREATEST($1::bigint, 1), true)`,
          [Math.floor(seqVal)]
        );
      } catch {
        // Ignore if sequence does not exist
      }
    }

    // 7. Re-link active sessions mapped by email to restored users
    let sessionPreserved = false;
    for (const sess of preservedSessions) {
      const normalizedEmail = String(sess.user_email || '').trim().toLowerCase();
      if (!normalizedEmail) continue;
      const restoredUserRes = await tx.query<{ id: string }>(
        `SELECT id FROM users WHERE LOWER(TRIM(email)) = $1 LIMIT 1`,
        [normalizedEmail]
      );
      if (restoredUserRes.rows.length === 0) continue;

      const restoredUserId = restoredUserRes.rows[0].id;
      await tx.query(
        `INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, expires_at, created_at, last_used_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [
          sess.id || uuidv4(),
          restoredUserId,
          sess.token_hash,
          sess.user_agent,
          sess.ip_address,
          sess.expires_at,
          sess.created_at,
        ]
      );
      if (actor.sessionTokenHash && sess.token_hash === actor.sessionTokenHash) {
        sessionPreserved = true;
      }
    }

    // 8. Record completion marker so automatic startup bootstrap never re-runs over restored state
    await tx.query(
      `INSERT INTO unilevel_master_configs (config_key, config_value, description, updated_at)
       VALUES ('production_snapshot_v1_bootstrapped', 1, 'PHIVONEX production snapshot v1 initialized', CURRENT_TIMESTAMP)
       ON CONFLICT (config_key) DO UPDATE SET
         config_value = EXCLUDED.config_value,
         description = EXCLUDED.description,
         updated_at = CURRENT_TIMESTAMP`
    );

    // 9. Read live restored metrics
    const verifyRes = await tx.query<{
      total_users: number;
      active_users: number;
      active_nodes: number;
      available_nodes: number;
      total_phivo: string;
      ledger_entries: number;
      node_orders: number;
      referrals: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM users) AS total_users,
        (SELECT count(*)::int FROM users WHERE status = 'ACTIVE') AS active_users,
        (SELECT count(*)::int FROM nodes WHERE status = 'ACTIVE') AS active_nodes,
        (SELECT count(*)::int FROM nodes WHERE status = 'AVAILABLE') AS available_nodes,
        (SELECT COALESCE(SUM(amount), 0)::text FROM node_rewards WHERE status IN ('ACCRUED', 'CLAIMED')) AS total_phivo,
        (SELECT count(*)::int FROM financial_ledger_entries) AS ledger_entries,
        (SELECT count(*)::int FROM node_orders) AS node_orders,
        (SELECT count(*)::int FROM user_referrals) AS referrals
    `);

    const v = verifyRes.rows[0];

    await tx.query(
      `INSERT INTO security_audit_logs (trace_id, actor_user_id, action_type, severity, payload, created_at)
       VALUES ($1, $2, 'ADMIN_DATABASE_SNAPSHOT_RESTORED', 'CRITICAL', $3::jsonb, CURRENT_TIMESTAMP)`,
      [
        `DB-IMP-${uuidv4()}`,
        actor.id || null,
        JSON.stringify({
          restoredBy: actor.email || 'ADMIN_KEY',
          restoredTables,
          restoredRows,
          totalUsers: v.total_users,
          activeNodes: v.active_nodes,
          totalPhivoEarned: v.total_phivo,
          sessionPreserved,
        }),
      ]
    );

    return {
      success: true,
      restoredTables,
      restoredRows,
      summary: {
        totalUsers: Number(v.total_users || 0),
        activeUsers: Number(v.active_users || 0),
        activeNodes: Number(v.active_nodes || 0),
        availableNodes: Number(v.available_nodes || 0),
        totalPhivoEarned: String(v.total_phivo || '0'),
        ledgerEntries: Number(v.ledger_entries || 0),
        nodeOrders: Number(v.node_orders || 0),
        referrals: Number(v.referrals || 0),
      },
      sessionPreserved,
      restoredAt: new Date().toISOString(),
    };
  });
}

let bootstrapPromise: Promise<void> | null = null;
let bootstrapCompleted = false;

export function isProductionBootstrapCompleted(): boolean {
  return bootstrapCompleted;
}

function resolveBootstrapSnapshotPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'src/server/bootstrap/production-snapshot.json.gz'),
    path.resolve(process.cwd(), 'server/bootstrap/production-snapshot.json.gz'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Automatically populates an empty or freshly-provisioned Cloud SQL PostgreSQL database
 * from the baked-in production snapshot on first startup, safely guarded by a PostgreSQL
 * advisory lock and idempotency checks so already-populated databases (like Studio DB)
 * are never overwritten.
 */
export async function ensureProductionSnapshotBootstrapped(dbOverride?: DatabaseClient): Promise<void> {
  if (bootstrapCompleted) return;

  if (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.PGLITE_DATA_DIR?.trim()) ||
    process.env.SKIP_PRODUCTION_SNAPSHOT_BOOTSTRAP === '1'
  ) {
    bootstrapCompleted = true;
    return;
  }

  if (bootstrapPromise) {
    return bootstrapPromise;
  }

  bootstrapPromise = (async () => {
    const db = dbOverride || await getDb();
    let lockAcquired = false;

    try {
      try {
        await db.query(`SELECT pg_advisory_lock(84729103)`);
        lockAcquired = true;
      } catch {
        // Non-fatal in PGlite if advisory lock is unavailable
      }

      const markerRes = await db
        .query<{ config_value: string }>(
          `SELECT config_value::text FROM unilevel_master_configs WHERE config_key = 'production_snapshot_v1_bootstrapped' LIMIT 1`
        )
        .catch(() => ({ rows: [] as Array<{ config_value: string }> }));

      if (Number(markerRes.rows[0]?.config_value || 0) >= 1) {
        bootstrapCompleted = true;
        return;
      }

      const stateRes = await db.query<{
        active_nodes: number;
        total_users: number;
      }>(`
        SELECT
          (SELECT count(*)::int FROM nodes WHERE status = 'ACTIVE') AS active_nodes,
          (SELECT count(*)::int FROM users) AS total_users
      `);
      const activeNodes = Number(stateRes.rows[0]?.active_nodes || 0);
      const totalUsers = Number(stateRes.rows[0]?.total_users || 0);

      // Never touch an already-populated environment (Studio DB or previously live prod DB)
      if (activeNodes >= 30 || totalUsers >= 100) {
        await db.query(
          `INSERT INTO unilevel_master_configs (config_key, config_value, description, updated_at)
           VALUES ('production_snapshot_v1_bootstrapped', 1, 'Existing populated database verified', CURRENT_TIMESTAMP)
           ON CONFLICT (config_key) DO UPDATE SET
             config_value = EXCLUDED.config_value,
             updated_at = CURRENT_TIMESTAMP`
        );
        bootstrapCompleted = true;
        console.log(`[DatabaseSnapshot] Existing populated database preserved (${totalUsers} users, ${activeNodes} active nodes).`);
        return;
      }

      const snapshotPath = resolveBootstrapSnapshotPath();
      if (!snapshotPath) {
        console.warn('[DatabaseSnapshot] Bootstrap snapshot archive not found; skipping auto-restore.');
        bootstrapCompleted = true;
        return;
      }

      console.log(`[DatabaseSnapshot] Fresh database detected (${totalUsers} users, ${activeNodes} active nodes). Applying automatic production snapshot bootstrap...`);
      const compressed = fs.readFileSync(snapshotPath);
      const jsonStr = zlib.gunzipSync(compressed).toString('utf-8');
      const payload = JSON.parse(jsonStr) as DatabaseSnapshotPayload;

      const result = await importDatabaseSnapshot(payload, {
        email: 'system-bootstrap@phivonex.online',
        dbClient: db,
      });

      bootstrapCompleted = true;
      console.log(
        `[DatabaseSnapshot] Production bootstrap completed: ${result.summary.totalUsers} users, ${result.summary.activeNodes} active nodes, ${result.summary.totalPhivoEarned} PHIVO restored across ${result.restoredTables} tables (${result.restoredRows} rows).`
      );
    } catch (err: any) {
      console.error('[DatabaseSnapshot] Automatic production bootstrap error:', err?.message || err);
    } finally {
      if (lockAcquired) {
        await db.query(`SELECT pg_advisory_unlock(84729103)`).catch(() => {});
      }
      bootstrapPromise = null;
    }
  })();

  return bootstrapPromise;
}
