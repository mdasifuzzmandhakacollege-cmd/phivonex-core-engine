import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  GitFork,
  Network,
  Search,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Maximize2,
  Minimize2,
  Loader2,
  AlertCircle,
  X,
  ArrowLeft,
  ChevronRight,
  Users,
  ShieldCheck,
  Target,
} from 'lucide-react';

export type AffiliateTreeMode = 'binary' | 'unilevel';
export type QualificationStatus = 'QUALIFIED' | 'TRADING_ONLY' | 'INACTIVE';

export interface AffiliateTreeNode {
  userId: string;
  userCode: string;
  displayName: string;
  maskedEmail: string;
  rankLevel: number;
  rankTitle: string;
  qualificationStatus: QualificationStatus;
  personalQualifyingUsd: string;
  personalTradingPoolUsd: string;
  subtreeTotalQualifyingUsd: string;
  subtreeTradingPoolUsd: string;
  directActiveCount: number;
  depth: number;
  binarySide: 'ROOT' | 'LEFT' | 'RIGHT' | null;
  hasMoreChildren: boolean;
  childrenCount: number;
  children: AffiliateTreeNode[];
}

export interface AffiliateSearchMatch {
  userId: string;
  userCode: string;
  displayName: string;
  maskedEmail: string;
  rankLevel: number;
  rankTitle: string;
  qualificationStatus: QualificationStatus;
  personalQualifyingUsd: string;
  personalTradingPoolUsd: string;
  subtreeTotalQualifyingUsd: string;
  depth: number;
  binarySide: 'ROOT' | 'LEFT' | 'RIGHT' | null;
}

export interface AffiliateTreeOverview {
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
  root: AffiliateTreeNode;
  searchMatches: AffiliateSearchMatch[];
  generatedAt: string;
}

interface PositionedNode {
  node: AffiliateTreeNode;
  x: number;
  y: number;
  parentX?: number;
  parentY?: number;
}

const NODE_W = 228;
const NODE_H = 122;
const H_GAP = 26;
const V_GAP = 64;

function formatUsd(raw?: string | number | null): string {
  const num = Number(raw || 0);
  if (!Number.isFinite(num)) return '$0.00';
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function getStatusColor(status: QualificationStatus): {
  dot: string;
  text: string;
  label: string;
  border: string;
} {
  switch (status) {
    case 'QUALIFIED':
      return {
        dot: '#00E676',
        text: 'text-[#00E676]',
        label: 'QUALIFIED',
        border: 'border-[#00E676]/40',
      };
    case 'TRADING_ONLY':
      return {
        dot: '#F5B800',
        text: 'text-[#F5B800]',
        label: 'TRADING_ONLY',
        border: 'border-[#F5B800]/35',
      };
    default:
      return {
        dot: '#64748B',
        text: 'text-slate-400',
        label: 'INACTIVE',
        border: 'border-white/10',
      };
  }
}

function computeTreeLayout(root: AffiliateTreeNode): {
  nodes: PositionedNode[];
  edges: Array<{ x1: number; y1: number; x2: number; y2: number; color: string }>;
  width: number;
  height: number;
} {
  const leafWidthMemo = new Map<string, number>();

  const measureSubtreeWidth = (node: AffiliateTreeNode): number => {
    if (node.children.length === 0) {
      leafWidthMemo.set(node.userId, NODE_W);
      return NODE_W;
    }
    const total =
      node.children.reduce((acc, child) => acc + measureSubtreeWidth(child), 0) +
      (node.children.length - 1) * H_GAP;
    const width = Math.max(NODE_W, total);
    leafWidthMemo.set(node.userId, width);
    return width;
  };

  const totalWidth = measureSubtreeWidth(root) + 80;
  const nodes: PositionedNode[] = [];
  const edges: Array<{ x1: number; y1: number; x2: number; y2: number; color: string }> = [];
  let maxDepthY = NODE_H;

  const place = (
    node: AffiliateTreeNode,
    centerX: number,
    topY: number,
    parentX?: number,
    parentY?: number
  ) => {
    nodes.push({ node, x: centerX - NODE_W / 2, y: topY, parentX, parentY });
    if (topY + NODE_H > maxDepthY) maxDepthY = topY + NODE_H;

    if (parentX !== undefined && parentY !== undefined) {
      const color =
        node.binarySide === 'LEFT'
          ? '#00E676'
          : node.binarySide === 'RIGHT'
          ? '#F5B800'
          : '#00E5FF';
      edges.push({ x1: parentX, y1: parentY, x2: centerX, y2: topY, color });
    }

    if (node.children.length === 0) return;

    const childWidths = node.children.map((c) => leafWidthMemo.get(c.userId) ?? NODE_W);
    const groupWidth =
      childWidths.reduce((a, b) => a + b, 0) + (node.children.length - 1) * H_GAP;
    let cursorX = centerX - groupWidth / 2;

    node.children.forEach((child, idx) => {
      const cw = childWidths[idx];
      const childCenterX = cursorX + cw / 2;
      place(child, childCenterX, topY + NODE_H + V_GAP, centerX, topY + NODE_H);
      cursorX += cw + H_GAP;
    });
  };

  place(root, totalWidth / 2, 24);

  return {
    nodes,
    edges,
    width: Math.max(totalWidth, 720),
    height: maxDepthY + 48,
  };
}

export const DynamicAffiliateTree: React.FC = () => {
  const [mode, setMode] = useState<AffiliateTreeMode>('binary');
  const [maxDepth, setMaxDepth] = useState<number>(4);
  const [rootUserId, setRootUserId] = useState<string | undefined>(undefined);
  const [breadcrumb, setBreadcrumb] = useState<Array<{ userId: string; label: string }>>([]);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [zoom, setZoom] = useState<number>(1);
  const [data, setData] = useState<AffiliateTreeOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedNode, setSelectedNode] = useState<AffiliateTreeNode | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput.trim()), 280);
    return () => clearTimeout(t);
  }, [searchInput]);

  const fetchTree = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const params = new URLSearchParams();
      params.set('mode', mode);
      params.set('maxDepth', String(maxDepth));
      if (rootUserId) params.set('rootUserId', rootUserId);
      if (debouncedSearch) params.set('search', debouncedSearch);

      const res = await fetch(`/api/network/dynamic-tree-overview?${params.toString()}`, {
        credentials: 'include',
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json?.message || 'Unable to load dynamic affiliate tree.');
      }
      setData(json.data as AffiliateTreeOverview);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to synchronize affiliate tree telemetry.');
    } finally {
      setLoading(false);
    }
  }, [mode, maxDepth, rootUserId, debouncedSearch]);

  useEffect(() => {
    fetchTree();
  }, [fetchTree]);

  const handleModeSwitch = (nextMode: AffiliateTreeMode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    setRootUserId(undefined);
    setBreadcrumb([]);
    setSelectedNode(null);
    setZoom(1);
  };

  const handleFocusSubtree = (targetId: string, label: string) => {
    if (!data || targetId === data.rootUserId) return;
    if (targetId === data.authenticatedUserId) {
      setRootUserId(undefined);
      setBreadcrumb([]);
    } else {
      setBreadcrumb((prev) => {
        const existingIdx = prev.findIndex((b) => b.userId === targetId);
        if (existingIdx >= 0) return prev.slice(0, existingIdx + 1);
        return [...prev, { userId: targetId, label }];
      });
      setRootUserId(targetId);
    }
    setSelectedNode(null);
    setZoom(1);
  };

  const handleReturnToOwnRoot = () => {
    setRootUserId(undefined);
    setBreadcrumb([]);
    setSelectedNode(null);
    setZoom(1);
  };

  const layout = useMemo(() => {
    if (!data?.root) return null;
    return computeTreeLayout(data.root);
  }, [data]);

  const isDrilledDown = Boolean(data && data.rootUserId !== data.authenticatedUserId);

  return (
    <div className="space-y-5 min-w-0">
      {/* Top 4-Card Telemetry Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-xl bg-[#04070A]/90 border border-[#00E5FF]/25 space-y-1">
          <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
            Total Downline Qualifying Volume
          </div>
          <div className="text-2xl font-mono font-bold text-[#00E5FF] tabular-nums">
            {formatUsd(data?.totalTeamQualifyingVolumeUsd)}
          </div>
          <div className="text-[11px] font-mono text-slate-400">
            Chrono Vaults™ + Genesis Core™
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#04070A]/90 border border-[#00E676]/25 space-y-1">
          <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
            Left Leg Volume
          </div>
          <div className="text-2xl font-mono font-bold text-[#00E676] tabular-nums">
            {formatUsd(data?.leftLegQualifyingVolumeUsd)}
          </div>
          <div className="text-[11px] font-mono text-slate-400">
            Qualifying Binary Leg · No Matching
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#04070A]/90 border border-[#F5B800]/25 space-y-1">
          <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
            Right Leg Volume
          </div>
          <div className="text-2xl font-mono font-bold text-[#F5B800] tabular-nums">
            {formatUsd(data?.rightLegQualifyingVolumeUsd)}
          </div>
          <div className="text-[11px] font-mono text-slate-400">
            Qualifying Binary Leg · No Matching
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#04070A]/90 border border-white/10 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
              Trading Pool Team Volume
            </span>
            <span className="text-[10px] font-mono font-semibold text-amber-300 uppercase">
              Non-Qualifying
            </span>
          </div>
          <div className="text-2xl font-mono font-bold text-slate-200 tabular-nums">
            {formatUsd(data?.totalTeamTradingPoolVolumeUsd)}
          </div>
          <div className="text-[11px] font-mono text-slate-400">
            Quantum Alpha™ Visibility Only
          </div>
        </div>
      </div>

      {/* Controls Bar */}
      <div className="p-4 rounded-2xl bg-[#0B0F14]/85 backdrop-blur-xl border border-white/10 space-y-4">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
          {/* Mode Switcher */}
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#04070A] border border-white/10 w-fit">
            <button
              type="button"
              onClick={() => handleModeSwitch('binary')}
              className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer flex items-center gap-2 min-h-[40px] ${
                mode === 'binary'
                  ? 'bg-[#00E5FF] text-[#04070A]'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <GitFork className="w-3.5 h-3.5" />
              <span>Binary Rank Tree</span>
            </button>
            <button
              type="button"
              onClick={() => handleModeSwitch('unilevel')}
              className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer flex items-center gap-2 min-h-[40px] ${
                mode === 'unilevel'
                  ? 'bg-[#00E5FF] text-[#04070A]'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Network className="w-3.5 h-3.5" />
              <span>16-Gen Unilevel Tree</span>
            </button>
          </div>

          {/* Search & Actions */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search PHX-ID, name, or email"
                className="w-full pl-9 pr-8 py-2 rounded-lg bg-[#04070A] border border-white/10 focus:border-[#00E5FF]/60 outline-none text-xs text-white font-mono min-h-[40px]"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => setSearchInput('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => setMaxDepth((d) => (d >= 8 ? 2 : 8))}
              className="px-3.5 py-2 rounded-lg bg-[#04070A] hover:bg-white/[0.06] border border-white/10 text-xs font-medium text-slate-200 flex items-center gap-1.5 cursor-pointer min-h-[40px]"
            >
              {maxDepth >= 8 ? (
                <>
                  <Minimize2 className="w-3.5 h-3.5 text-[#00E5FF]" />
                  <span>Collapse</span>
                </>
              ) : (
                <>
                  <Maximize2 className="w-3.5 h-3.5 text-[#00E5FF]" />
                  <span>Expand</span>
                </>
              )}
            </button>

            <div className="inline-flex items-center rounded-lg bg-[#04070A] border border-white/10 overflow-hidden">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                className="px-2.5 py-2 hover:bg-white/[0.06] text-slate-200 cursor-pointer min-h-[40px]"
                title="Zoom Out"
                aria-label="Zoom Out"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <span className="px-2 text-[11px] font-mono text-slate-300 tabular-nums border-x border-white/10">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.15).toFixed(2))))}
                className="px-2.5 py-2 hover:bg-white/[0.06] text-slate-200 cursor-pointer min-h-[40px]"
                title="Zoom In"
                aria-label="Zoom In"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                className="px-2.5 py-2 hover:bg-white/[0.06] text-slate-300 border-l border-white/10 cursor-pointer min-h-[40px]"
                title="Reset Zoom"
                aria-label="Reset Zoom"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Status Bar & Breadcrumb */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-white/[0.06] text-xs font-mono">
          <div className="flex flex-wrap items-center gap-2 text-slate-400">
            {isDrilledDown ? (
              <>
                <button
                  type="button"
                  onClick={handleReturnToOwnRoot}
                  className="text-[#00E5FF] hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>My Root</span>
                </button>
                {breadcrumb.map((b, idx) => (
                  <React.Fragment key={b.userId}>
                    <ChevronRight className="w-3.5 h-3.5 text-slate-600" />
                    <button
                      type="button"
                      onClick={() => {
                        setBreadcrumb((prev) => prev.slice(0, idx + 1));
                        setRootUserId(b.userId);
                      }}
                      className={`cursor-pointer hover:underline ${
                        idx === breadcrumb.length - 1 ? 'text-white font-semibold' : 'text-slate-400'
                      }`}
                    >
                      {b.label}
                    </button>
                  </React.Fragment>
                ))}
              </>
            ) : (
              <span>
                Root View · <strong className="text-white">{data?.root.userCode || 'Loading'}</strong>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-400 tabular-nums">
            <span>
              Team: <strong className="text-white">{data?.totalTeamMembersCount ?? 0}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Qualified:{' '}
              <strong className="text-[#00E676]">{data?.activeQualifyingMembersCount ?? 0}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>Depth Cap: {maxDepth}</span>
            <span aria-hidden="true">·</span>
            <span>Binary Matching: $0.00</span>
          </div>
        </div>

        {/* Live Search Matches */}
        {debouncedSearch && data && (
          <div className="pt-3 border-t border-white/[0.06] space-y-2">
            <div className="text-[11px] font-mono text-slate-400">
              Search Matches ({data.searchMatches.length} / 25 max)
            </div>
            {data.searchMatches.length === 0 ? (
              <div className="text-xs font-mono text-slate-500">
                No downline operators matched &ldquo;{debouncedSearch}&rdquo;.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 max-h-44 overflow-y-auto">
                {data.searchMatches.map((m) => {
                  const st = getStatusColor(m.qualificationStatus);
                  return (
                    <button
                      key={m.userId}
                      type="button"
                      onClick={() => handleFocusSubtree(m.userId, m.userCode || m.displayName)}
                      className="text-left p-2.5 rounded-lg bg-[#04070A] hover:bg-white/[0.04] border border-white/10 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-white truncate">
                          {m.displayName}
                        </span>
                        <span className="text-[10px] font-mono text-[#00E5FF] shrink-0">
                          D{m.depth}
                          {m.binarySide && m.binarySide !== 'ROOT' ? ` · ${m.binarySide}` : ''}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 mt-1 text-[10px] font-mono text-slate-400">
                        <span className="truncate">
                          {m.userCode} · {m.maskedEmail}
                        </span>
                        <span className={st.text}>{formatUsd(m.personalQualifyingUsd)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Tree Canvas */}
      <div className="rounded-2xl bg-[#04070A] border border-white/10 overflow-hidden relative min-h-[380px]">
        {loading ? (
          <div className="py-24 flex flex-col items-center justify-center gap-3 text-slate-400">
            <Loader2 className="w-7 h-7 animate-spin text-[#00E5FF]" />
            <span className="text-xs font-mono">Loading {mode} network topology...</span>
          </div>
        ) : errorMsg ? (
          <div className="py-16 px-6 flex flex-col items-center justify-center gap-3 text-center">
            <AlertCircle className="w-7 h-7 text-rose-400" />
            <div className="text-sm font-semibold text-white">Network Topology Unavailable</div>
            <p className="text-xs text-slate-400 max-w-md">{errorMsg}</p>
            <button
              type="button"
              onClick={fetchTree}
              className="mt-2 px-4 py-2 rounded-lg bg-[#00E5FF] text-[#04070A] text-xs font-bold cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : layout ? (
          <div className="overflow-auto p-4" style={{ maxHeight: '640px' }}>
            <div
              className="relative mx-auto transition-transform origin-top"
              style={{
                width: `${layout.width}px`,
                height: `${layout.height}px`,
                transform: `scale(${zoom})`,
                transformOrigin: 'top center',
              }}
            >
              {/* Curved SVG Connectors */}
              <svg
                width={layout.width}
                height={layout.height}
                className="absolute inset-0 pointer-events-none"
              >
                {layout.edges.map((edge, idx) => {
                  const midY = edge.y1 + (edge.y2 - edge.y1) * 0.55;
                  const d = `M ${edge.x1} ${edge.y1} C ${edge.x1} ${midY}, ${edge.x2} ${midY}, ${edge.x2} ${edge.y2}`;
                  return (
                    <path
                      key={idx}
                      d={d}
                      fill="none"
                      stroke={edge.color}
                      strokeOpacity={0.48}
                      strokeWidth={2}
                    />
                  );
                })}
              </svg>

              {/* Nodes */}
              {layout.nodes.map(({ node, x, y }) => {
                const st = getStatusColor(node.qualificationStatus);
                const isSelected = selectedNode?.userId === node.userId;
                return (
                  <button
                    key={node.userId}
                    type="button"
                    onClick={() => setSelectedNode(node)}
                    style={{
                      position: 'absolute',
                      left: `${x}px`,
                      top: `${y}px`,
                      width: `${NODE_W}px`,
                      height: `${NODE_H}px`,
                    }}
                    className={`text-left p-3 rounded-xl bg-[#0B0F14]/95 backdrop-blur-md border transition-colors cursor-pointer flex flex-col justify-between ${
                      isSelected ? 'border-[#00E5FF] ring-1 ring-[#00E5FF]/50' : st.border
                    } hover:border-[#00E5FF]/80`}
                  >
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: st.dot }}
                            aria-hidden="true"
                          />
                          <span className="text-xs font-semibold text-white truncate">
                            {node.displayName}
                          </span>
                        </div>
                        <div className="text-[10px] font-mono text-slate-400 truncate mt-0.5">
                          {node.userCode || 'OPERATOR'}
                          {node.binarySide && node.binarySide !== 'ROOT'
                            ? ` · ${node.binarySide}`
                            : node.depth === 0
                            ? ' · ROOT'
                            : ''}
                        </div>
                      </div>
                      <span className="text-[10px] font-mono text-[#F5B800] shrink-0">
                        R{node.rankLevel}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 pt-2 border-t border-white/[0.08] font-mono">
                      <div>
                        <div className="text-[9px] uppercase text-slate-500">Personal Stake</div>
                        <div className="text-[11px] font-bold text-white tabular-nums">
                          {formatUsd(node.personalQualifyingUsd)}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-[9px] uppercase text-slate-500">Subtree Total</div>
                        <div className="text-[11px] font-bold text-[#00E5FF] tabular-nums">
                          {formatUsd(node.subtreeTotalQualifyingUsd)}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[9px] font-mono text-slate-500">
                      <span>{node.rankTitle}</span>
                      <span>
                        {node.hasMoreChildren
                          ? `+${node.childrenCount} more`
                          : `${node.childrenCount} child`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      {/* Member Inspector Drawer */}
      {selectedNode && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/65 backdrop-blur-xs"
          onClick={() => setSelectedNode(null)}
        >
          <aside
            className="w-full max-w-md h-full bg-[#04070A] border-l border-white/15 p-6 overflow-y-auto space-y-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-white/10 pb-4">
              <div>
                <div className="text-[10px] font-mono uppercase tracking-wider text-[#00E5FF]">
                  Member Inspector
                </div>
                <h3 className="text-lg font-bold text-white mt-1">{selectedNode.displayName}</h3>
                <div className="text-xs font-mono text-slate-400 mt-0.5">
                  {selectedNode.userCode} · {selectedNode.maskedEmail}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedNode(null)}
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
                aria-label="Close inspector"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {(() => {
              const st = getStatusColor(selectedNode.qualificationStatus);
              return (
                <div className="space-y-4">
                  <div className="flex items-center justify-between text-xs font-mono py-2 border-b border-white/[0.06]">
                    <span className="text-slate-400">Qualification Status</span>
                    <span className={`font-semibold ${st.text} flex items-center gap-1.5`}>
                      <span
                        className="w-2 h-2 rounded-full"
                        style={{ backgroundColor: st.dot }}
                      />
                      {st.label}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-xs font-mono py-2 border-b border-white/[0.06]">
                    <span className="text-slate-400">Leadership Rank</span>
                    <span className="text-[#F5B800] font-semibold">
                      Rank {selectedNode.rankLevel} · {selectedNode.rankTitle}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-[#00E5FF]/25">
                      <div className="text-[10px] font-mono uppercase text-slate-400">
                        Personal Qualifying
                      </div>
                      <div className="text-base font-mono font-bold text-[#00E5FF] mt-1 tabular-nums">
                        {formatUsd(selectedNode.personalQualifyingUsd)}
                      </div>
                      <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                        Vaults + Nodes
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-[#00E676]/25">
                      <div className="text-[10px] font-mono uppercase text-slate-400">
                        Subtree Total
                      </div>
                      <div className="text-base font-mono font-bold text-[#00E676] mt-1 tabular-nums">
                        {formatUsd(selectedNode.subtreeTotalQualifyingUsd)}
                      </div>
                      <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                        Includes Downline
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/10">
                      <div className="text-[10px] font-mono uppercase text-slate-400">
                        Trading Pool (Personal)
                      </div>
                      <div className="text-base font-mono font-bold text-slate-200 mt-1 tabular-nums">
                        {formatUsd(selectedNode.personalTradingPoolUsd)}
                      </div>
                      <div className="text-[10px] font-mono text-amber-300 mt-0.5">
                        Non-Qualifying
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-[#0B0F14] border border-white/10">
                      <div className="text-[10px] font-mono uppercase text-slate-400">
                        Trading Pool (Subtree)
                      </div>
                      <div className="text-base font-mono font-bold text-slate-200 mt-1 tabular-nums">
                        {formatUsd(selectedNode.subtreeTradingPoolUsd)}
                      </div>
                      <div className="text-[10px] font-mono text-amber-300 mt-0.5">
                        Visibility Only
                      </div>
                    </div>
                  </div>

                  <div className="p-4 rounded-xl bg-[#0B0F14] border border-white/10 space-y-2 text-xs font-mono">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400 flex items-center gap-1.5">
                        <Users className="w-3.5 h-3.5" /> Direct Active Sponsors
                      </span>
                      <span className="text-white font-semibold tabular-nums">
                        {selectedNode.directActiveCount}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400 flex items-center gap-1.5">
                        <Target className="w-3.5 h-3.5" /> Depth / Placement
                      </span>
                      <span className="text-white tabular-nums">
                        Level {selectedNode.depth}
                        {selectedNode.binarySide ? ` · ${selectedNode.binarySide}` : ''}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400 flex items-center gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5" /> Direct Tree Children
                      </span>
                      <span className="text-white tabular-nums">{selectedNode.childrenCount}</span>
                    </div>
                  </div>

                  {selectedNode.userId !== data?.rootUserId && (
                    <button
                      type="button"
                      onClick={() =>
                        handleFocusSubtree(
                          selectedNode.userId,
                          selectedNode.userCode || selectedNode.displayName
                        )
                      }
                      className="w-full py-3 px-4 rounded-xl bg-[#00E5FF] hover:bg-[#00cce6] text-[#04070A] font-bold text-xs transition-colors cursor-pointer min-h-[44px]"
                    >
                      Focus Subtree
                    </button>
                  )}
                </div>
              );
            })()}
          </aside>
        </div>
      )}
    </div>
  );
};
