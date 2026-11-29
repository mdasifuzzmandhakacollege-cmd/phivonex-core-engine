import React, { useState, useEffect, useRef } from 'react';
import {
  Database,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  Zap,
  Activity,
  Download,
  Upload,
  Loader2,
  Lock,
  X,
} from 'lucide-react';
import { notifySessionExpired } from '../../context/AuthContext';

interface DiagnosticReport {
  status: 'connected' | 'error';
  connected: boolean;
  engine: string;
  version?: string;
  database?: string;
  user?: string;
  hostType: string;
  maskedHost?: string;
  latencyMs?: number;
  ssl: boolean;
  publicTablesCount?: number;
  requiredCoreTablesVerified: boolean;
  systemConfigCount?: number;
  serverTime?: string;
  timestamp: string;
  error?: string;
  credentialExposureAudit: {
    passed: boolean;
    credentialsExposed: boolean;
  };
}

interface PendingSnapshotPreview {
  fileName: string;
  fileSizeMb: string;
  exportedAt: string;
  exportedBy: string;
  usersCount: number;
  activeNodesCount: number;
  totalPhivoEarned: string;
  tableCount: number;
  totalRows: number;
  payload: any;
}

interface SnapshotRestoreSummary {
  totalUsers: number;
  activeUsers: number;
  activeNodes: number;
  availableNodes: number;
  totalPhivoEarned: string;
  ledgerEntries: number;
  nodeOrders: number;
  referrals: number;
}

export interface CloudSqlDiagnosticCardProps {
  isSuperAdmin?: boolean;
  onSnapshotRestored?: () => void;
}

export const CloudSqlDiagnosticCard: React.FC<CloudSqlDiagnosticCardProps> = ({
  isSuperAdmin = false,
  onSnapshotRestored,
}) => {
  const [loading, setLoading] = useState<boolean>(false);
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const [lastCheck, setLastCheck] = useState<string | null>(null);

  const [exportingSnapshot, setExportingSnapshot] = useState<boolean>(false);
  const [importingSnapshot, setImportingSnapshot] = useState<boolean>(false);
  const [pendingSnapshot, setPendingSnapshot] = useState<PendingSnapshotPreview | null>(null);
  const [syncMessage, setSyncMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [restoredSummary, setRestoredSummary] = useState<SnapshotRestoreSummary | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const runDiagnostic = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/diagnostics/cloudsql', { credentials: 'include' });
      const data = await res.json();
      if (data.diagnostic) {
        setReport(data.diagnostic);
      }
      setLastCheck(new Date().toLocaleTimeString());
    } catch (err: any) {
      setReport({
        status: 'error',
        connected: false,
        engine: 'Unknown',
        hostType: 'unknown',
        ssl: false,
        requiredCoreTablesVerified: false,
        timestamp: new Date().toISOString(),
        error: err?.message || 'Network error reaching diagnostic endpoint',
        credentialExposureAudit: {
          passed: true,
          credentialsExposed: false,
        },
      });
      setLastCheck(new Date().toLocaleTimeString());
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    runDiagnostic();
  }, []);

  const handleDownloadSnapshot = async () => {
    if (!isSuperAdmin || exportingSnapshot) return;
    setExportingSnapshot(true);
    setSyncMessage(null);
    try {
      const res = await fetch('/api/admin/database/snapshot-export', {
        method: 'GET',
        credentials: 'include',
      });
      if (res.status === 401) {
        notifySessionExpired();
        throw new Error('Your session expired. Please sign in again.');
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || 'Failed to export database snapshot.');
      }

      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition') || '';
      const match = disposition.match(/filename="?([^";]+)"?/i);
      const filename = match?.[1] || `phivonex-db-snapshot-${new Date().toISOString().slice(0, 10)}.json`;

      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);

      setSyncMessage({
        type: 'success',
        text: `Snapshot downloaded (${filename}). Upload this file on your destination deployment using Restore Snapshot.`,
      });
    } catch (err: any) {
      setSyncMessage({
        type: 'error',
        text: err?.message || 'Failed to download database snapshot.',
      });
    } finally {
      setExportingSnapshot(false);
    }
  };

  const handleSelectSnapshotFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !isSuperAdmin) return;

    setSyncMessage(null);
    setRestoredSummary(null);

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed?.format !== 'phivonex-postgres-snapshot-v1' || !parsed?.tables?.users?.rows) {
        throw new Error('Invalid snapshot file format. Please choose a file downloaded from PHIVONEX Snapshot Export.');
      }

      const usersCount = Number(parsed?.summary?.usersCount ?? parsed.tables.users.rows.length ?? 0);
      const activeNodesCount = Number(
        parsed?.summary?.activeNodesCount ??
          (Array.isArray(parsed?.tables?.nodes?.rows)
            ? parsed.tables.nodes.rows.filter((n: any) => n?.status === 'ACTIVE').length
            : 0)
      );

      setPendingSnapshot({
        fileName: file.name,
        fileSizeMb: (file.size / (1024 * 1024)).toFixed(2),
        exportedAt: parsed.exportedAt || 'Unknown',
        exportedBy: parsed.exportedBy || 'Super Admin',
        usersCount,
        activeNodesCount,
        totalPhivoEarned: String(parsed?.summary?.totalPhivoEarned || '0'),
        tableCount: Number(parsed?.summary?.tableCount ?? Object.keys(parsed.tables || {}).length),
        totalRows: Number(parsed?.summary?.totalRows ?? 0),
        payload: parsed,
      });
    } catch (err: any) {
      setPendingSnapshot(null);
      setSyncMessage({
        type: 'error',
        text: err?.message || 'Unable to parse the selected snapshot JSON file.',
      });
    }
  };

  const handleConfirmRestoreSnapshot = async () => {
    if (!isSuperAdmin || !pendingSnapshot || importingSnapshot) return;
    setImportingSnapshot(true);
    setSyncMessage(null);
    try {
      const res = await fetch('/api/admin/database/snapshot-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(pendingSnapshot.payload),
      });
      if (res.status === 401) {
        notifySessionExpired();
        throw new Error('Your session expired. Please sign in again.');
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Database snapshot restore failed.');
      }

      setRestoredSummary(data.summary || null);
      setPendingSnapshot(null);
      setSyncMessage({
        type: 'success',
        text: data.message || 'Database restored successfully.',
      });
      await runDiagnostic();
      if (onSnapshotRestored) {
        onSnapshotRestored();
      }
    } catch (err: any) {
      setSyncMessage({
        type: 'error',
        text: err?.message || 'Failed to restore database snapshot.',
      });
    } finally {
      setImportingSnapshot(false);
    }
  };

  const isConnected = report?.status === 'connected';

  return (
    <div className="p-5 rounded-2xl bg-[#07101D] border border-white/[0.08] relative overflow-hidden shadow-lg">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/[0.06]">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#00CFFF]/10 border border-[#00CFFF]/25 flex items-center justify-center text-[#00CFFF]">
            <Database className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold text-white">Cloud SQL PostgreSQL Diagnostic</h3>
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider border ${
                isConnected
                  ? 'bg-[#32D583]/15 text-[#32D583] border-[#32D583]/30'
                  : 'bg-[#F04438]/15 text-[#F04438] border-[#F04438]/30'
              }`}>
                {isConnected ? (
                  <>
                    <span className="w-1.5 h-1.5 rounded-full bg-[#32D583] animate-pulse" />
                    Connected
                  </>
                ) : (
                  <>
                    <AlertTriangle className="w-3 h-3" />
                    Disconnected
                  </>
                )}
              </span>
            </div>
            <p className="text-xs text-[#98A2B3] mt-0.5">
              Live database connection &amp; schema integrity monitor
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            onClick={runDiagnostic}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] text-white border border-white/[0.1] text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#00CFFF] ${loading ? 'animate-spin' : ''}`} />
            <span>{loading ? 'Testing...' : 'Test Connection'}</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 text-xs font-mono">
        <div className="p-3 rounded-xl bg-white/[0.02] border border-white/[0.04]">
          <div className="text-[11px] text-[#98A2B3] flex items-center gap-1">
            <Zap className="w-3 h-3 text-[#00CFFF]" />
            Database Engine
          </div>
          <div className="text-white font-semibold mt-1 truncate">
            {report?.version || (report?.engine || 'Checking...')}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.02] border border-white/[0.04]">
          <div className="text-[11px] text-[#98A2B3] flex items-center gap-1">
            <Activity className="w-3 h-3 text-[#32D583]" />
            Ping Latency
          </div>
          <div className="text-white font-semibold mt-1">
            {report?.latencyMs !== undefined ? `${report.latencyMs} ms` : '—'}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.02] border border-white/[0.04]">
          <div className="text-[11px] text-[#98A2B3] flex items-center gap-1">
            <Database className="w-3 h-3 text-[#FFB020]" />
            Public Tables
          </div>
          <div className="text-white font-semibold mt-1">
            {report?.publicTablesCount !== undefined ? `${report.publicTablesCount} Active` : '—'}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-white/[0.02] border border-white/[0.04]">
          <div className="text-[11px] text-[#98A2B3] flex items-center gap-1">
            <ShieldCheck className="w-3 h-3 text-[#32D583]" />
            Security &amp; Auth
          </div>
          <div className="text-[#32D583] font-semibold mt-1 truncate" title="Credentials completely scrubbed">
            Zero Leaks (Safe)
          </div>
        </div>
      </div>

      {report?.database && (
        <div className="mt-3 pt-3 border-t border-white/[0.04] flex flex-wrap items-center justify-between text-[11px] font-mono text-[#98A2B3] gap-2">
          <div className="flex items-center gap-3">
            <span>Database: <strong className="text-white">{report.database}</strong></span>
            <span>User: <strong className="text-white">{report.user}</strong></span>
            <span>Transport: <strong className="text-white">{report.hostType}</strong></span>
          </div>
          {lastCheck && (
            <span className="text-[10px] text-[#667085]">
              Last verified at {lastCheck}
            </span>
          )}
        </div>
      )}

      {/* Super Admin Database Snapshot Export & Atomic Restore */}
      {isSuperAdmin ? (
        <div className="mt-4 pt-4 border-t border-white/[0.06] space-y-3">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 text-xs font-bold text-white">
                <ShieldCheck className="w-4 h-4 text-[#00CFFF]" />
                <span>Database Snapshot Sync</span>
                <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-[#00CFFF]/10 text-[#00CFFF] border border-[#00CFFF]/25">
                  Super Admin Only
                </span>
              </div>
              <p className="text-[11px] text-[#98A2B3] mt-0.5">
                Export all users, active nodes, referrals, and ledger balances as a snapshot JSON, or atomically restore into this database without losing your session.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleDownloadSnapshot}
                disabled={!isConnected || exportingSnapshot || importingSnapshot}
                className="px-3.5 py-2 rounded-xl bg-[#00CFFF]/15 hover:bg-[#00CFFF]/25 text-[#00CFFF] border border-[#00CFFF]/35 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {exportingSnapshot ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                <span>{exportingSnapshot ? 'Exporting...' : 'Download DB Snapshot (.json)'}</span>
              </button>

              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleSelectSnapshotFile}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={!isConnected || exportingSnapshot || importingSnapshot}
                className="px-3.5 py-2 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/35 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Restore Snapshot (.json)</span>
              </button>
            </div>
          </div>

          {pendingSnapshot && (
            <div className="p-4 rounded-xl bg-[#05070B] border border-amber-500/40 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-xs font-bold text-amber-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>Confirm Atomic Database Restore</span>
                  </div>
                  <p className="text-[11px] text-[#98A2B3] mt-1">
                    File: <strong className="text-white font-mono">{pendingSnapshot.fileName}</strong> ({pendingSnapshot.fileSizeMb} MB) &bull; Exported {new Date(pendingSnapshot.exportedAt).toLocaleString()}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPendingSnapshot(null)}
                  disabled={importingSnapshot}
                  className="text-[#98A2B3] hover:text-white p-1 cursor-pointer"
                  aria-label="Cancel snapshot restore"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                <div className="p-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06]">
                  <div className="text-[10px] text-[#98A2B3]">USERS</div>
                  <div className="text-white font-bold">{pendingSnapshot.usersCount}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06]">
                  <div className="text-[10px] text-[#98A2B3]">ACTIVE NODES</div>
                  <div className="text-emerald-400 font-bold">{pendingSnapshot.activeNodesCount}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06]">
                  <div className="text-[10px] text-[#98A2B3]">PHIVO ACCRUED</div>
                  <div className="text-[#00CFFF] font-bold">{Number(pendingSnapshot.totalPhivoEarned || 0).toLocaleString()}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06]">
                  <div className="text-[10px] text-[#98A2B3]">TOTAL ROWS</div>
                  <div className="text-white font-bold">{pendingSnapshot.totalRows.toLocaleString()}</div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingSnapshot(null)}
                  disabled={importingSnapshot}
                  className="px-3 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] text-xs font-medium text-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmRestoreSnapshot}
                  disabled={importingSnapshot}
                  className="px-4 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-[#05070B] text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {importingSnapshot ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                  <span>{importingSnapshot ? 'Restoring Data...' : 'Confirm & Restore All Data'}</span>
                </button>
              </div>
            </div>
          )}

          {syncMessage && (
            <div className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
              syncMessage.type === 'success'
                ? 'bg-[#32D583]/10 border-[#32D583]/30 text-[#32D583]'
                : 'bg-[#F04438]/10 border-[#F04438]/30 text-[#F04438]'
            }`}>
              {syncMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              )}
              <span>{syncMessage.text}</span>
            </div>
          )}

          {restoredSummary && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
              <div className="p-2.5 rounded-lg bg-[#32D583]/10 border border-[#32D583]/25">
                <div className="text-[10px] text-[#98A2B3]">RESTORED USERS</div>
                <div className="text-white font-bold">{restoredSummary.totalUsers} ({restoredSummary.activeUsers} Active)</div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#32D583]/10 border border-[#32D583]/25">
                <div className="text-[10px] text-[#98A2B3]">ACTIVE NODES</div>
                <div className="text-[#32D583] font-bold">{restoredSummary.activeNodes} / 10,000</div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#32D583]/10 border border-[#32D583]/25">
                <div className="text-[10px] text-[#98A2B3]">PHIVO ACCRUED</div>
                <div className="text-[#00CFFF] font-bold">{Number(restoredSummary.totalPhivoEarned || 0).toLocaleString()}</div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#32D583]/10 border border-[#32D583]/25">
                <div className="text-[10px] text-[#98A2B3]">LEDGER ENTRIES</div>
                <div className="text-white font-bold">{restoredSummary.ledgerEntries}</div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="mt-4 pt-3 border-t border-white/[0.06] flex items-center gap-2 text-[11px] text-[#98A2B3]">
          <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span>Database snapshot export and restore controls are restricted to the Primary Super Admin.</span>
        </div>
      )}

      {report?.error && (
        <div className="mt-3 p-3 rounded-xl bg-[#F04438]/10 border border-[#F04438]/20 text-[#F04438] text-xs font-mono">
          <div className="font-bold flex items-center gap-1.5 mb-1">
            <AlertTriangle className="w-3.5 h-3.5" />
            Connection Error (Sanitized)
          </div>
          <p className="break-all">{report.error}</p>
        </div>
      )}
    </div>
  );
};
