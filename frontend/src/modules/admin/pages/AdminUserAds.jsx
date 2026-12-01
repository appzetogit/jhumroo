import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  BiBullseye, 
  BiTrash, 
  BiCheckCircle, 
  BiXCircle, 
  BiStats, 
  BiLink, 
  BiTargetLock, 
  BiUser, 
  BiCalendar, 
  BiRefresh,
  BiPlus,
  BiHeart,
  BiCommentDetail,
  BiEditAlt
} from 'react-icons/bi';
import adService from '../../../services/adService';
import CommentsSheet from '../components/CommentsSheet';

const AdminUserAds = () => {
  const navigate = useNavigate();
  const [ads, setAds] = useState([]);
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({
    totalAds: 0,
    activeAds: 0,
    totalViews: 0,
    totalClicks: 0
  });

  const [selectedAd, setSelectedAd] = useState(null);
  const [isCommentsOpen, setIsCommentsOpen] = useState(false);

  const fetchAds = async () => {
    try {
      setLoading(true);
      const res = await adService.getUserAdsAdmin();
      if (res.success) {
        setAds(res.ads);
        
        // Calculate basic stats
        const totalViews = res.ads.reduce((acc, ad) => acc + (ad.stats?.viewsCount || 0), 0);
        const totalClicks = res.ads.reduce((acc, ad) => acc + (ad.stats?.clicksCount || 0), 0);
        const activeAds = res.ads.filter(ad => ad.isActive).length;

        setStats({
          totalAds: res.ads.length,
          activeAds,
          totalViews,
          totalClicks
        });
      }
    } catch (error) {
      console.error('Failed to fetch user ads:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAds();
  }, []);

  const handleToggleStatus = async (adId) => {
    try {
      const res = await adService.toggleAdStatus(adId);
      if (res.success) {
        fetchAds(); // Refresh
      }
    } catch (error) {
      alert('Failed to update status');
    }
  };

  const handleDeleteAd = async (adId) => {
    if (!window.confirm('Are you sure you want to delete this user advertisement?')) return;
    try {
      const res = await adService.deleteAd(adId);
      if (res.success) {
        setAds(ads.filter(a => a._id !== adId));
        fetchAds();
      }
    } catch (error) {
      alert('Failed to delete ad');
    }
  };

  const handleApproveAd = async (adId) => {
    try {
      const res = await adService.reviewAdAdmin(adId, 'approved');
      if (res.success) {
        alert('Advertisement approved successfully!');
        fetchAds(); // Refresh
      }
    } catch (error) {
      alert('Failed to approve ad');
    }
  };

  const handleRejectAd = async (adId) => {
    try {
      const res = await adService.reviewAdAdmin(adId, 'rejected');
      if (res.success) {
        alert('Advertisement rejected successfully!');
        fetchAds(); // Refresh
      }
    } catch (error) {
      alert('Failed to reject ad');
    }
  };

  return (
    <div className="admin-page p-6 bg-[#FAFAFA] dark:bg-[#0A0A0A] min-h-screen">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8">
        <div>
          <h1 className="text-[28px] font-black text-[#1A1A1A] dark:text-white flex items-center gap-3">
            <BiUser className="text-[#FE2C55]" />
            User Ads Manager
          </h1>
          <p className="text-[#666] dark:text-[#AAA] text-[15px]">Monitor and manage advertisements posted by community users.</p>
        </div>
        <div className="flex items-center gap-3">
          <button 
            onClick={fetchAds}
            className="p-3 rounded-2xl bg-white dark:bg-[#1A1A1A] border border-[#EEE] dark:border-[#333] hover:bg-[#F5F5F5] transition-all shadow-sm"
          >
            <BiRefresh size={22} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard label="Total User Ads" value={stats.totalAds} icon={<BiBullseye size={20} />} accent="#FE2C55" />
        <StatCard label="Active User Ads" value={stats.activeAds} icon={<BiCheckCircle size={20} />} accent="#10b981" />
        <StatCard label="Total Impressions" value={stats.totalViews} icon={<BiStats size={20} />} accent="#3b82f6" />
        <StatCard label="Total Clicks" value={stats.totalClicks} icon={<BiLink size={20} />} accent="#f59e0b" />
      </div>

      <div className="mb-6 flex items-center gap-2">
        <div className="w-2 h-8 bg-[#FE2C55] rounded-full"></div>
        <h2 className="text-[20px] font-black text-[#1A1A1A] dark:text-white">Community Advertisements</h2>
      </div>

      {loading ? (
        <div className="flex flex-col items-center justify-center py-20 gap-4">
          <div className="w-12 h-12 border-4 border-[#FE2C55] border-t-transparent rounded-full animate-spin"></div>
          <p className="text-[#666] font-medium animate-pulse">Loading community ads...</p>
        </div>
      ) : ads.length === 0 ? (
        <div className="bg-white dark:bg-[#111] rounded-[32px] p-20 border border-dashed border-[#DDD] dark:border-[#333] text-center">
          <div className="w-20 h-20 bg-[#F5F5F5] dark:bg-[#1A1A1A] rounded-full flex items-center justify-center mx-auto mb-6">
            <BiBullseye size={40} className="text-[#CCC]" />
          </div>
          <h3 className="text-[20px] font-bold text-[#1A1A1A] dark:text-white mb-2">No user ads found</h3>
          <p className="text-[#666] dark:text-[#AAA]">There are currently no advertisements posted by community users.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {ads.map(ad => (
            <AdRow 
              key={ad._id} 
              ad={ad} 
              onToggle={() => handleToggleStatus(ad._id)}
              onDelete={() => handleDeleteAd(ad._id)}
              onEdit={() => navigate(`/admin/ads/edit/${ad._id}`)}
              onViewComments={() => {
                setSelectedAd(ad);
                setIsCommentsOpen(true);
              }}
              onApprove={() => handleApproveAd(ad._id)}
              onReject={() => handleRejectAd(ad._id)}
            />
          ))}
        </div>
      )}

      {/* Comments Sheet Modal */}
      {selectedAd && (
        <CommentsSheet 
          isOpen={isCommentsOpen} 
          onClose={() => {
            setIsCommentsOpen(false);
            setSelectedAd(null);
          }}
          reelId={selectedAd._id}
          commentCount={selectedAd.stats?.commentsCount || 0}
        />
      )}
    </div>
  );
};

const StatCard = ({ label, value, icon, accent }) => (
  <div className="bg-white dark:bg-[#111] px-4 py-3 rounded-2xl border border-[#EEE] dark:border-[#222] shadow-sm flex items-center gap-3.5">
    <div className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0" style={{ backgroundColor: `${accent}15`, color: accent }}>
      {icon}
    </div>
    <div className="min-w-0">
      <p className="text-[#666] dark:text-[#888] text-[12px] font-medium leading-tight truncate">{label}</p>
      <p className="text-[20px] font-bold text-[#1A1A1A] dark:text-white leading-tight mt-0.5">{value?.toLocaleString?.() ?? value ?? 0}</p>
    </div>
  </div>
);

const AdRow = ({ ad, onToggle, onDelete, onEdit, onViewComments, onApprove, onReject }) => {
  const statesArray = Array.isArray(ad.targetState) 
    ? ad.targetState 
    : (ad.targetState ? (ad.targetState.startsWith('[') ? JSON.parse(ad.targetState) : [ad.targetState]) : []);

  return (
    <div className="bg-white dark:bg-[#111] p-4 rounded-[24px] border border-[#EEE] dark:border-[#222] flex flex-col md:flex-row items-center gap-6 shadow-sm hover:border-[#FE2C55]/30 transition-all group">
      {/* Media Preview */}
      <div className="w-full md:w-[120px] h-[160px] md:h-[80px] rounded-2xl overflow-hidden bg-black flex-shrink-0 relative">
        {ad.media?.type === 'video' ? (
          <video src={ad.media.url} className="w-full h-full object-cover" muted />
        ) : (
          <img src={ad.media?.url} className="w-full h-full object-cover" alt="ad" />
        )}
        <div className="absolute top-2 left-2 bg-black/50 backdrop-blur-sm text-white text-[9px] px-1.5 py-0.5 rounded font-bold uppercase tracking-wider">
          {ad.media?.type}
        </div>
      </div>

      {/* Info */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-3 mb-1 flex-wrap">
          <h3 className="text-[16px] font-bold text-[#1A1A1A] dark:text-white truncate">{ad.caption || 'No caption'}</h3>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
            ad.status === 'pending'
              ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
              : ad.status === 'rejected'
              ? 'bg-red-500/15 text-red-600 dark:text-red-400'
              : 'bg-green-500/15 text-green-600 dark:text-green-400'
          }`}>
            {ad.status || 'approved'}
          </span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
            ad.isActive ? 'bg-[#10b981]/10 text-[#10b981]' : 'bg-[#EF4444]/10 text-[#EF4444]'
          }`}>
            {ad.isActive ? 'Active' : 'Inactive'}
          </span>
          <span className="bg-[#3b82f6]/10 text-[#3b82f6] px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider">
            {ad.adType}
          </span>
        </div>

        {/* User Info (Show for User Ads) */}
        {ad.user && (
          <div className="flex items-center gap-2 mb-2 bg-[#F8F8F8] dark:bg-[#1A1A1A] w-fit px-3 py-1 rounded-full border border-[#EEE] dark:border-[#222]">
            <div className="w-5 h-5 rounded-full overflow-hidden border border-[#DDD] dark:border-[#333]">
              <img 
                src={ad.user.profilePicture?.url || `https://api.dicebear.com/7.x/avataaars/svg?seed=${ad.user.username}`} 
                className="w-full h-full object-cover" 
                alt="avatar" 
              />
            </div>
            <span className="text-[12px] font-bold text-[#FE2C55]">@{ad.user.username}</span>
          </div>
        )}
        
        <div className="flex flex-wrap items-center gap-4 text-[#666] dark:text-[#999] text-[12px]">
          <div className="flex items-center gap-1.5">
            <BiCalendar />
            <span>{new Date(ad.createdAt).toLocaleDateString()}</span>
          </div>

          {/* Duration: start → end */}
          {ad.startDate && ad.endDate && (() => {
            const fmt = (d) => {
              const dt = new Date(d);
              return `${String(dt.getDate()).padStart(2,'0')}/${String(dt.getMonth()+1).padStart(2,'0')}/${dt.getFullYear()}`;
            };
            const now = new Date(); now.setHours(0,0,0,0);
            const end = new Date(ad.endDate); end.setHours(0,0,0,0);
            const isExpired = end < now;
            const days = ad.durationDays || Math.round((new Date(ad.endDate) - new Date(ad.startDate)) / (1000*60*60*24));
            return (
              <div className={`flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold ${
                isExpired
                  ? 'bg-red-500/10 text-red-500'
                  : 'bg-[#FE2C55]/10 text-[#FE2C55]'
              }`}>
                <BiCalendar size={12} />
                <span>{fmt(ad.startDate)} → {fmt(ad.endDate)}</span>
                <span className="opacity-70">({days}d{isExpired ? ' · Expired' : ''})</span>
              </div>
            );
          })()}

          {ad.reachTarget ? (
            <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/10 text-emerald-600">
              <span>₹{ad.slab?.price ?? ad.paymentAmount} · Reach {(ad.stats?.reachCount || 0).toLocaleString()}/{ad.reachTarget.toLocaleString()}</span>
            </div>
          ) : null}

          <div className="flex items-center gap-1.5" title={statesArray.join(', ') || 'All States'}>
            <BiTargetLock />
            <span>
              {statesArray.length > 0 
                ? `${statesArray.length} ${statesArray.length === 1 ? 'State' : 'States'}` 
                : `All States (${ad.targetCountry || 'All'})`}
            </span>
          </div>
          {ad.link && (
            <div className="flex items-center gap-1.5 truncate max-w-[200px]">
              <BiLink />
              <span className="truncate">{ad.link}</span>
            </div>
          )}
        </div>
      </div>

      {/* Stats */}
      <div className="flex items-center gap-6 px-6 border-x border-[#EEE] dark:border-[#222]">
        <div className="text-center">
          <p className="text-[#1A1A1A] dark:text-white font-bold text-[16px]">{ad.stats?.viewsCount || 0}</p>
          <p className="text-[#999] text-[10px] uppercase font-bold tracking-wider">Views</p>
        </div>
        <div className="text-center">
          <p className="text-[#1A1A1A] dark:text-white font-bold text-[16px]">{ad.stats?.clicksCount || 0}</p>
          <p className="text-[#999] text-[10px] uppercase font-bold tracking-wider">Clicks</p>
        </div>
        <div className="text-center">
          <p className="text-[#1A1A1A] dark:text-white font-bold text-[16px]">{ad.stats?.likesCount || 0}</p>
          <p className="text-[#999] text-[10px] uppercase font-bold tracking-wider">Likes</p>
        </div>
        <div 
          onClick={onViewComments}
          className="text-center cursor-pointer hover:bg-black/5 p-1 rounded-lg transition-all"
        >
          <div className="flex items-center gap-1 justify-center">
            <BiCommentDetail className="text-[#3b82f6]" />
            <p className="text-[#1A1A1A] dark:text-white font-bold text-[16px]">{ad.stats?.commentsCount || 0}</p>
          </div>
          <p className="text-[#999] text-[10px] uppercase font-bold tracking-wider">Comments</p>
        </div>
        <div className="text-center min-w-[60px]">
          <p className="text-[#FE2C55] font-black text-[16px]">
            {ad.stats?.viewsCount > 0 ? ((ad.stats.clicksCount / ad.stats.viewsCount) * 100).toFixed(1) : 0}%
          </p>
          <p className="text-[#999] text-[10px] uppercase font-bold tracking-wider">CTR</p>
        </div>
      </div>

      {/* Actions */}
      <div className="flex items-center gap-2">
        {ad.status !== 'approved' && (
          <button 
            onClick={onApprove}
            className="p-2.5 rounded-xl bg-green-500/10 text-green-500 hover:bg-green-500/20 transition-all font-bold text-[12px] flex items-center gap-1"
            title="Approve Ad"
          >
            <BiCheckCircle size={20} />
            <span className="hidden lg:inline">Approve</span>
          </button>
        )}
        {ad.status !== 'rejected' && (
          <button 
            onClick={onReject}
            className="p-2.5 rounded-xl bg-red-500/10 text-red-500 hover:bg-red-500/20 transition-all font-bold text-[12px] flex items-center gap-1"
            title="Reject Ad"
          >
            <BiXCircle size={20} />
            <span className="hidden lg:inline">Reject</span>
          </button>
        )}

        <button 
          onClick={onToggle}
          className={`p-2.5 rounded-xl transition-all ${
            ad.isActive 
              ? 'bg-[#10b981]/10 text-[#10b981] hover:bg-[#10b981]/20' 
              : 'bg-[#EF4444]/10 text-[#EF4444] hover:bg-[#EF4444]/20'
          }`}
          title={ad.isActive ? 'Deactivate' : 'Activate'}
        >
          {ad.isActive ? <BiCheckCircle size={20} /> : <BiXCircle size={20} />}
        </button>
        <button 
          onClick={onDelete}
          className="p-2.5 rounded-xl bg-[#FE2C55]/10 text-[#FE2C55] hover:bg-[#FE2C55]/20 transition-all"
          title="Delete Ad"
        >
          <BiTrash size={20} />
        </button>
      </div>
    </div>
  );
};

export default AdminUserAds;
