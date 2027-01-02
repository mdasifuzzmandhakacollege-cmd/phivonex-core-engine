import React, { useState, useEffect, useCallback } from 'react';
import {
  Lock,
  Unlock,
  CheckCircle2,
  AlertCircle,
  Clock,
  Trophy,
  Radar,
  ShieldCheck,
  Wallet,
  X,
  Loader2,
  Calendar,
} from 'lucide-react';

interface RankLadderItem {
  rankId: string;
  rankLevel: number;
  rankCode: string;
  rankName: string;
  requiredPersonalVolumeUsd: string;
  requiredLeftLegUsd: string;
  requiredRightLegUsd: string;
  requiredDirectActiveLegs: number;
  requiredSubRankCode: string | null;
  requiredSubRankLegs: number;
  milestoneBonusUsd: string;
  monthlySalaryUsd: string;
  globalPoolSharePct: string;
  isAchieved: boolean;
  isCurrentRank: boolean;
  isNextTargetRank: boolean;
  meetsPersonalVolume: boolean;
  meetsBinaryLegs: boolean;
  meetsDirectActiveLegs: boolean;
  meetsSubRankLegs: boolean;
  qualifiesNow: boolean;
  missingPersonalVolumeUsd: string;
  missingLeftLegUsd: string;
  missingRightLegUsd: string;
  missingSubRankLegs: number;
  progressPct: string;
  awardedAt: string | null;
  ledgerEntryId: string | null;
}

interface RankOverviewData {
  currentRank: {
    rankLevel: number;
    rankCode: string;
    rankName: string;
    monthlySalaryUsd: string;
    globalPoolSharePct: string;
  };
  personalActiveInvestmentUsd: string;
  binaryLegs: {
    leftLegQualifyingUsd: string;
    rightLegQualifyingUsd: string;
    binaryMatchingEnabled: false;
    binaryMatchingUsd: '0.00000000';
  };
  binaryMatchingUsd: '0.00000000';
  teamVolumeSummary: {
    activeDirectLegsCount: number;
  };
  rankLadder: RankLadderItem[];
  totalMilestoneBonusEarnedUsd: string;
  mainUsdtWalletBalance: string;
}

interface GenerationMatrixRow {
  generationLevel: number;
  commissionPct?: string;
  royaltyPercentage?: string | number;
  requiredPersonalActiveUsd?: string;
  requiredDirectActiveReferrals?: number;
  isUnlocked: boolean;
  missingPersonalUsd: string;
  missingDirectSponsors: number;
  totalEarnedUsd?: string;
}

interface RoyaltyOverviewData {
  personalActiveInvestmentUsd: string;
  directActiveSponsorsCount: number;
  unlockedGenerationsCount: number;
  maxGenerations: number;
  totalConfiguredCommissionPct: string;
  generationMatrix: GenerationMatrixRow[];
}

interface CompensationOverviewData {
  currentRankLevel: number;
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
    salaryAmountUsd: string;
    status: string;
    createdAt: string;
  }>;
  globalPoolPayouts: Array<{
    id: string;
    periodKey: string;
    rankLevel: number;
    payoutAmountUsd: string;
    allocationWeightPct: string;
    status: string;
    createdAt: string;
  }>;
}

function formatUsd(val?: string | number | null): string {
  const num = Number(val || 0);
  if (!Number.isFinite(num)) return '$0.00';
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatCountdownToPeriod(periodKey?: string | null, nowMs?: number): string {
  if (!periodKey || !/^\d{4}-\d{2}$/.test(periodKey)) return '00d 00h 00m 00s';
  const [yStr, mStr] = periodKey.split('-');
  const targetMs = Date.UTC(Number(yStr), Number(mStr) - 1, 1, 0, 0, 0);
  const diff = Math.max(0, targetMs - (nowMs ?? Date.now()));
  const days = Math.floor(diff / 86_400_000);
  const hours = Math.floor((diff % 86_400_000) / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  const seconds = Math.floor((diff % 60_000) / 1000);
  return `${String(days).padStart(2, '0')}d ${String(hours).padStart(2, '0')}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
}

export const MilestoneVestingTracker: React.FC = () => {
  const [rankData, setRankData] = useState<RankOverviewData | null>(null);
  const [royaltyData, setRoyaltyData] = useState<RoyaltyOverviewData | null>(null);
  const [compData, setCompData] = useState<CompensationOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [radarFilter, setRadarFilter] = useState<'all' | 'locked' | 'unlocked'>('all');
  const [gateRank, setGateRank] = useState<RankLadderItem | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [rankRes, royRes, compRes] = await Promise.allSettled([
        fetch('/api/unilevel/ranks/overview', { credentials: 'include' }),
        fetch('/api/unilevel/royalties/overview', { credentials: 'include' }),
        fetch('/api/unilevel/compensation/overview', { credentials: 'include' }),
      ]);

      if (rankRes.status === 'fulfilled' && rankRes.value.ok) {
        const j = await rankRes.value.json();
        setRankData((j.data || j) as RankOverviewData);
      }
      if (royRes.status === 'fulfilled' && royRes.value.ok) {
        const j = await royRes.value.json();
        setRoyaltyData((j.data || j) as RoyaltyOverviewData);
      }
      if (compRes.status === 'fulfilled' && compRes.value.ok) {
        const j = await compRes.value.json();
        setCompData((j.data || j) as CompensationOverviewData);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to synchronize vesting and unlock tracker.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const milestoneRanks = (rankData?.rankLadder || []).filter((r) => r.rankLevel >= 1);

  // Separate LOCKED / VESTING preview from SETTLED withdrawable balance
  const lockedMilestonePreviewTotal = milestoneRanks
    .filter((r) => !r.isAchieved && !r.ledgerEntryId)
    .reduce((acc, r) => acc + Number(r.milestoneBonusUsd || 0), 0);

  const filteredMatrix = (royaltyData?.generationMatrix || []).filter((g) => {
    if (radarFilter === 'locked') return !g.isUnlocked;
    if (radarFilter === 'unlocked') return g.isUnlocked;
    return true;
  });

  if (loading) {
    return (
      <div className="py-16 flex items-center justify-center rounded-2xl bg-[#04070A] border border-white/10">
        <Loader2 className="w-7 h-7 animate-spin text-[#00E5FF]" />
      </div>
    );
  }

  return (
    <div className="space-y-6 min-w-0">
      {errorMsg && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Strict Separation: SETTLED Withdrawable vs LOCKED / VESTING Preview */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="p-5 rounded-2xl bg-[#04070A] border border-[#00E676]/30 space-y-1.5">
          <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-slate-400">
            <span className="flex items-center gap-1.5">
              <Wallet className="w-3.5 h-3.5 text-[#00E676]" />
              Settled Main USDT Wallet
            </span>
            <span className="text-[#00E676]">Withdrawable</span>
          </div>
          <div className="text-2xl font-mono font-bold text-[#00E676] tabular-nums">
            {formatUsd(rankData?.mainUsdtWalletBalance)}
          </div>
          <div className="text-[11px] font-mono text-slate-400">
            Settled Milestones: {formatUsd(rankData?.totalMilestoneBonusEarnedUsd)}
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-[#04070A] border border-[#F5B800]/30 space-y-1.5">
          <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-slate-400">
            <span className="flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-[#F5B800]" />
              Locked / Vesting Milestone Preview
            </span>
            <span className="text-[#F5B800]">Non-Withdrawable</span>
          </div>
          <div className="text-2xl font-mono font-bold text-[#F5B800] tabular-nums">
            {formatUsd(lockedMilestonePreviewTotal)}
          </div>
          <div className="text-[11px] font-mono text-slate-400">
            Locked Salary: {formatUsd(compData?.totalSalaryLockedUsd)} · Pending Requirements
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-[#04070A] border border-[#00E5FF]/30 space-y-1.5">
          <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-slate-400">
            <span className="flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-[#00E5FF]" />
              Next Compensation Cycle ({compData?.nextPayoutPeriodKey || '—'})
            </span>
            <span className="text-[#00E5FF]">UTC</span>
          </div>
          <div className="text-2xl font-mono font-bold text-white tabular-nums">
            {formatCountdownToPeriod(compData?.nextPayoutPeriodKey, nowMs)}
          </div>
          <div className="text-[11px] font-mono text-slate-400">
            Salary Target: {formatUsd(compData?.monthlySalaryTargetUsd)} · Pool:{' '}
            {Number(compData?.globalPoolSharePct || 0).toFixed(2)}%
          </div>
        </div>
      </div>

      {/* Rank Milestone Vesting Meter Cards */}
      <div className="p-5 sm:p-6 rounded-2xl bg-[#0B0F14]/85 backdrop-blur-xl border border-white/10 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-white/[0.08] pb-4">
          <div>
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <Trophy className="w-4 h-4 text-[#F5B800]" />
              <span>Rank Milestone Vesting Meters</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Locked targets remain preview-only until both binary legs and personal qualifying stake meet threshold.
            </p>
          </div>
          <div className="text-[11px] font-mono text-slate-400 tabular-nums">
            Left: {formatUsd(rankData?.binaryLegs?.leftLegQualifyingUsd)} · Right:{' '}
            {formatUsd(rankData?.binaryLegs?.rightLegQualifyingUsd)} · Binary Matching: $0.00
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {milestoneRanks.map((rank) => {
            const pct = Math.min(100, Math.max(0, Number(rank.progressPct || 0)));
            const isUnlocked = rank.isAchieved || rank.qualifiesNow;
            const targetBonus = Number(rank.milestoneBonusUsd || 0);
            const accruedPreview = isUnlocked ? targetBonus : (targetBonus * pct) / 100;
            const remainingGap = Math.max(0, targetBonus - accruedPreview);

            return (
              <div
                key={rank.rankLevel}
                className={`p-4 rounded-xl bg-[#04070A] border flex flex-col justify-between gap-4 ${
                  rank.isAchieved
                    ? 'border-[#00E676]/40'
                    : rank.qualifiesNow
                    ? 'border-[#00E5FF]/50'
                    : 'border-white/10'
                }`}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-[10px] font-mono text-slate-400">
                        Rank {rank.rankLevel} · {rank.rankName}
                      </div>
                      <div className="text-lg font-mono font-bold text-[#F5B800] tabular-nums mt-0.5">
                        {formatUsd(targetBonus)}
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-mono font-semibold flex items-center gap-1 ${
                        isUnlocked ? 'text-[#00E676]' : 'text-[#F5B800]'
                      }`}
                    >
                      {isUnlocked ? (
                        <>
                          <Unlock className="w-3 h-3" />
                          <span>UNLOCKED_CLAIMABLE</span>
                        </>
                      ) : (
                        <>
                          <Lock className="w-3 h-3" />
                          <span>LOCKED_CONDITIONS_PENDING</span>
                        </>
                      )}
                    </span>
                  </div>

                  {/* Vesting Progress Bar */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-400 tabular-nums">
                      <span>Vesting Progress</span>
                      <span className="text-white">{pct.toFixed(1)}%</span>
                    </div>
                    <div className="h-2 rounded-full bg-white/[0.08] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${pct}%`,
                          backgroundColor: rank.isAchieved ? '#00E676' : '#00E5FF',
                        }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-400 tabular-nums">
                      <span>Accrued Preview: {formatUsd(accruedPreview)}</span>
                      <span>Gap: {formatUsd(remainingGap)}</span>
                    </div>
                  </div>

                  <div className="text-[10px] font-mono text-slate-400 pt-2 border-t border-white/[0.06] space-y-1">
                    <div>
                      Salary: <strong className="text-white">{formatUsd(rank.monthlySalaryUsd)}/mo</strong> · Pool:{' '}
                      <strong className="text-[#00E5FF]">{Number(rank.globalPoolSharePct || 0).toFixed(2)}%</strong>
                    </div>
                    <div>
                      Req: {formatUsd(rank.requiredPersonalVolumeUsd)} personal ·{' '}
                      {formatUsd(rank.requiredLeftLegUsd)} L / {formatUsd(rank.requiredRightLegUsd)} R
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setGateRank(rank)}
                  className={`w-full py-2 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer min-h-[40px] ${
                    rank.isAchieved
                      ? 'bg-[#00E676]/15 hover:bg-[#00E676]/25 text-[#00E676] border border-[#00E676]/30'
                      : 'bg-white/[0.05] hover:bg-white/[0.1] text-white border border-white/10'
                  }`}
                >
                  {rank.isAchieved ? 'View Settlement Details' : 'Claim / Unlock Requirements'}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* 16-Generation Unlock Radar */}
      <div className="p-5 sm:p-6 rounded-2xl bg-[#0B0F14]/85 backdrop-blur-xl border border-white/10 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
          <div>
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <Radar className="w-4 h-4 text-[#00E5FF]" />
              <span>16-Generation Unlock Radar</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Permanent stake counts Chrono Vaults™ + paid Genesis Core™ only ({royaltyData?.unlockedGenerationsCount ?? 0} /{' '}
              {royaltyData?.maxGenerations ?? 16} unlocked · {Number(royaltyData?.totalConfiguredCommissionPct || 0).toFixed(2)}% total cap).
            </p>
          </div>

          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#04070A] border border-white/10 w-fit">
            {(['all', 'locked', 'unlocked'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setRadarFilter(f)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium capitalize cursor-pointer transition-colors ${
                  radarFilter === f
                    ? 'bg-[#00E5FF] text-[#04070A]'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono">
            <thead>
              <tr className="border-b border-white/10 text-slate-400">
                <th className="py-2.5 px-3">Generation</th>
                <th className="py-2.5 px-3">Rate</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3">Missing Permanent Stake</th>
                <th className="py-2.5 px-3">Missing Direct Sponsors</th>
                <th className="py-2.5 px-3 text-right">Earned (Settled)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06] tabular-nums">
              {filteredMatrix.map((g) => {
                const rate = Number(g.commissionPct ?? g.royaltyPercentage ?? 0).toFixed(2);
                const missingStake = Number(g.missingPersonalUsd || 0);
                const missingDirects = Number(g.missingDirectSponsors || 0);
                return (
                  <tr key={g.generationLevel} className="hover:bg-white/[0.02]">
                    <td className="py-2.5 px-3 text-white font-semibold">
                      Gen {g.generationLevel}
                    </td>
                    <td className="py-2.5 px-3 text-[#00E5FF]">{rate}%</td>
                    <td className="py-2.5 px-3">
                      {g.isUnlocked ? (
                        <span className="text-[#00E676] inline-flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Unlocked
                        </span>
                      ) : (
                        <span className="text-[#F5B800] inline-flex items-center gap-1">
                          <Lock className="w-3.5 h-3.5" /> Locked
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-slate-300">
                      {missingStake > 0 ? `${formatUsd(missingStake)} Vaults/Nodes` : 'Met'}
                    </td>
                    <td className="py-2.5 px-3 text-slate-300">
                      {missingDirects > 0 ? `${missingDirects} direct(s)` : 'Met'}
                    </td>
                    <td className="py-2.5 px-3 text-right text-white">
                      {formatUsd(g.totalEarnedUsd)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Monthly Salary & Global Profit Pool Compensation Card */}
      <div className="p-5 sm:p-6 rounded-2xl bg-[#0B0F14]/85 backdrop-blur-xl border border-white/10 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-white/[0.08] pb-4">
          <div>
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <Clock className="w-4 h-4 text-[#00E676]" />
              <span>Monthly Salary &amp; {Number(compData?.globalPoolCapPct || 10).toFixed(0)}% Global Profit Pool</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Live policy status synced directly from leadership rank compensation engine.
            </p>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            Maintenance: {compData?.maintenanceMet ? 'Met' : 'Pending'} · Vesting Lock:{' '}
            {compData?.vestingLockEnabled ? 'Active' : 'Direct Settle'}
          </span>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 font-mono">
          <div className="p-4 rounded-xl bg-[#04070A] border border-white/10">
            <div className="text-[10px] uppercase text-slate-400">Current Salary Target</div>
            <div className="text-xl font-bold text-white tabular-nums mt-1">
              {formatUsd(compData?.monthlySalaryTargetUsd)}
            </div>
            <div className="text-[10px] text-slate-500 mt-0.5">Per Monthly Cycle</div>
          </div>

          <div className="p-4 rounded-xl bg-[#04070A] border border-white/10">
            <div className="text-[10px] uppercase text-slate-400">Salary Settled</div>
            <div className="text-xl font-bold text-[#00E676] tabular-nums mt-1">
              {formatUsd(compData?.totalSalarySettledUsd)}
            </div>
            <div className="text-[10px] text-slate-500 mt-0.5">Main USDT Wallet</div>
          </div>

          <div className="p-4 rounded-xl bg-[#04070A] border border-white/10">
            <div className="text-[10px] uppercase text-slate-400">Salary Locked</div>
            <div className="text-xl font-bold text-[#F5B800] tabular-nums mt-1">
              {formatUsd(compData?.totalSalaryLockedUsd)}
            </div>
            <div className="text-[10px] text-slate-500 mt-0.5">Vesting Preview</div>
          </div>

          <div className="p-4 rounded-xl bg-[#04070A] border border-white/10">
            <div className="text-[10px] uppercase text-slate-400">Global Pool Settled</div>
            <div className="text-xl font-bold text-[#00E5FF] tabular-nums mt-1">
              {formatUsd(compData?.totalGlobalPoolSettledUsd)}
            </div>
            <div className="text-[10px] text-slate-500 mt-0.5">
              Share: {Number(compData?.globalPoolSharePct || 0).toFixed(2)}%
            </div>
          </div>
        </div>
      </div>

      {/* Withdrawal / Claim Requirements Drawer */}
      {gateRank && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/65 backdrop-blur-xs"
          onClick={() => setGateRank(null)}
        >
          <aside
            className="w-full max-w-md h-full bg-[#04070A] border-l border-white/15 p-6 overflow-y-auto space-y-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-white/10 pb-4">
              <div>
                <div className="text-[10px] font-mono uppercase tracking-wider text-[#F5B800]">
                  Withdrawal &amp; Claim Gate
                </div>
                <h3 className="text-lg font-bold text-white mt-1">
                  Rank {gateRank.rankLevel} · {gateRank.rankName}
                </h3>
                <div className="text-xs font-mono text-slate-400 mt-0.5">
                  Target Milestone Bonus: {formatUsd(gateRank.milestoneBonusUsd)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setGateRank(null)}
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
                aria-label="Close requirements drawer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div
              className={`p-4 rounded-xl border text-xs font-mono ${
                gateRank.isAchieved
                  ? 'bg-[#00E676]/10 border-[#00E676]/30 text-[#00E676]'
                  : 'bg-[#F5B800]/10 border-[#F5B800]/30 text-[#F5B800]'
              }`}
            >
              {gateRank.isAchieved
                ? 'SETTLED — This milestone bonus has already been credited to your Main USDT Wallet.'
                : 'LOCKED_CONDITIONS_PENDING — Complete the remaining qualification requirements below to unlock settlement. Preview balances are never withdrawable before settlement.'}
            </div>

            <div className="space-y-3 font-mono text-xs">
              <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/10 flex items-center justify-between gap-3">
                <div>
                  <div className="text-white font-semibold">Personal Qualifying Stake</div>
                  <div className="text-[10px] text-slate-400">
                    Required: {formatUsd(gateRank.requiredPersonalVolumeUsd)} (Vaults + Nodes)
                  </div>
                </div>
                {gateRank.meetsPersonalVolume ? (
                  <span className="text-[#00E676] font-semibold">Met</span>
                ) : (
                  <span className="text-[#F5B800] tabular-nums">
                    -{formatUsd(gateRank.missingPersonalVolumeUsd)}
                  </span>
                )}
              </div>

              <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/10 flex items-center justify-between gap-3">
                <div>
                  <div className="text-white font-semibold">Left Binary Leg Volume</div>
                  <div className="text-[10px] text-slate-400">
                    Required: {formatUsd(gateRank.requiredLeftLegUsd)}
                  </div>
                </div>
                {Number(gateRank.missingLeftLegUsd || 0) <= 0 ? (
                  <span className="text-[#00E676] font-semibold">Met</span>
                ) : (
                  <span className="text-[#F5B800] tabular-nums">
                    -{formatUsd(gateRank.missingLeftLegUsd)}
                  </span>
                )}
              </div>

              <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/10 flex items-center justify-between gap-3">
                <div>
                  <div className="text-white font-semibold">Right Binary Leg Volume</div>
                  <div className="text-[10px] text-slate-400">
                    Required: {formatUsd(gateRank.requiredRightLegUsd)}
                  </div>
                </div>
                {Number(gateRank.missingRightLegUsd || 0) <= 0 ? (
                  <span className="text-[#00E676] font-semibold">Met</span>
                ) : (
                  <span className="text-[#F5B800] tabular-nums">
                    -{formatUsd(gateRank.missingRightLegUsd)}
                  </span>
                )}
              </div>

              {gateRank.requiredDirectActiveLegs > 0 && (
                <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/10 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-white font-semibold">Direct Active Legs</div>
                    <div className="text-[10px] text-slate-400">
                      Required: {gateRank.requiredDirectActiveLegs} active leg(s)
                    </div>
                  </div>
                  {gateRank.meetsDirectActiveLegs ? (
                    <span className="text-[#00E676] font-semibold">Met</span>
                  ) : (
                    <span className="text-[#F5B800] tabular-nums">
                      -{Math.max(0, gateRank.requiredDirectActiveLegs - (rankData?.teamVolumeSummary?.activeDirectLegsCount || 0))} leg(s)
                    </span>
                  )}
                </div>
              )}

              {gateRank.requiredSubRankLegs > 0 && (
                <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/10 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-white font-semibold">Leadership Sub-Rank Legs</div>
                    <div className="text-[10px] text-slate-400">
                      Required: {gateRank.requiredSubRankLegs} ({gateRank.requiredSubRankCode || 'Sub-Rank'})
                    </div>
                  </div>
                  {gateRank.meetsSubRankLegs ? (
                    <span className="text-[#00E676] font-semibold">Met</span>
                  ) : (
                    <span className="text-[#F5B800] tabular-nums">
                      -{gateRank.missingSubRankLegs} leg(s)
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/[0.08] flex items-start gap-2.5 text-[11px] text-slate-400">
              <ShieldCheck className="w-4 h-4 text-[#00E5FF] shrink-0 mt-0.5" />
              <span>
                Quantum Alpha™ Trading Pool deposits are shown strictly as non-qualifying telemetry and do not satisfy rank leg or permanent stake minimums.
              </span>
            </div>

            <button
              type="button"
              onClick={() => setGateRank(null)}
              className="w-full py-3 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] text-white text-xs font-semibold cursor-pointer min-h-[44px]"
            >
              Close
            </button>
          </aside>
        </div>
      )}
    </div>
  );
};
