import React, { useState, useEffect, useCallback } from 'react';
import {
  Gift,
  Plus,
  Edit2,
  Trash2,
  CheckCircle2,
  XCircle,
  Clock,
  Sparkles,
  Zap,
  Tag,
  ShieldCheck,
  Calendar,
  Layers,
  Coins,
  Users,
  AlertTriangle,
  RefreshCw,
  Eye,
  Check,
  X,
  ChevronRight
} from 'lucide-react';

export interface PromotionalOffer {
  id: string;
  title: string;
  description: string;
  bannerImage: string;
  offerType: 'CHRONO_STAKE_FREE_NODE' | 'BOGO_FREE_NODE' | 'FREE_BONUS_NODE' | 'DISCOUNT' | 'CUSTOM';
  minStakeAmountUsd?: number;
  eligibleVaultPlans?: string[];
  maxRedemptionsPerUser?: number;
  bonusNodesCount: number;
  bonusMiningRewards: boolean;
  bonusMatchingEnabled: boolean;
  bonusReferralCommission: boolean;
  promotionalPriceUsd?: number;
  discountPercent?: number;
  badgeTag?: string;
  totalAllocatedSlots?: number;
  claimedSlots?: number;
  totalFreeNodesIssued?: number;
  uniqueUsersClaimed?: number;
  startDate: string;
  endDate: string;
  status: 'ACTIVE' | 'INACTIVE';
  isActive?: boolean;
  targetAudience: 'ALL' | 'NEW' | 'VIP';
  priorityOrder: number;
  createdAt: string;
}

interface GenesisNodeSupplyMetrics {
  totalCap: number;
  allocatedCount: number;
  activeCount: number;
  availableCount: number;
  remainingSupply: number;
}

interface OffersManagementProps {
  adminEmail?: string;
  isReadOnlyAdmin?: boolean;
  onLogAction?: (action: string, targetType: string, targetId: string, details: string) => void;
}

const ALL_CHRONO_PLANS = [
  { code: 'CHRONO_200D', label: '200D Bronze' },
  { code: 'CHRONO_1Y', label: '1Y Silver' },
  { code: 'CHRONO_2Y', label: '2Y Cyan' },
  { code: 'CHRONO_5Y', label: '5Y Gold' },
  { code: 'CHRONO_10Y', label: '10Y Sovereign' },
];

const PRESET_BANNERS = [
  {
    name: 'Cyber Future Node',
    url: 'https://images.unsplash.com/photo-1639762681485-074b7f938ba0?q=80&w=800&auto=format&fit=crop'
  },
  {
    name: 'Blockchain Matrix',
    url: 'https://images.unsplash.com/photo-1620321023374-d1a68fbc720d?q=80&w=800&auto=format&fit=crop'
  },
  {
    name: 'Golden Rewards',
    url: 'https://images.unsplash.com/photo-1621416894569-0f39ed31d247?q=80&w=800&auto=format&fit=crop'
  },
  {
    name: 'Neon Tech Nodes',
    url: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?q=80&w=800&auto=format&fit=crop'
  }
];

export const OffersManagement: React.FC<OffersManagementProps> = ({ isReadOnlyAdmin = false, onLogAction }) => {
  const [offers, setOffers] = useState<PromotionalOffer[]>([]);
  const [genesisSupply, setGenesisSupply] = useState<GenesisNodeSupplyMetrics | null>(null);
  const [totalCampaignNodesIssued, setTotalCampaignNodesIssued] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [editingOffer, setEditingOffer] = useState<PromotionalOffer | null>(null);
  const [saving, setSaving] = useState<boolean>(false);

  // Delete confirmation
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<boolean>(false);

  // Form State
  const [formData, setFormData] = useState<{
    title: string;
    description: string;
    bannerImage: string;
    offerType: 'CHRONO_STAKE_FREE_NODE' | 'BOGO_FREE_NODE' | 'FREE_BONUS_NODE' | 'DISCOUNT' | 'CUSTOM';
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
    targetAudience: 'ALL' | 'NEW' | 'VIP';
    priorityOrder: number;
  }>({
    title: '',
    description: '',
    bannerImage: '',
    offerType: 'CHRONO_STAKE_FREE_NODE',
    minStakeAmountUsd: 1000,
    eligibleVaultPlans: ALL_CHRONO_PLANS.map((p) => p.code),
    maxRedemptionsPerUser: 5,
    bonusNodesCount: 1,
    bonusMiningRewards: true,
    bonusMatchingEnabled: false,
    bonusReferralCommission: false,
    promotionalPriceUsd: 1000.00,
    discountPercent: 0.00,
    badgeTag: 'CHRONO_FREE_NODE',
    totalAllocatedSlots: 1000,
    startDate: new Date().toISOString().slice(0, 16),
    endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString().slice(0, 16),
    status: 'ACTIVE',
    targetAudience: 'ALL',
    priorityOrder: 1,
  });

  const fetchOffers = useCallback(async () => {
    try {
      setRefreshing(true);
      const res = await fetch('/api/admin/promotions', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setOffers(data.promotions || data.offers || []);
        if (data.genesisNodeSupply) {
          setGenesisSupply(data.genesisNodeSupply);
        }
        setTotalCampaignNodesIssued(Number(data.totalCampaignNodesIssued || 0));
      }
    } catch (err) {
      console.error('[OffersManagement] Error fetching promotional offers:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchOffers();
  }, [fetchOffers]);

  const openCreateModal = () => {
    if (isReadOnlyAdmin) return;
    setEditingOffer(null);
    setFormData({
      title: 'Stake $1,000+ in Chrono Vaults™, Get 1 Free Genesis Node ($1,000 Value)',
      description: 'EXCLUSIVE PROMO: Stake $1,000+ USDT in any PHIVONEX Chrono Vault™ plan and automatically unlock 1 Free Genesis Core™ Node ($1,000 Value, 15 PHIVO/day emission up to 10,000 PHIVO maturity cap).',
      bannerImage: '',
      offerType: 'CHRONO_STAKE_FREE_NODE',
      minStakeAmountUsd: 1000,
      eligibleVaultPlans: ALL_CHRONO_PLANS.map((p) => p.code),
      maxRedemptionsPerUser: 5,
      bonusNodesCount: 1,
      bonusMiningRewards: true,
      bonusMatchingEnabled: false,
      bonusReferralCommission: false,
      promotionalPriceUsd: 1000.00,
      discountPercent: 0.00,
      badgeTag: 'CHRONO_FREE_NODE',
      totalAllocatedSlots: 1000,
      startDate: new Date().toISOString().slice(0, 16),
      endDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString().slice(0, 16),
      status: 'ACTIVE',
      targetAudience: 'ALL',
      priorityOrder: 1,
    });
    setFeedback(null);
    setIsModalOpen(true);
  };

  const openEditModal = (offer: PromotionalOffer) => {
    if (isReadOnlyAdmin) return;
    setEditingOffer(offer);
    setFormData({
      title: offer.title,
      description: offer.description,
      bannerImage: offer.bannerImage || '',
      offerType: offer.offerType,
      minStakeAmountUsd: Number(offer.minStakeAmountUsd ?? 1000),
      eligibleVaultPlans:
        offer.eligibleVaultPlans && offer.eligibleVaultPlans.length > 0
          ? offer.eligibleVaultPlans
          : ALL_CHRONO_PLANS.map((p) => p.code),
      maxRedemptionsPerUser: Number(offer.maxRedemptionsPerUser ?? 5),
      bonusNodesCount: offer.bonusNodesCount,
      bonusMiningRewards: offer.bonusMiningRewards,
      bonusMatchingEnabled: offer.bonusMatchingEnabled,
      bonusReferralCommission: offer.bonusReferralCommission,
      promotionalPriceUsd: offer.promotionalPriceUsd ?? 1000.00,
      discountPercent: offer.discountPercent ?? 0.00,
      badgeTag: offer.badgeTag || 'CHRONO_FREE_NODE',
      totalAllocatedSlots: offer.totalAllocatedSlots ?? 1000,
      startDate: new Date(offer.startDate).toISOString().slice(0, 16),
      endDate: new Date(offer.endDate).toISOString().slice(0, 16),
      status: offer.isActive === false ? 'INACTIVE' : offer.status,
      targetAudience: offer.targetAudience,
      priorityOrder: offer.priorityOrder,
    });
    setFeedback(null);
    setIsModalOpen(true);
  };

  const toggleEligiblePlan = (planCode: string) => {
    setFormData((prev) => {
      const exists = prev.eligibleVaultPlans.includes(planCode);
      if (exists && prev.eligibleVaultPlans.length === 1) {
        return prev; // Keep at least 1 plan selected
      }
      return {
        ...prev,
        eligibleVaultPlans: exists
          ? prev.eligibleVaultPlans.filter((p) => p !== planCode)
          : [...prev.eligibleVaultPlans, planCode],
      };
    });
  };

  const handleSaveOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnlyAdmin) return;
    try {
      setSaving(true);
      setFeedback(null);

      if (!formData.title.trim() || !formData.description.trim()) {
        setFeedback({ type: 'error', message: 'Offer title and description are required.' });
        setSaving(false);
        return;
      }

      const payload = {
        title: formData.title.trim(),
        description: formData.description.trim(),
        bannerImage: formData.bannerImage.trim(),
        offerType: formData.offerType,
        minStakeAmountUsd: Number(formData.minStakeAmountUsd) || 1000,
        eligibleVaultPlans: formData.eligibleVaultPlans,
        maxRedemptionsPerUser: Math.max(0, Number(formData.maxRedemptionsPerUser) || 0),
        bonusNodesCount: Math.max(1, Number(formData.bonusNodesCount) || 1),
        bonusMiningRewards: formData.bonusMiningRewards,
        bonusMatchingEnabled: formData.bonusMatchingEnabled,
        bonusReferralCommission: formData.bonusReferralCommission,
        promotionalPriceUsd: Number(formData.promotionalPriceUsd) || 1000,
        discountPercent: Number(formData.discountPercent) || 0,
        badgeTag: formData.badgeTag.trim() || 'PROMO',
        totalAllocatedSlots: Math.max(1, Number(formData.totalAllocatedSlots) || 1000),
        startDate: new Date(formData.startDate).toISOString(),
        endDate: new Date(formData.endDate).toISOString(),
        status: formData.status,
        isActive: formData.status === 'ACTIVE',
        targetAudience: formData.targetAudience,
        priorityOrder: Number(formData.priorityOrder) || 1,
      };

      const url = editingOffer
        ? `/api/admin/promotions/${editingOffer.id}`
        : '/api/admin/promotions';
      const method = editingOffer ? 'PATCH' : 'POST';

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });

      const resData = await res.json();

      if (!res.ok) {
        throw new Error(resData.message || resData.error || 'Failed to save offer');
      }

      setFeedback({
        type: 'success',
        message: editingOffer
          ? `Offer "${formData.title}" updated successfully.`
          : `New promotional offer "${formData.title}" created successfully.`
      });

      if (onLogAction) {
        onLogAction(
          editingOffer ? 'UPDATE_OFFER' : 'CREATE_OFFER',
          'promotional_offers',
          editingOffer ? editingOffer.id : resData.promotion?.id || 'new',
          `Admin saved offer: ${formData.title} (Type: ${formData.offerType}, Min Stake: $${formData.minStakeAmountUsd}, Bonus Nodes: ${formData.bonusNodesCount})`
        );
      }

      setIsModalOpen(false);
      await fetchOffers();
    } catch (err: any) {
      console.error('[OffersManagement] Error saving offer:', err);
      setFeedback({ type: 'error', message: err.message || 'Error saving promotional offer' });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async (offer: PromotionalOffer) => {
    if (isReadOnlyAdmin) return;
    try {
      setTogglingId(offer.id);
      const currentlyActive = offer.isActive !== undefined ? offer.isActive : offer.status === 'ACTIVE';
      const nextIsActive = !currentlyActive;
      const nextStatus = nextIsActive ? 'ACTIVE' : 'INACTIVE';

      const res = await fetch(`/api/admin/promotions/${offer.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          isActive: nextIsActive,
          status: nextStatus,
        }),
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(resData.message || 'Failed to toggle offer status');
      }

      setFeedback({
        type: 'success',
        message: `Campaign "${offer.title}" is now ${nextIsActive ? 'ACTIVE (ON)' : 'INACTIVE (OFF)'}.`
      });

      if (onLogAction) {
        onLogAction(
          'TOGGLE_OFFER_STATUS',
          'promotional_offers',
          offer.id,
          `Toggled offer status to ${nextStatus}`
        );
      }

      await fetchOffers();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Could not toggle status' });
    } finally {
      setTogglingId(null);
    }
  };

  const handleDeleteOffer = async (id: string) => {
    if (isReadOnlyAdmin) return;
    try {
      setDeleting(true);
      const res = await fetch(`/api/promotions/admin/offers/${id}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (!res.ok) {
        throw new Error('Failed to delete promotional offer');
      }

      setFeedback({ type: 'success', message: 'Promotional offer removed successfully.' });

      if (onLogAction) {
        onLogAction('DELETE_OFFER', 'promotional_offers', id, 'Deleted promotional offer');
      }

      setDeleteConfirmId(null);
      await fetchOffers();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Could not delete offer' });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="p-6 rounded-2xl bg-slate-900/90 border border-white/10 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs text-slate-400 mb-1.5">
            <span className="text-[#F5B800] font-semibold">Promotion Engine</span>
            <span aria-hidden="true">·</span>
            <span>Chrono Vaults™ Free Genesis Node &amp; BOGO Rules</span>
          </div>
          <h2 className="text-xl font-bold text-white">
            Promotional Campaigns &amp; Bonus Node Allocation
          </h2>
          <p className="text-xs text-slate-400 mt-1 max-w-2xl">
            Manage automated Genesis Core™ Node bonuses for Chrono Vaults™ staking ($1,000+ USDT) and BOGO node offers. Bonus nodes accrue 15 PHIVO/day up to 10,000 PHIVO with zero spot referral commission or binary volume.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={fetchOffers}
            disabled={refreshing}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            disabled={isReadOnlyAdmin}
            title={isReadOnlyAdmin ? 'View-Only Admin: Read-only audit access' : undefined}
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-[#F5B800] to-[#00E5FF] text-[#050807] text-xs font-bold flex items-center gap-2 transition-all hover:brightness-110 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>Create Campaign</span>
          </button>
        </div>
      </div>

      {/* Global Genesis Supply & Campaign Issuance Telemetry Strip */}
      {genesisSupply && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="p-4 rounded-xl bg-slate-900/75 border border-white/10">
            <div className="text-xs text-slate-400">Global Genesis Node Supply</div>
            <div className="text-xl font-bold text-white font-mono tabular-nums mt-1">
              {genesisSupply.allocatedCount.toLocaleString()}{' '}
              <span className="text-xs font-normal text-slate-400">
                / {genesisSupply.totalCap.toLocaleString()}
              </span>
            </div>
            <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
              {genesisSupply.activeCount.toLocaleString()} active · hard cap enforced
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/75 border border-[#00E5FF]/25">
            <div className="text-xs text-slate-400">Remaining Global Supply</div>
            <div className="text-xl font-bold text-[#00E5FF] font-mono tabular-nums mt-1">
              {genesisSupply.remainingSupply.toLocaleString()}{' '}
              <span className="text-xs font-normal text-slate-400">Nodes Left</span>
            </div>
            <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
              {((genesisSupply.remainingSupply / genesisSupply.totalCap) * 100).toFixed(2)}% of 10,000 cap remaining
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/75 border border-[#F5B800]/30">
            <div className="text-xs text-slate-400">Campaign Free Nodes Issued</div>
            <div className="text-xl font-bold text-[#F5B800] font-mono tabular-nums mt-1">
              {totalCampaignNodesIssued.toLocaleString()}{' '}
              <span className="text-xs font-normal text-slate-400">Nodes</span>
            </div>
            <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
              ${(totalCampaignNodesIssued * 1000).toLocaleString()} USD face value allocated
            </div>
          </div>
        </div>
      )}

      {/* Feedback message */}
      {feedback && (
        <div
          className={`p-4 rounded-xl text-xs font-medium flex items-center justify-between gap-3 border ${
            feedback.type === 'success'
              ? 'bg-emerald-950/40 border-emerald-800/40 text-emerald-300'
              : 'bg-rose-950/40 border-rose-800/40 text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button onClick={() => setFeedback(null)} className="text-slate-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Offers Cards Grid */}
      {loading ? (
        <div className="p-12 text-center text-slate-400">
          <RefreshCw className="w-8 h-8 animate-spin mx-auto mb-3 text-purple-400" />
          <p className="text-sm">Loading promotional offers...</p>
        </div>
      ) : offers.length === 0 ? (
        <div className="p-12 text-center rounded-2xl bg-slate-900/60 border border-slate-800/80">
          <Gift className="w-12 h-12 text-slate-600 mx-auto mb-3" />
          <h3 className="text-base font-semibold text-white">No Promotional Offers Configured</h3>
          <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
            Get started by creating your first promotional campaign such as Buy 1 Get 1 Free Node.
          </p>
          <button
            onClick={openCreateModal}
            disabled={isReadOnlyAdmin}
            title={isReadOnlyAdmin ? 'View-Only Admin: Read-only audit access' : undefined}
            className="mt-4 px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold inline-flex items-center gap-2 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <Plus className="w-4 h-4" /> Create BOGO Offer
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {offers.map((offer) => {
            const isActive = offer.isActive !== undefined ? offer.isActive : offer.status === 'ACTIVE';
            const isChronoPromo = offer.offerType === 'CHRONO_STAKE_FREE_NODE';

            return (
              <div
                key={offer.id}
                className={`rounded-2xl border transition-all overflow-hidden flex flex-col justify-between ${
                  isChronoPromo && isActive
                    ? 'bg-slate-900/90 border-[#F5B800]/45'
                    : isActive
                    ? 'bg-slate-900/80 border-white/15'
                    : 'bg-slate-900/45 border-slate-800/70 opacity-80'
                }`}
              >
                <div>
                  {/* Top Header Strip */}
                  {isChronoPromo || !offer.bannerImage ? (
                    <div className="p-5 bg-gradient-to-r from-[#F5B800]/12 via-slate-900 to-[#00E5FF]/12 border-b border-white/10">
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono mb-2">
                        <span className={isActive ? 'text-emerald-400 font-bold' : 'text-slate-400 font-semibold'}>
                          {isActive ? 'ACTIVE · ON' : 'INACTIVE · OFF'}
                        </span>
                        <span className="text-[#00E5FF]">
                          {isChronoPromo ? 'CHRONO VAULTS PROMO' : offer.offerType}
                        </span>
                      </div>
                      <h3 className="text-sm font-bold text-white leading-snug">{offer.title}</h3>
                    </div>
                  ) : (
                    <div className="relative h-32 overflow-hidden bg-slate-950 border-b border-white/10">
                      <img
                        src={offer.bannerImage}
                        alt={offer.title}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover opacity-75"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-slate-900 via-slate-900/35 to-transparent" />
                      <div className="absolute bottom-3 left-4 right-4 flex items-center justify-between text-[11px] font-mono">
                        <span className={isActive ? 'text-emerald-400 font-bold' : 'text-slate-400 font-semibold'}>
                          {isActive ? 'ACTIVE · ON' : 'INACTIVE · OFF'}
                        </span>
                        <span className="text-slate-200">+{offer.bonusNodesCount} Free Node</span>
                      </div>
                    </div>
                  )}

                  {/* Body Content */}
                  <div className="p-5 space-y-3.5">
                    {!isChronoPromo && offer.bannerImage && (
                      <h3 className="text-sm font-bold text-white line-clamp-1">{offer.title}</h3>
                    )}
                    <p className="text-xs text-slate-400 line-clamp-2 leading-relaxed">{offer.description}</p>

                    {/* Campaign Metrics & Rules */}
                    <div className="pt-2 border-t border-white/[0.06] space-y-2 text-[11px] font-mono tabular-nums">
                      {isChronoPromo && (
                        <>
                          <div className="flex items-center justify-between">
                            <span className="text-slate-400">Min Chrono Stake</span>
                            <span className="font-bold text-[#F5B800]">
                              ${Number(offer.minStakeAmountUsd ?? 1000).toLocaleString()} USDT
                            </span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span className="text-slate-400">Free Bonus Nodes</span>
                            <span className="font-bold text-[#00E5FF]">
                              +{offer.bonusNodesCount} Genesis Node
                            </span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span className="text-slate-400">Max / User</span>
                            <span className="text-white">
                              {Number(offer.maxRedemptionsPerUser ?? 5) === 0
                                ? 'Unlimited'
                                : `${offer.maxRedemptionsPerUser} redemptions`}
                            </span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span className="text-slate-400">Free Nodes Issued</span>
                            <span className="font-bold text-emerald-400">
                              {Number(offer.totalFreeNodesIssued ?? 0).toLocaleString()} issued
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-400 shrink-0">Eligible Plans</span>
                            <span className="text-slate-200 truncate text-right">
                              {(offer.eligibleVaultPlans || [])
                                .map((p) => p.replace('CHRONO_', ''))
                                .join(' · ')}
                            </span>
                          </div>
                        </>
                      )}

                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">Mining Emission</span>
                        <span className={offer.bonusMiningRewards ? 'text-emerald-400 font-semibold' : 'text-slate-500'}>
                          {offer.bonusMiningRewards ? '15 PHIVO/day (10k Cap)' : 'Disabled'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">Referral / Binary</span>
                        <span className="text-slate-300">
                          {offer.bonusReferralCommission || offer.bonusMatchingEnabled ? 'Custom' : 'Zero ($0 Spot / 0 Vol)'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-slate-400">Valid Window</span>
                        <span className="text-slate-300">
                          {new Date(offer.startDate).toLocaleDateString()} – {new Date(offer.endDate).toLocaleDateString()}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Card Actions Footer */}
                <div className="p-4 bg-slate-950/50 border-t border-white/[0.06] flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => handleToggleStatus(offer)}
                    disabled={isReadOnlyAdmin || togglingId === offer.id}
                    title={isReadOnlyAdmin ? 'View-Only Admin: Read-only audit access' : undefined}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap ${
                      isActive
                        ? 'bg-amber-950/40 border-amber-700/50 text-amber-300 hover:bg-amber-900/50'
                        : 'bg-emerald-950/40 border-emerald-700/50 text-emerald-300 hover:bg-emerald-900/50'
                    }`}
                  >
                    {togglingId === offer.id ? 'Updating...' : isActive ? 'Turn OFF' : 'Turn ON'}
                  </button>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => openEditModal(offer)}
                      disabled={isReadOnlyAdmin}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-medium flex items-center gap-1 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                      title={isReadOnlyAdmin ? 'View-Only Admin: Read-only audit access' : 'Edit Campaign'}
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                      <span>Edit</span>
                    </button>
                    {!isChronoPromo && (
                      deleteConfirmId === offer.id ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleDeleteOffer(offer.id)}
                            disabled={isReadOnlyAdmin || deleting}
                            className="px-2 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-bold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteConfirmId(null)}
                            className="px-2 py-1 rounded bg-slate-800 text-slate-400 text-[10px] cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => !isReadOnlyAdmin && setDeleteConfirmId(offer.id)}
                          disabled={isReadOnlyAdmin}
                          className="p-1.5 rounded-lg bg-rose-950/40 hover:bg-rose-900/60 text-rose-400 border border-rose-800/40 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                          title={isReadOnlyAdmin ? 'View-Only Admin: Read-only audit access' : 'Delete Offer'}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* CREATE / EDIT MODAL */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm overflow-y-auto">
          <div className="relative w-full max-w-xl bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 my-8 space-y-5">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <Gift className="w-5 h-5 text-purple-400" />
                <h3 className="text-base font-bold text-white">
                  {editingOffer ? 'Edit Promotional Offer' : 'Create New Promotional Offer'}
                </h3>
              </div>
              <button
                onClick={() => setIsModalOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveOffer} className="space-y-4">
              {/* Title */}
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Offer Title</label>
                <input
                  type="text"
                  required
                  value={formData.title}
                  onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                  placeholder="e.g. Buy 1 Genesis Node, Get 1 Free Promo Node (BOGO)"
                  className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-purple-500"
                />
              </div>

              {/* Description */}
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Description & User Terms</label>
                <textarea
                  rows={2}
                  required
                  value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  placeholder="Explain promotion details, free node allocation and daily coin reward terms."
                  className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-purple-500 resize-none"
                />
              </div>

              {/* Offer Type & Bonus Nodes Count */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Offer Type</label>
                  <select
                    value={formData.offerType}
                    onChange={(e: any) => setFormData({ ...formData, offerType: e.target.value })}
                    className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-[#F5B800]"
                  >
                    <option value="CHRONO_STAKE_FREE_NODE">Chrono Vaults™ Stake → Free Genesis Node</option>
                    <option value="BOGO_FREE_NODE">Buy 1 Get 1 Free (BOGO)</option>
                    <option value="FREE_BONUS_NODE">Free Bonus Node Promotion</option>
                    <option value="DISCOUNT">Discount Pricing</option>
                    <option value="CUSTOM">Custom Campaign</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Bonus Free Nodes Count</label>
                  <input
                    type="number"
                    min="1"
                    max="10"
                    value={formData.bonusNodesCount}
                    onChange={(e) => setFormData({ ...formData, bonusNodesCount: parseInt(e.target.value, 10) || 1 })}
                    className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-[#F5B800] font-mono tabular-nums"
                  />
                </div>
              </div>

              {/* Chrono Stake Threshold, Max Redemptions & Eligible Plans */}
              {formData.offerType === 'CHRONO_STAKE_FREE_NODE' && (
                <div className="p-4 rounded-xl bg-slate-950 border border-[#F5B800]/30 space-y-3">
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1">
                        Minimum Stake (USDT)
                      </label>
                      <input
                        type="number"
                        step="1"
                        min="100"
                        value={formData.minStakeAmountUsd}
                        onChange={(e) =>
                          setFormData({ ...formData, minStakeAmountUsd: parseFloat(e.target.value) || 1000 })
                        }
                        className="w-full px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs font-mono tabular-nums focus:outline-none focus:border-[#F5B800]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1">
                        Max Redemptions / User (0 = Unlimited)
                      </label>
                      <input
                        type="number"
                        min="0"
                        max="100"
                        value={formData.maxRedemptionsPerUser}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            maxRedemptionsPerUser: Math.max(0, parseInt(e.target.value, 10) || 0),
                          })
                        }
                        className="w-full px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs font-mono tabular-nums focus:outline-none focus:border-[#F5B800]"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-2">
                      Eligible Chrono Vault Plans
                    </label>
                    <div className="flex flex-wrap gap-2">
                      {ALL_CHRONO_PLANS.map((plan) => {
                        const selected = formData.eligibleVaultPlans.includes(plan.code);
                        return (
                          <button
                            key={plan.code}
                            type="button"
                            onClick={() => toggleEligiblePlan(plan.code)}
                            className={`px-2.5 py-1.5 rounded-lg text-[11px] font-mono border transition-colors cursor-pointer ${
                              selected
                                ? 'bg-[#F5B800]/20 border-[#F5B800]/60 text-[#F5B800] font-semibold'
                                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
                            }`}
                          >
                            {plan.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* Pricing, Discount, Badge Tag, and Allocation Slots */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Price (USDT)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={formData.promotionalPriceUsd}
                    onChange={(e) => setFormData({ ...formData, promotionalPriceUsd: parseFloat(e.target.value) || 1000 })}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs font-mono focus:outline-none focus:border-purple-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Discount %</label>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="100"
                    value={formData.discountPercent}
                    onChange={(e) => setFormData({ ...formData, discountPercent: parseFloat(e.target.value) || 0 })}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs font-mono focus:outline-none focus:border-purple-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Badge Tag</label>
                  <input
                    type="text"
                    value={formData.badgeTag}
                    onChange={(e) => setFormData({ ...formData, badgeTag: e.target.value })}
                    placeholder="🔥 HOT_DEAL"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs font-mono focus:outline-none focus:border-purple-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Total Slots</label>
                  <input
                    type="number"
                    min="1"
                    value={formData.totalAllocatedSlots}
                    onChange={(e) => setFormData({ ...formData, totalAllocatedSlots: parseInt(e.target.value, 10) || 100 })}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs font-mono focus:outline-none focus:border-purple-500"
                  />
                </div>
              </div>

              {/* Business Rules Controls */}
              <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
                <div className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-purple-400" /> Free Bonus Node Behavioral Rules
                </div>

                {/* Rule 1: Daily Mining Rewards */}
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formData.bonusMiningRewards}
                    onChange={(e) => setFormData({ ...formData, bonusMiningRewards: e.target.checked })}
                    className="mt-0.5 rounded bg-slate-900 border-slate-700 text-purple-600 focus:ring-purple-500"
                  />
                  <div>
                    <span className="text-xs font-semibold text-white flex items-center gap-1">
                      ✅ Accrue Daily Mining Coin Rewards (PHIVO)
                    </span>
                    <p className="text-[11px] text-slate-400">
                      The free bonus node actively participates in daily mining epoch settlements and produces daily coins.
                    </p>
                  </div>
                </label>

                {/* Rule 2: Binary Matching */}
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formData.bonusMatchingEnabled}
                    onChange={(e) => setFormData({ ...formData, bonusMatchingEnabled: e.target.checked })}
                    className="mt-0.5 rounded bg-slate-900 border-slate-700 text-purple-600 focus:ring-purple-500"
                  />
                  <div>
                    <span className="text-xs font-semibold text-white flex items-center gap-1">
                      Binary MLM Matching Spots / Volume
                    </span>
                    <p className="text-[11px] text-slate-400">
                      Default: <strong className="text-amber-300">Disabled</strong>. The free bonus node does NOT create left/right binary matching units or spot payouts.
                    </p>
                  </div>
                </label>

                {/* Rule 3: Referral Commission */}
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formData.bonusReferralCommission}
                    onChange={(e) => setFormData({ ...formData, bonusReferralCommission: e.target.checked })}
                    className="mt-0.5 rounded bg-slate-900 border-slate-700 text-purple-600 focus:ring-purple-500"
                  />
                  <div>
                    <span className="text-xs font-semibold text-white flex items-center gap-1">
                      Direct Sponsor Spot Commission ($50)
                    </span>
                    <p className="text-[11px] text-slate-400">
                      Default: <strong className="text-amber-300">Disabled</strong>. Only the real purchased node yields sponsor referral commission.
                    </p>
                  </div>
                </label>
              </div>

              {/* Start & End Dates */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Start Date & Time</label>
                  <input
                    type="datetime-local"
                    required
                    value={formData.startDate}
                    onChange={(e) => setFormData({ ...formData, startDate: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-purple-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">End Date & Time</label>
                  <input
                    type="datetime-local"
                    required
                    value={formData.endDate}
                    onChange={(e) => setFormData({ ...formData, endDate: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-purple-500"
                  />
                </div>
              </div>

              {/* Banner Image URL Selection (Optional for Chrono Vaults banner) */}
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  Banner Image URL {formData.offerType === 'CHRONO_STAKE_FREE_NODE' && <span className="text-slate-500">(Optional)</span>}
                </label>
                <div className="flex flex-wrap gap-2 mb-2">
                  {PRESET_BANNERS.map((b, idx) => (
                    <button
                      type="button"
                      key={idx}
                      onClick={() => setFormData({ ...formData, bannerImage: b.url })}
                      className={`text-[10px] px-2 py-1 rounded-md border cursor-pointer ${
                        formData.bannerImage === b.url
                          ? 'bg-purple-600/30 border-purple-500 text-purple-200'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                      }`}
                    >
                      {b.name}
                    </button>
                  ))}
                </div>
                <input
                  type="url"
                  required={formData.offerType !== 'CHRONO_STAKE_FREE_NODE'}
                  value={formData.bannerImage}
                  onChange={(e) => setFormData({ ...formData, bannerImage: e.target.value })}
                  placeholder="https://... (optional for Chrono Vaults promo)"
                  className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-purple-500"
                />
              </div>

              {/* Status & Audience */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Status</label>
                  <select
                    value={formData.status}
                    onChange={(e: any) => setFormData({ ...formData, status: e.target.value })}
                    className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-purple-500"
                  >
                    <option value="ACTIVE">ACTIVE (Visible in Dashboard)</option>
                    <option value="INACTIVE">INACTIVE (Hidden)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Target Audience</label>
                  <select
                    value={formData.targetAudience}
                    onChange={(e: any) => setFormData({ ...formData, targetAudience: e.target.value })}
                    className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:outline-none focus:border-purple-500"
                  >
                    <option value="ALL">ALL Registered Members</option>
                    <option value="NEW">New Registrations Only</option>
                    <option value="VIP">VIP Nodes Owners</option>
                  </select>
                </div>
              </div>

              {/* Form Buttons */}
              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isReadOnlyAdmin || saving}
                  title={isReadOnlyAdmin ? 'View-Only Admin: Read-only audit access' : undefined}
                  className="px-5 py-2 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white text-xs font-semibold shadow-lg shadow-purple-600/20 flex items-center gap-2 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  {editingOffer ? 'Save Changes' : 'Create Offer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
