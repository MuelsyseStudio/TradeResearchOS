import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bookmark,
  Briefcase,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  ExternalLink,
  Flame,
  KeyRound,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { triggerXueqiuLoginWindow } from './XueqiuLoginModal';
import type {
  IntelRoute,
  XueqiuBookmarkletInfo,
  XueqiuCubeData,
  XueqiuFlashItem,
  XueqiuHotStockItem,
  XueqiuSafeConfig,
  XueqiuStockProfileResponse,
  XueqiuWatchlistItem,
} from '../types';

interface XueqiuHubPanelProps {
  onConfigUpdated?: () => void;
  onSendPostsToIntel?: (items: any[]) => void;
  onOpenFullscreenStock?: (secid: string) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

type InnerTab = 'community' | 'cubes' | 'watchlist' | 'quote_fund';

function formatFollowers(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '--';
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return String(Math.round(n));
}

function formatBigMoney(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '--';
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
  return v.toFixed(2);
}

export const XueqiuHubPanel: React.FC<XueqiuHubPanelProps> = ({
  onConfigUpdated,
  onSendPostsToIntel,
  onOpenFullscreenStock,
  onToast,
}) => {
  const { pctColor, formatPct } = useI18n();
  const [loading, setLoading] = useState(true);
  const [cfg, setCfg] = useState<XueqiuSafeConfig | null>(null);
  const [bookmarklet, setBookmarklet] = useState<XueqiuBookmarkletInfo | null>(null);
  const [innerTab, setInnerTab] = useState<InnerTab>('community');
  const [explorerExpanded, setExplorerExpanded] = useState(false);
  const [showManualCookie, setShowManualCookie] = useState(false);

  // Cookie & connection state
  const [cookieInput, setCookieInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testBanner, setTestBanner] = useState<{ ok: boolean; message: string; sessionExpired?: boolean } | null>(null);

  // Bookmarklet clip import state
  const [clipText, setClipText] = useState('');
  const [clipRoute, setClipRoute] = useState<IntelRoute>('cognition');
  const [clipAutoWatchlist, setClipAutoWatchlist] = useState(true);
  const [importingClip, setImportingClip] = useState(false);

  // Tab 1: Community (Followed users, tracked stocks, hot stocks, flash news)
  const [newUid, setNewUid] = useState('');
  const [newUName, setNewUName] = useState('');
  const [newURoute, setNewURoute] = useState<IntelRoute>('cognition');
  const [newTrackSym, setNewTrackSym] = useState('');
  const [hotMarket, setHotMarket] = useState<'all' | 'cn' | 'us' | 'hk'>('all');
  const [hotStocks, setHotStocks] = useState<XueqiuHotStockItem[]>([]);
  const [loadingHot, setLoadingHot] = useState(false);
  const [flashItems, setFlashItems] = useState<XueqiuFlashItem[]>([]);
  const [loadingFlash, setLoadingFlash] = useState(false);

  // Tab 2: Cubes
  const [cubeQuery, setCubeQuery] = useState('');
  const [newCubeSym, setNewCubeSym] = useState('');
  const [newCubeName, setNewCubeName] = useState('');
  const [loadingCube, setLoadingCube] = useState(false);
  const [cubeData, setCubeData] = useState<XueqiuCubeData | null>(null);

  // Tab 3: Watchlist sync
  const [loadingWl, setLoadingWl] = useState(false);
  const [wlItems, setWlItems] = useState<XueqiuWatchlistItem[]>([]);
  const [wlFromClip, setWlFromClip] = useState(false);
  const [wlMarketFilter, setWlMarketFilter] = useState<'ALL' | 'CN' | 'US' | 'HK'>('ALL');
  const [selectedWlSecids, setSelectedWlSecids] = useState<Set<string>>(new Set());
  const [importingWl, setImportingWl] = useState(false);

  // Tab 4: Supplementary Quote (Pre/Post) + Fundamentals + Discussions
  const [profileQuery, setProfileQuery] = useState('NVDA');
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [profileData, setProfileData] = useState<XueqiuStockProfileResponse | null>(null);

  const loadConfig = useCallback(async () => {
    try {
      const res = await api.getXueqiuConfig();
      setCfg(res.config);
      setBookmarklet(res.bookmarklet);
    } catch (err: any) {
      onToast(`加载雪球配置失败：${err.message}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    loadConfig();
    const onCaptured = () => {
      loadConfig();
      onConfigUpdated?.();
    };
    window.addEventListener('srw-xueqiu-session-captured', onCaptured);
    return () => window.removeEventListener('srw-xueqiu-session-captured', onCaptured);
  }, [loadConfig, onConfigUpdated]);

  const persistPatch = async (patch: Record<string, unknown>, okMsg?: string) => {
    setSaving(true);
    try {
      const res = await api.saveXueqiuConfig(patch);
      setCfg(res.config);
      setBookmarklet(res.bookmarklet);
      if (okMsg) onToast(okMsg, 'success');
      onConfigUpdated?.();
    } catch (err: any) {
      onToast(err.message || '保存雪球配置失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveCookie = async () => {
    if (!cookieInput.trim()) {
      onToast('请先粘贴包含 xq_a_token 的雪球 Cookie', 'warning');
      return;
    }
    await persistPatch({ cookie: cookieInput.trim(), enabled: true }, '雪球 Cookie 已本地加密保存，正在自动测试连通性');
    setCookieInput('');
    await handleTestConnection();
  };

  const handleClearCookie = async () => {
    await persistPatch({ clearCookie: true }, '已清除本地雪球登录 Cookie');
    setTestBanner(null);
  };

  const handleTestConnection = async () => {
    setTesting(true);
    try {
      const res = await api.testXueqiuConnection(cookieInput.trim() || undefined);
      setCfg(res.config);
      setTestBanner({ ok: res.ok, message: res.message, sessionExpired: res.sessionExpired });
      onToast(res.message, res.ok ? 'success' : 'warning');
      onConfigUpdated?.();
    } catch (err: any) {
      setTestBanner({ ok: false, message: err.message });
      onToast(err.message, 'error');
    } finally {
      setTesting(false);
    }
  };

  const handleImportClipText = async (raw?: string) => {
    const content = (raw ?? clipText).trim();
    if (!content) {
      onToast('请先粘贴雪球书签复制的 JSON 剪藏包（或雪球长文正文）', 'warning');
      return;
    }
    setImportingClip(true);
    try {
      const res = await api.importXueqiuClip(content, {
        route: clipRoute,
        autoImportWatchlist: clipAutoWatchlist,
      });
      setCfg(res.config);
      setClipText('');
      const summary = [
        res.importedPosts ? `帖子 ${res.importedPosts} 条` : '',
        res.importedWatchlist ? `自选 ${res.importedWatchlist} 只${res.watchlistAdded ? `（已入工作台 +${res.watchlistAdded}）` : ''}` : '',
        res.importedCubes ? `组合 ${res.importedCubes} 个` : '',
        res.importedQuotes ? `盘前盘后行情 ${res.importedQuotes} 只` : '',
      ]
        .filter(Boolean)
        .join(' / ');
      onToast(`剪藏导入成功：${summary || '已更新缓存'}`, 'success');
      onConfigUpdated?.();
    } catch (err: any) {
      onToast(`导入剪藏失败：${err.message}`, 'error');
    } finally {
      setImportingClip(false);
    }
  };

  const handleReadClipboardAndImport = async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (!txt.trim()) {
        onToast('剪贴板为空，请先在雪球页面点击书签复制同步包', 'warning');
        return;
      }
      setClipText(txt);
      await handleImportClipText(txt);
    } catch {
      onToast('浏览器限制直接读取剪贴板，请直接 Ctrl+V 粘贴到下方文本框后点击导入', 'info');
    }
  };

  const handleLoadHotStocks = async (mkt: 'all' | 'cn' | 'us' | 'hk' = hotMarket) => {
    setHotMarket(mkt);
    setLoadingHot(true);
    try {
      const res = await api.getXueqiuHot(mkt, 20);
      setHotStocks(res.items || []);
    } catch (err: any) {
      onToast(`拉取雪球热股榜失败：${err.message}`, 'warning');
    } finally {
      setLoadingHot(false);
    }
  };

  const handleLoadFlashNews = async () => {
    setLoadingFlash(true);
    try {
      const res = await api.getXueqiuFlash(20);
      setFlashItems(res.items || []);
    } catch (err: any) {
      onToast(`拉取雪球 7×24 快讯失败：${err.message}`, 'warning');
    } finally {
      setLoadingFlash(false);
    }
  };

  const handleQueryCube = async (symInput?: string, force = false) => {
    const sym = (symInput ?? cubeQuery).trim().toUpperCase();
    if (!sym) {
      onToast('请输入雪球组合代码，例如 ZH123456', 'warning');
      return;
    }
    setCubeQuery(sym);
    setLoadingCube(true);
    try {
      const res = await api.getXueqiuCube(sym, force);
      setCubeData(res);
    } catch (err: any) {
      onToast(`拉取雪球组合失败：${err.message}`, 'warning');
    } finally {
      setLoadingCube(false);
    }
  };

  const handleLoadXueqiuWatchlist = async () => {
    setLoadingWl(true);
    try {
      const res = await api.getXueqiuWatchlist();
      setWlItems(res.items || []);
      setWlFromClip(Boolean(res.fromClip));
      setSelectedWlSecids(new Set((res.items || []).map((x) => x.secid)));
      onToast(`已拉取 ${res.items.length} 只雪球自选股${res.fromClip ? '（来自本地剪藏）' : ''}`, 'success');
    } catch (err: any) {
      onToast(`拉取雪球自选失败：${err.message}`, 'warning');
    } finally {
      setLoadingWl(false);
    }
  };

  const filteredWlItems = useMemo(
    () => wlItems.filter((x) => wlMarketFilter === 'ALL' || x.marketKind === wlMarketFilter),
    [wlItems, wlMarketFilter]
  );

  const handleImportSelectedWatchlist = async () => {
    const chosen = wlItems.filter((x) => selectedWlSecids.has(x.secid));
    if (chosen.length === 0) {
      onToast('请至少勾选一只标的', 'warning');
      return;
    }
    setImportingWl(true);
    try {
      const res = await api.importXueqiuWatchlist({ items: chosen });
      onToast(`已合并到工作台自选监控台：新增 ${res.addedCount} 只，已存在跳过 ${res.skippedCount} 只（当前共 ${res.totalAfter} 只）`, 'success');
    } catch (err: any) {
      onToast(`同步到自选失败：${err.message}`, 'error');
    } finally {
      setImportingWl(false);
    }
  };

  const handleQueryProfile = async (symInput?: string, force = false) => {
    const q = (symInput ?? profileQuery).trim();
    if (!q) return;
    setProfileQuery(q);
    setLoadingProfile(true);
    try {
      const res = await api.getXueqiuStockProfile(q, force);
      setProfileData(res);
    } catch (err: any) {
      onToast(`拉取雪球个股档案失败：${err.message}`, 'warning');
    } finally {
      setLoadingProfile(false);
    }
  };

  const handleAddSingleStockToWatchlist = async (secid: string | null, name: string, codeFallback: string) => {
    if (!secid) {
      onToast('该标的暂未映射到工作台 secid', 'warning');
      return;
    }
    try {
      const res = await api.addWatchlistItem({ secid, name, code: codeFallback, group: '雪球发现' });
      onToast(res.alreadyExists ? `${name} 已在自选监控台中` : `已加入工作台自选：${name}`, 'success');
    } catch (err: any) {
      onToast(`加入自选失败：${err.message}`, 'error');
    }
  };

  if (loading || !cfg) {
    return (
      <div className="cockpit-sheet" style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
        正在加载雪球个人数据源配置...
      </div>
    );
  }

  if (!cfg.allowed) {
    return (
      <div className="cockpit-sheet" style={{ padding: 20, fontSize: 12.5, color: 'var(--text-secondary)' }}>
        当前发行版本已按合规边界关闭第三方社区连接器，雪球数据源仅在本地个人研究版可用。
      </div>
    );
  }

  const connStatusCls =
    cfg.hasCookie && cfg.lastVerifyOk !== false
      ? 'cockpit-status-emerald'
      : cfg.hasCookie && cfg.lastVerifyOk === false
      ? 'cockpit-status-amber'
      : 'cockpit-status-muted';
  const connDotCls =
    cfg.hasCookie && cfg.lastVerifyOk !== false
      ? 'cockpit-dot-emerald'
      : cfg.hasCookie && cfg.lastVerifyOk === false
      ? 'cockpit-dot-amber'
      : 'cockpit-dot-muted';

  const openExplorerTab = (tab: InnerTab) => {
    setInnerTab(tab);
    setExplorerExpanded(true);
  };

  const totalClips =
    cfg.clipStats.postsCount + cfg.clipStats.watchlistCount + cfg.clipStats.cubesCount + cfg.clipStats.quotesCount;

  return (
    <div className="xq-hub-shell">
      {/* Band 0: 五维雪球能力与状态总览带（不展开下方时，上方即自成完整美观的终端工作区） */}
      <section className="xq-cap-band" aria-label="雪球五维数据源状态">
        <button
          type="button"
          className="xq-cap-cell"
          onClick={() => {
            if (!cfg.hasCookie || cfg.lastVerifyOk === false) {
              triggerXueqiuLoginWindow({
                autoLaunch: true,
                fresh: cfg.hasCookie && cfg.lastVerifyOk === false,
                message: '将弹出独立雪球登录窗口，扫码或账号登录后自动读取 Cookie 并加密存盘',
              });
            } else {
              handleTestConnection();
            }
          }}
          title={cfg.hasCookie ? '点击验证当前雪球会话连通性' : '点击一键弹出雪球登录窗口'}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span className={`cockpit-dot ${connDotCls}`} />
              会话与情报接入
            </span>
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
              {cfg.enabled ? '已启用' : '暂停'}
            </span>
          </div>
          <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {cfg.hasCookie ? (cfg.screenName || (cfg.userId ? `UID ${cfg.userId}` : '已登录')) : '待登录 / 剪藏'}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {cfg.hasCookie ? (cfg.lastVerifyOk === false ? '点击刷新登录态' : 'AES-GCM 加密生效 · 点此测连') : '点击一键弹窗登录'}
          </div>
        </button>

        <button
          type="button"
          className={`xq-cap-cell ${explorerExpanded && innerTab === 'community' ? 'active' : ''}`}
          onClick={() => openExplorerTab('community')}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>1. 社区大 V / 热股 / 快讯</span>
            <Flame size={12} color="var(--crimson)" />
          </div>
          <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
            {cfg.followedUsers.length} 大V / {cfg.trackedStockSymbols.length} 股
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            关注流{cfg.includeHomeTimeline ? '开' : '关'} · 7×24快讯{cfg.includeFlashNews ? '开' : '关'}
          </div>
        </button>

        <button
          type="button"
          className={`xq-cap-cell ${explorerExpanded && innerTab === 'cubes' ? 'active' : ''}`}
          onClick={() => openExplorerTab('cubes')}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>2. 雪球 ZH 组合追踪</span>
            <Briefcase size={12} color="var(--navy)" />
          </div>
          <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
            {cfg.trackedCubes.length} 常驻组合
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>持仓权重 · 调仓明细与理由</div>
        </button>

        <button
          type="button"
          className={`xq-cap-cell ${explorerExpanded && innerTab === 'watchlist' ? 'active' : ''}`}
          onClick={() => openExplorerTab('watchlist')}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>3. 个人自选分组同步</span>
            <Layers size={12} color="var(--teal)" />
          </div>
          <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
            {wlItems.length > 0 ? `${wlItems.length} 只待合` : cfg.clipStats.watchlistCount > 0 ? `${cfg.clipStats.watchlistCount} 剪藏` : 'A / 港 / 美'}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>按代码去重合并至自选监控台</div>
        </button>

        <button
          type="button"
          className={`xq-cap-cell ${explorerExpanded && innerTab === 'quote_fund' ? 'active' : ''}`}
          onClick={() => openExplorerTab('quote_fund')}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>4-5. 盘前盘后 & 财务讨论</span>
            <Activity size={12} color="var(--emerald)" />
          </div>
          <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
            {cfg.supplementQuotes ? '补充已开' : '已暂停'}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            美股盘前盘后(免登) + 夜盘/财报 · 剪藏 {totalClips}
          </div>
        </button>
      </section>

      {/* Band 1: 窗口一键登录与加密会话 | 浏览器一键剪藏同步（双栏均衡发丝线矩阵） */}
      <section className="cockpit-split-2">
        {/* 左栏：方式 B 个人窗口登录（本地 AES-256-GCM 加密） */}
        <div className="cockpit-pane">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <KeyRound size={14} color="var(--navy)" />
                方式 B：雪球窗口登录（自动加密保存 Cookie）
              </h2>
            </div>
            <span className={`cockpit-status ${connStatusCls}`} style={{ fontSize: 11.5 }}>
              <span className={`cockpit-dot ${connDotCls}`} />
              {cfg.hasCookie
                ? cfg.lastVerifyOk === false
                  ? '需刷新登录态'
                  : `已接入${cfg.screenName ? ` (${cfg.screenName})` : cfg.userId ? ` (UID ${cfg.userId})` : ''}`
                : '未配置 Cookie'}
            </span>
          </div>

          <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 11, flex: 1 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() =>
                  triggerXueqiuLoginWindow({
                    autoLaunch: true,
                    fresh: cfg.hasCookie && cfg.lastVerifyOk === false,
                    message: cfg.hasCookie
                      ? '将弹出独立雪球窗口刷新登录态并自动加密保存最新 Cookie'
                      : '将弹出独立雪球登录窗口，扫码或账号登录后自动读取 Cookie 并加密存盘',
                  })
                }
              >
                <ExternalLink size={12} />
                <span>{cfg.hasCookie ? '弹出窗口刷新雪球登录' : '一键弹出雪球登录窗口（推荐）'}</span>
              </button>
              <button type="button" className="cockpit-util-btn" disabled={testing} onClick={handleTestConnection}>
                {testing ? <Loader2 size={11} className="spin" /> : <Activity size={11} />}
                <span>验证连通性</span>
              </button>
              {cfg.hasCookie && (
                <>
                  <button
                    type="button"
                    className="cockpit-util-btn"
                    onClick={() =>
                      triggerXueqiuLoginWindow({
                        autoLaunch: true,
                        fresh: true,
                        message: '已清空登录窗旧缓存，请在新弹出的窗口登录目标雪球账号',
                      })
                    }
                  >
                    切换账号
                  </button>
                  <button
                    type="button"
                    className="cockpit-util-btn"
                    style={{ color: 'var(--crimson)' }}
                    disabled={saving}
                    onClick={handleClearCookie}
                  >
                    <Trash2 size={11} /> 清除
                  </button>
                </>
              )}
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer', marginLeft: 'auto' }}>
                <input
                  type="checkbox"
                  checked={cfg.enabled}
                  onChange={(e) => persistPatch({ enabled: e.target.checked }, e.target.checked ? '已启用雪球数据源' : '已暂停雪球数据源')}
                />
                <span>启用通道</span>
              </label>
            </div>

            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.55 }}>
              点击上方按钮将在独立本机浏览器窗口打开雪球，扫码或手机号登录后自动读取完整 Cookie（含 <code>HttpOnly</code>）并以 AES-256-GCM 加密存盘，有效期内全局免重复登录。
            </div>

            {(testBanner || cfg.lastVerifyMessage) && (
              <div
                className="mono"
                style={{
                  fontSize: 11.5,
                  padding: '7px 10px',
                  borderLeft: `2px solid ${(testBanner ? testBanner.ok : cfg.lastVerifyOk) ? 'var(--emerald)' : 'var(--amber)'}`,
                  background: 'var(--bg-subtle)',
                  color: 'var(--text-secondary)',
                  lineHeight: 1.45,
                }}
              >
                {testBanner ? testBanner.message : cfg.lastVerifyMessage}
              </div>
            )}

            {/* 能力开关矩阵 */}
            <div
              className="cockpit-grid-2"
              style={{
                gap: '7px 14px',
                paddingTop: 9,
                borderTop: '1px solid var(--border)',
                fontSize: 12,
              }}
            >
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={cfg.supplementQuotes}
                  onChange={(e) => persistPatch({ supplementQuotes: e.target.checked })}
                />
                <span>补充美股夜盘 / 跨市场报价</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={cfg.intelEnabled}
                  onChange={(e) => persistPatch({ intelEnabled: e.target.checked })}
                />
                <span>接入情报中枢 AI 提纯</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={cfg.includeHomeTimeline}
                  onChange={(e) => persistPatch({ includeHomeTimeline: e.target.checked })}
                />
                <span>同步关注流（大 V 动态）</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={cfg.includeFlashNews}
                  onChange={(e) => persistPatch({ includeFlashNews: e.target.checked })}
                />
                <span>同步雪球 7×24 快讯</span>
              </label>
            </div>

            {/* 折叠式手动 Cookie 粘贴备用区（平时收起保持画面整洁） */}
            <div style={{ paddingTop: 6, borderTop: '1px dashed var(--border)' }}>
              <button
                type="button"
                className="cockpit-inline-trigger"
                style={{ fontSize: 11.5, color: 'var(--text-muted)' }}
                onClick={() => setShowManualCookie((v) => !v)}
              >
                {showManualCookie ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                <span>{showManualCookie ? '收起手动粘贴 Cookie（高级/备用）' : '手动从浏览器 F12 粘贴 Cookie（备用）'}</span>
              </button>
              {showManualCookie && (
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <input
                    type="password"
                    className="input mono"
                    style={{ flex: 1, fontSize: 11.5 }}
                    placeholder={
                      cfg.hasCookie
                        ? `已保存加密 Token (${cfg.tokenMasked})，粘贴新 Cookie 可覆盖`
                        : '粘贴 xq_a_token=...; u=... 或完整 Cookie 头'
                    }
                    value={cookieInput}
                    onChange={(e) => setCookieInput(e.target.value)}
                  />
                  <button type="button" className="btn btn-primary btn-sm" disabled={saving || !cookieInput.trim()} onClick={handleSaveCookie}>
                    <Save size={12} /> 保存
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 右栏：方式 A 浏览器一键同步书签（零 Cookie、零风控） */}
        <div className="cockpit-pane">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <Bookmark size={14} color="var(--teal)" />
                方式 A：浏览器一键剪藏同步（免拷 Cookie / 零风控）
              </h2>
            </div>
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
              已剪藏 帖 {cfg.clipStats.postsCount} / 选 {cfg.clipStats.watchlistCount} / 组 {cfg.clipStats.cubesCount} / 盘 {cfg.clipStats.quotesCount}
            </span>
          </div>

          <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 10, flex: 1 }}>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              拖到书签栏或复制脚本：在已登录的雪球个股页、大 V 长文、<code>ZH</code> 组合页或首页点击，直接用真实浏览器会话抓取并复制同步包。
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {bookmarklet && (
                <a
                  href={bookmarklet.bookmarkletUrl}
                  onClick={(e) => {
                    e.preventDefault();
                    onToast('请将该按钮直接拖到浏览器书签栏，或点右侧「复制书签脚本」手动新建书签', 'info');
                  }}
                  className="btn btn-sm"
                  style={{ cursor: 'grab', borderStyle: 'dashed', borderColor: 'var(--teal)', color: 'var(--teal)' }}
                  title="按住拖到浏览器书签栏即可使用"
                >
                  <Bookmark size={12} /> 拖拽：同步雪球到工作台
                </a>
              )}
              {bookmarklet && (
                <button
                  type="button"
                  className="cockpit-util-btn"
                  onClick={() => {
                    navigator.clipboard.writeText(bookmarklet.bookmarkletUrl);
                    onToast('已复制书签脚本 URL，在浏览器书签栏新建书签并粘贴到网址栏即可', 'success');
                  }}
                >
                  <Copy size={12} /> 复制书签脚本
                </button>
              )}
              <button type="button" className="btn btn-primary btn-sm" disabled={importingClip} onClick={handleReadClipboardAndImport}>
                {importingClip ? <Loader2 size={12} className="spin" /> : <ClipboardPaste size={12} />}
                <span>从剪贴板一键导入</span>
              </button>
            </div>

            <textarea
              className="input mono"
              rows={2}
              style={{ width: '100%', fontSize: 11, resize: 'vertical', padding: '6px 8px' }}
              placeholder="也可直接 Ctrl+V 粘贴书签复制的 JSON 同步包（或粘贴雪球长文纯文本），再点下方导入"
              value={clipText}
              onChange={(e) => setClipText(e.target.value)}
            />

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11.5 }}>
                <select
                  className="input"
                  style={{ width: 126, height: 26, fontSize: 11.5, padding: '1px 6px' }}
                  value={clipRoute}
                  onChange={(e) => setClipRoute(e.target.value as IntelRoute)}
                >
                  <option value="cognition">→ 行业认知库</option>
                  <option value="methodology">→ 方法论库</option>
                  <option value="both">→ 双轨提纯</option>
                  <option value="sentiment">→ 情绪参考</option>
                </select>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={clipAutoWatchlist}
                    onChange={(e) => setClipAutoWatchlist(e.target.checked)}
                  />
                  <span>含自选时自动合并</span>
                </label>
              </div>
              <div className="cockpit-action-group">
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={{ padding: '4px 9px', fontSize: 11.5, color: 'var(--navy)' }}
                  disabled={importingClip || !clipText.trim()}
                  onClick={() => handleImportClipText()}
                >
                  <Check size={11} /> 导入文本框
                </button>
                {(cfg.clipStats.postsCount > 0 || cfg.clipStats.watchlistCount > 0 || cfg.clipStats.cubesCount > 0 || cfg.clipStats.quotesCount > 0) && (
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--text-muted)' }}
                    onClick={async () => {
                      const r = await api.clearXueqiuClips();
                      setCfg(r.config);
                      onToast('已清空本地雪球剪藏缓存', 'info');
                    }}
                  >
                    清空剪藏
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Band 2: 五大雪球数据工作台分栏（支持收起保持上方纯净美观，展开后动态适应窗口高度） */}
      <section className="cockpit-sheet">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            padding: '0 14px',
            borderBottom: explorerExpanded ? '1px solid var(--border-strong)' : 'none',
          }}
        >
          <div className="seg-tabs" style={{ borderBottom: 'none' }}>
            <button type="button" className={`seg-tab ${explorerExpanded && innerTab === 'community' ? 'active' : ''}`} onClick={() => openExplorerTab('community')}>
              <Flame size={13} /> 1. 社区大 V / 热股榜 / 7×24 快讯
            </button>
            <button type="button" className={`seg-tab ${explorerExpanded && innerTab === 'cubes' ? 'active' : ''}`} onClick={() => openExplorerTab('cubes')}>
              <Briefcase size={13} /> 2. 雪球组合（ZH 持仓与调仓）
            </button>
            <button type="button" className={`seg-tab ${explorerExpanded && innerTab === 'watchlist' ? 'active' : ''}`} onClick={() => openExplorerTab('watchlist')}>
              <Layers size={13} /> 3. 个人自选分组同步
            </button>
            <button type="button" className={`seg-tab ${explorerExpanded && innerTab === 'quote_fund' ? 'active' : ''}`} onClick={() => openExplorerTab('quote_fund')}>
              <Activity size={13} /> 4-5. 盘前盘后 & 个股财务讨论快查
            </button>
          </div>

          <button
            type="button"
            className="cockpit-util-btn"
            style={{ fontSize: 11.5 }}
            onClick={() => setExplorerExpanded((v) => !v)}
          >
            {explorerExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            <span>{explorerExpanded ? '收起数据工作台' : '展开实时数据工作台'}</span>
          </button>
        </div>

        {/* Sub-view 1: 社区大 V / 热股榜 / 快讯 */}
        {explorerExpanded && innerTab === 'community' && (
          <div className="xq-explorer-body">
            {/* 大 V 与跟踪个股配置行 */}
            <div className="cockpit-split-2" style={{ border: 'none', borderBottom: '1px solid var(--border)' }}>
              <div className="cockpit-pane" style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: 12.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Users size={13} color="var(--navy)" /> 指定追踪大 V（自动进入情报提纯）
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <input
                    className="input mono"
                    style={{ width: 125, height: 28, fontSize: 11.5 }}
                    placeholder="雪球 UID（数字）"
                    value={newUid}
                    onChange={(e) => setNewUid(e.target.value)}
                  />
                  <input
                    className="input"
                    style={{ flex: 1, minWidth: 100, height: 28, fontSize: 11.5 }}
                    placeholder="昵称 / 备注"
                    value={newUName}
                    onChange={(e) => setNewUName(e.target.value)}
                  />
                  <select
                    className="input"
                    style={{ width: 108, height: 28, fontSize: 11.5 }}
                    value={newURoute}
                    onChange={(e) => setNewURoute(e.target.value as IntelRoute)}
                  >
                    <option value="cognition">认知库</option>
                    <option value="methodology">方法论</option>
                    <option value="both">双轨</option>
                    <option value="sentiment">情绪</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      const cleanUid = newUid.replace(/[^\d]/g, '');
                      if (!cleanUid) {
                        onToast('请填写数字 UID（打开大 V 主页网址 xueqiu.com/u/数字）', 'warning');
                        return;
                      }
                      const next = [
                        ...(cfg.followedUsers || []).filter((x) => x.uid !== cleanUid),
                        { uid: cleanUid, name: newUName.trim() || `UID_${cleanUid}`, enabled: true, route: newURoute },
                      ];
                      persistPatch({ followedUsers: next }, `已添加追踪大 V：${newUName.trim() || cleanUid}`);
                      setNewUid('');
                      setNewUName('');
                    }}
                  >
                    <Plus size={12} /> 添加
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {(cfg.followedUsers || []).length === 0 ? (
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>暂未添加指定大 V（默认仍会同步你的雪球关注流）。</div>
                  ) : (
                    cfg.followedUsers.map((u) => (
                      <div
                        key={u.uid}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '4px 0',
                          borderBottom: '1px solid var(--border)',
                          fontSize: 12,
                        }}
                      >
                        <span>
                          <strong>{u.name}</strong> <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>UID:{u.uid}</span>
                        </span>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{u.route}</span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ padding: 2 }}
                            onClick={() =>
                              persistPatch({ followedUsers: cfg.followedUsers.filter((x) => x.uid !== u.uid) })
                            }
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="cockpit-pane" style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: 12.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Search size={13} color="var(--teal)" /> 指定个股高赞讨论追踪（支持 A/港/美）
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="input mono"
                    style={{ flex: 1, height: 28, fontSize: 11.5 }}
                    placeholder="输入代码如 SH600519 / SZ300308 / NVDA / 00700"
                    value={newTrackSym}
                    onChange={(e) => setNewTrackSym(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newTrackSym.trim()) {
                        const next = Array.from(new Set([...(cfg.trackedStockSymbols || []), newTrackSym.trim().toUpperCase()]));
                        persistPatch({ trackedStockSymbols: next }, `已添加个股讨论追踪：${newTrackSym.trim().toUpperCase()}`);
                        setNewTrackSym('');
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      if (!newTrackSym.trim()) return;
                      const next = Array.from(new Set([...(cfg.trackedStockSymbols || []), newTrackSym.trim().toUpperCase()]));
                      persistPatch({ trackedStockSymbols: next }, `已添加个股讨论追踪：${newTrackSym.trim().toUpperCase()}`);
                      setNewTrackSym('');
                    }}
                  >
                    <Plus size={12} /> 追踪
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {(cfg.trackedStockSymbols || []).length === 0 ? (
                    <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>添加后，每次运行情报中枢将自动拉取这些标的的高赞深度讨论。</span>
                  ) : (
                    cfg.trackedStockSymbols.map((sym) => (
                      <span
                        key={sym}
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          padding: '2px 7px',
                          border: '1px solid var(--border-strong)',
                          fontSize: 11.5,
                        }}
                      >
                        <button
                          type="button"
                          style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--navy)', fontWeight: 700 }}
                          onClick={() => {
                            setInnerTab('quote_fund');
                            handleQueryProfile(sym);
                          }}
                        >
                          {sym}
                        </button>
                        <button
                          type="button"
                          style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-muted)' }}
                          onClick={() =>
                            persistPatch({ trackedStockSymbols: cfg.trackedStockSymbols.filter((x) => x !== sym) })
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* 下半部：雪球人气热股榜 | 雪球 7×24 快讯 */}
            <div className="cockpit-split-2" style={{ border: 'none' }}>
              <div className="cockpit-pane">
                <div className="cockpit-sheet-head">
                  <h3 className="cockpit-sheet-title">雪球人气热股榜</h3>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <div className="cockpit-action-group">
                      {(['all', 'cn', 'us', 'hk'] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="cockpit-seg-btn"
                          style={{
                            padding: '3px 7px',
                            fontSize: 11,
                            fontWeight: hotMarket === m ? 700 : 500,
                            color: hotMarket === m ? 'var(--navy)' : 'var(--text-secondary)',
                          }}
                          onClick={() => handleLoadHotStocks(m)}
                        >
                          {m === 'all' ? '全市场' : m === 'cn' ? 'A股' : m === 'us' ? '美股' : '港股'}
                        </button>
                      ))}
                    </div>
                    <button type="button" className="cockpit-util-btn" disabled={loadingHot} onClick={() => handleLoadHotStocks(hotMarket)}>
                      <RefreshCw size={11} className={loadingHot ? 'spin' : ''} /> 拉取
                    </button>
                  </div>
                </div>
                <div className="xq-scroll-panel">
                  {hotStocks.length === 0 ? (
                    <div className="xq-empty-cta">
                      <Flame size={18} color="var(--crimson)" />
                      <span>拉取雪球实时人气热股榜（全市场 / A股 / 美股 / 港股），支持一键加自选或直达全屏 K 线。</span>
                      <button type="button" className="btn btn-sm" disabled={loadingHot} onClick={() => handleLoadHotStocks(hotMarket)}>
                        {loadingHot ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} 立即拉取热股榜
                      </button>
                    </div>
                  ) : (
                    <table className="cockpit-table">
                      <thead>
                        <tr>
                          <th style={{ width: 34 }}>#</th>
                          <th>标的</th>
                          <th className="num-col">现价</th>
                          <th className="num-col">涨跌幅</th>
                          <th className="num-col">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {hotStocks.map((h) => (
                          <tr key={`${h.rank}_${h.xueqiuSymbol}`}>
                            <td className="mono num" style={{ color: h.rank <= 3 ? 'var(--crimson)' : 'var(--text-muted)', fontWeight: 700 }}>
                              {h.rank}
                            </td>
                            <td>
                              <strong style={{ fontSize: 12 }}>{h.name}</strong>{' '}
                              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{h.xueqiuSymbol}</span>
                            </td>
                            <td className="mono num num-col">{h.price != null ? h.price.toFixed(2) : '--'}</td>
                            <td className="mono num num-col" style={{ color: pctColor(h.pct), fontWeight: 700 }}>
                              {formatPct(h.pct)}
                            </td>
                            <td className="num-col" style={{ whiteSpace: 'nowrap' }}>
                              <div className="cockpit-action-group">
                                <button
                                  type="button"
                                  className="cockpit-seg-btn"
                                  style={{ padding: '2px 6px', fontSize: 11 }}
                                  onClick={() => handleAddSingleStockToWatchlist(h.secid, h.name, h.xueqiuSymbol)}
                                >
                                  +自选
                                </button>
                                <button
                                  type="button"
                                  className="cockpit-seg-btn"
                                  style={{ padding: '2px 6px', fontSize: 11, color: 'var(--navy)' }}
                                  onClick={() => {
                                    if (onOpenFullscreenStock && h.secid) onOpenFullscreenStock(h.secid);
                                    else {
                                      setInnerTab('quote_fund');
                                      handleQueryProfile(h.xueqiuSymbol);
                                    }
                                  }}
                                >
                                  研判
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              <div className="cockpit-pane">
                <div className="cockpit-sheet-head">
                  <h3 className="cockpit-sheet-title">雪球 7×24 快讯流</h3>
                  <button type="button" className="cockpit-util-btn" disabled={loadingFlash} onClick={handleLoadFlashNews}>
                    <RefreshCw size={11} className={loadingFlash ? 'spin' : ''} /> 拉取快讯
                  </button>
                </div>
                <div className="xq-scroll-panel">
                  {flashItems.length === 0 ? (
                    <div className="xq-empty-cta">
                      <Activity size={18} color="var(--teal)" />
                      <span>实时拉取雪球 7×24 市场快讯电报，辅助盘中催化与复盘交叉印证。</span>
                      <button type="button" className="btn btn-sm" disabled={loadingFlash} onClick={handleLoadFlashNews}>
                        {loadingFlash ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} 立即拉取快讯
                      </button>
                    </div>
                  ) : (
                    flashItems.map((f, idx) => (
                      <div
                        key={f.id}
                        style={{
                          padding: '8px 14px',
                          borderBottom: idx === flashItems.length - 1 ? 'none' : '1px solid var(--border)',
                          fontSize: 12,
                          lineHeight: 1.5,
                        }}
                      >
                        <div className="mono" style={{ fontSize: 10.5, color: f.mark ? 'var(--crimson)' : 'var(--text-muted)', marginBottom: 2 }}>
                          {f.publishedAt} {f.mark ? '· 重要' : ''}
                        </div>
                        <div style={{ color: 'var(--text)' }}>{f.content}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Sub-view 2: 雪球组合（ZH Cube） */}
        {explorerExpanded && innerTab === 'cubes' && (
          <div className="xq-explorer-body" style={{ padding: '14px 16px', gap: 14 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  className="input mono"
                  style={{ width: 140, height: 30, fontSize: 12 }}
                  placeholder="组合代码 ZH123456"
                  value={cubeQuery}
                  onChange={(e) => setCubeQuery(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleQueryCube()}
                />
                <button type="button" className="btn btn-primary btn-sm" disabled={loadingCube} onClick={() => handleQueryCube(cubeQuery, true)}>
                  {loadingCube ? <Loader2 size={12} className="spin" /> : <Search size={12} />} 查询持仓与调仓
                </button>
              </div>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  className="input mono"
                  style={{ width: 120, height: 28, fontSize: 11.5 }}
                  placeholder="常驻 ZH 代码"
                  value={newCubeSym}
                  onChange={(e) => setNewCubeSym(e.target.value)}
                />
                <input
                  className="input"
                  style={{ width: 130, height: 28, fontSize: 11.5 }}
                  placeholder="组合名称（可选）"
                  value={newCubeName}
                  onChange={(e) => setNewCubeName(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    const sym = newCubeSym.trim().toUpperCase();
                    const fullSym = sym.startsWith('ZH') ? sym : /^\d+$/.test(sym) ? `ZH${sym}` : '';
                    if (!fullSym) {
                      onToast('请输入有效组合代码，例如 ZH123456', 'warning');
                      return;
                    }
                    const next = [
                      ...(cfg.trackedCubes || []).filter((c) => c.symbol !== fullSym),
                      { symbol: fullSym, name: newCubeName.trim() || fullSym, enabled: true, route: 'cognition' as IntelRoute },
                    ];
                    persistPatch({ trackedCubes: next }, `已加入常驻跟踪组合：${fullSym}`);
                    setNewCubeSym('');
                    setNewCubeName('');
                  }}
                >
                  <Plus size={12} /> 加入常驻追踪
                </button>
              </div>
            </div>

            {(cfg.trackedCubes || []).length > 0 && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 }}>
                <span style={{ color: 'var(--text-muted)' }}>常驻组合：</span>
                {cfg.trackedCubes.map((c) => (
                  <span
                    key={c.symbol}
                    className="mono"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '2px 8px',
                      border: '1px solid var(--border-strong)',
                    }}
                  >
                    <button
                      type="button"
                      style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--navy)', fontWeight: 700 }}
                      onClick={() => handleQueryCube(c.symbol)}
                    >
                      {c.name} ({c.symbol})
                    </button>
                    <button
                      type="button"
                      style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-muted)' }}
                      onClick={() => persistPatch({ trackedCubes: cfg.trackedCubes.filter((x) => x.symbol !== c.symbol) })}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            {cubeData ? (
              <div className="cockpit-stack" style={{ gap: 12 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 10,
                    padding: '10px 12px',
                    border: '1px solid var(--border-strong)',
                    background: 'var(--bg-subtle)',
                  }}
                >
                  <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' }}>
                    <strong style={{ fontSize: 14 }}>{cubeData.name}</strong>
                    <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>{cubeData.symbol}</span>
                    <span className="mono" style={{ fontSize: 12.5 }}>净值 <b>{cubeData.netValue ?? '--'}</b></span>
                    <span className="mono" style={{ fontSize: 12.5, color: pctColor(cubeData.totalGain) }}>
                      总收益 <b>{formatPct(cubeData.totalGain)}</b>
                    </span>
                    <span className="mono" style={{ fontSize: 12, color: pctColor(cubeData.monthlyGain) }}>
                      月收益 {formatPct(cubeData.monthlyGain)}
                    </span>
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      关注 {formatFollowers(cubeData.followerCount)}
                    </span>
                  </div>
                  <a href={cubeData.url} target="_blank" rel="noreferrer" className="cockpit-link-btn" style={{ fontSize: 11.5 }}>
                    <ExternalLink size={11} /> 打开雪球组合页
                  </a>
                </div>

                <div className="cockpit-split-2">
                  <div className="cockpit-pane">
                    <div className="cockpit-sheet-head">
                      <h4 className="cockpit-sheet-title">最新持仓权重（{cubeData.holdings.length} 只）</h4>
                    </div>
                    <div style={{ width: '100%', overflowX: 'auto' }}>
                      <table className="cockpit-table">
                        <thead>
                          <tr>
                            <th>标的</th>
                            <th className="num-col">权重</th>
                            <th className="num-col">参考价</th>
                            <th className="num-col">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {cubeData.holdings.map((h) => (
                            <tr key={h.stockSymbol}>
                              <td>
                                <strong>{h.stockName}</strong>{' '}
                                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{h.stockSymbol}</span>
                              </td>
                              <td className="mono num num-col" style={{ fontWeight: 700 }}>{h.weight != null ? `${h.weight}%` : '--'}</td>
                              <td className="mono num num-col">{h.price ?? '--'}</td>
                              <td className="num-col">
                                <button
                                  type="button"
                                  className="cockpit-seg-btn"
                                  style={{ padding: '2px 6px', fontSize: 11 }}
                                  onClick={() => handleAddSingleStockToWatchlist(h.secid, h.stockName, h.stockSymbol)}
                                >
                                  +自选
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="cockpit-pane">
                    <div className="cockpit-sheet-head">
                      <h4 className="cockpit-sheet-title">历史调仓明细</h4>
                    </div>
                    <div style={{ maxHeight: 320, overflowY: 'auto' }}>
                      {cubeData.rebalancings.map((rb, idx) => (
                        <div
                          key={rb.id || idx}
                          style={{
                            padding: '8px 12px',
                            borderBottom: idx === cubeData.rebalancings.length - 1 ? 'none' : '1px solid var(--border)',
                            fontSize: 12,
                          }}
                        >
                          <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
                            {rb.createdAt || '--'} · {rb.status}
                          </div>
                          {rb.comment && <div style={{ color: 'var(--text-secondary)', marginBottom: 4 }}>{rb.comment}</div>}
                          {rb.changes.map((ch, cIdx) => (
                            <div key={cIdx} className="mono" style={{ fontSize: 11.5, display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                              <span>{ch.stockName} ({ch.stockSymbol})</span>
                              <span>
                                {ch.prevWeight ?? 0}% → <b>{ch.targetWeight ?? 0}%</b>
                                {ch.price != null ? ` @ ${ch.price}` : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                输入任意雪球 <code>ZH</code> 组合代码即可查看当前持仓权重与历史调仓逻辑，或加入常驻追踪让情报中枢自动跟踪其调仓。
              </div>
            )}
          </div>
        )}

        {/* Sub-view 3: 个人自选分组同步 */}
        {explorerExpanded && innerTab === 'watchlist' && (
          <div className="xq-explorer-body" style={{ padding: '14px 16px', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-primary btn-sm" disabled={loadingWl} onClick={handleLoadXueqiuWatchlist}>
                  {loadingWl ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} 拉取我的雪球自选股
                </button>
                {wlItems.length > 0 && (
                  <div className="cockpit-action-group">
                    {(['ALL', 'CN', 'US', 'HK'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="cockpit-seg-btn"
                        style={{
                          padding: '3px 8px',
                          fontSize: 11.5,
                          fontWeight: wlMarketFilter === m ? 700 : 500,
                          color: wlMarketFilter === m ? 'var(--navy)' : 'var(--text-secondary)',
                        }}
                        onClick={() => setWlMarketFilter(m)}
                      >
                        {m === 'ALL' ? `全部(${wlItems.length})` : m}
                      </button>
                    ))}
                  </div>
                )}
                {wlFromClip && <span style={{ fontSize: 11.5, color: 'var(--teal)' }}>数据来自浏览器一键剪藏</span>}
              </div>

              {wlItems.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={importingWl || selectedWlSecids.size === 0}
                  onClick={handleImportSelectedWatchlist}
                >
                  {importingWl ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                  <span>合并选中 {selectedWlSecids.size} 只到工作台自选</span>
                </button>
              )}
            </div>

            {wlItems.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.55 }}>
                点击「拉取我的雪球自选股」后可预览你在雪球维护的 A 股、港股与美股自选分组，并按需合并至工作台「跨市场自选监控台」（自动按代码去重，不覆盖已有自选）。
              </div>
            ) : (
              <div style={{ maxHeight: 360, overflowY: 'auto', border: '1px solid var(--border)' }}>
                <table className="cockpit-table">
                  <thead>
                    <tr>
                      <th style={{ width: 32 }}>
                        <input
                          type="checkbox"
                          checked={filteredWlItems.length > 0 && filteredWlItems.every((x) => selectedWlSecids.has(x.secid))}
                          onChange={(e) => {
                            setSelectedWlSecids((prev) => {
                              const next = new Set(prev);
                              for (const it of filteredWlItems) {
                                if (e.target.checked) next.add(it.secid);
                                else next.delete(it.secid);
                              }
                              return next;
                            });
                          }}
                        />
                      </th>
                      <th>市场</th>
                      <th>名称 / 代码</th>
                      <th>雪球分组</th>
                      <th>映射工作台 secid</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredWlItems.map((it) => (
                      <tr key={it.secid}>
                        <td>
                          <input
                            type="checkbox"
                            checked={selectedWlSecids.has(it.secid)}
                            onChange={(e) => {
                              setSelectedWlSecids((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(it.secid);
                                else next.delete(it.secid);
                                return next;
                              });
                            }}
                          />
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>{it.marketKind}</td>
                        <td>
                          <strong>{it.name}</strong>{' '}
                          <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{it.xueqiuSymbol}</span>
                        </td>
                        <td style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{it.group}</td>
                        <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{it.secid}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Sub-view 4 & 5: 跨市场补充行情（含美股盘前盘后）与个股财务讨论快查 */}
        {explorerExpanded && innerTab === 'quote_fund' && (
          <div className="xq-explorer-body" style={{ padding: '14px 16px', gap: 12 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                className="input mono"
                style={{ width: 220, height: 30, fontSize: 12 }}
                placeholder="输入代码：NVDA / AAPL / 00700 / SH600519"
                value={profileQuery}
                onChange={(e) => setProfileQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleQueryProfile()}
              />
              <button type="button" className="btn btn-primary btn-sm" disabled={loadingProfile} onClick={() => handleQueryProfile(profileQuery, true)}>
                {loadingProfile ? <Loader2 size={12} className="spin" /> : <Search size={12} />} 查询盘前盘后 & 财务讨论
              </button>
              <div className="cockpit-action-group">
                {['NVDA', 'AAPL', 'TSLA', '00700', 'SH600519'].map((sym) => (
                  <button
                    key={sym}
                    type="button"
                    className="cockpit-seg-btn mono"
                    style={{ padding: '3px 7px', fontSize: 11 }}
                    onClick={() => handleQueryProfile(sym)}
                  >
                    {sym}
                  </button>
                ))}
              </div>
            </div>

            {profileData?.notice && (
              <div style={{ fontSize: 12, color: 'var(--amber)', padding: '6px 10px', borderLeft: '2px solid var(--amber)', background: 'var(--bg-subtle)' }}>
                {profileData.notice}
              </div>
            )}

            {profileData?.quote && (
              <div className="cockpit-stack" style={{ gap: 12 }}>
                {/* 补充报价 + 盘前盘后 + 估值摘要条 */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))',
                    gap: 1,
                    background: 'var(--border)',
                    border: '1px solid var(--border-strong)',
                  }}
                >
                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {profileData.quote.name} ({profileData.quote.xueqiuSymbol}) · {profileData.quote.marketStatus || '报价'}
                    </div>
                    <div className="mono num" style={{ fontSize: 18, fontWeight: 700, color: pctColor(profileData.quote.pct), marginTop: 2 }}>
                      {profileData.quote.price ?? '--'} <span style={{ fontSize: 12.5 }}>{formatPct(profileData.quote.pct)}</span>
                    </div>
                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{profileData.quote.delayDesc}</div>
                  </div>

                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      美股盘前 / 盘后 / 夜盘 {profileData.quote.extendedLabel ? `(${profileData.quote.extendedLabel})` : ''}
                    </div>
                    {profileData.quote.extendedPrice != null ? (
                      <>
                        <div className="mono num" style={{ fontSize: 17, fontWeight: 700, color: pctColor(profileData.quote.extendedPct), marginTop: 2 }}>
                          {profileData.quote.extendedPrice} <span style={{ fontSize: 12.5 }}>{formatPct(profileData.quote.extendedPct)}</span>
                        </div>
                        <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          {profileData.quote.extendedTime || profileData.quote.marketStatus}
                        </div>
                      </>
                    ) : (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>当前非美股盘前盘后时段或该市场无盘后字段</div>
                    )}
                  </div>

                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>估值 PE(TTM) / PB / 股息率</div>
                    <div className="mono num" style={{ fontSize: 13.5, fontWeight: 700, marginTop: 4 }}>
                      {profileData.quote.peTtm ?? '--'}x / {profileData.quote.pb ?? '--'}x /{' '}
                      {profileData.quote.dividendYield != null ? `${profileData.quote.dividendYield}%` : '--'}
                    </div>
                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                      52周 {profileData.quote.low52w ?? '--'} – {profileData.quote.high52w ?? '--'}
                    </div>
                  </div>

                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>雪球关注人数</div>
                    <div className="mono num" style={{ fontSize: 17, fontWeight: 700, color: 'var(--navy)', marginTop: 2 }}>
                      {formatFollowers(profileData.quote.followers)}
                    </div>
                    <a href={profileData.xueqiuUrl} target="_blank" rel="noreferrer" className="cockpit-link-btn" style={{ fontSize: 11, marginTop: 2 }}>
                      <ExternalLink size={10} /> 雪球个股页
                    </a>
                  </div>
                </div>

                {/* 财务摘要表 */}
                {profileData.financials.length > 0 && (
                  <div style={{ border: '1px solid var(--border)', overflowX: 'auto' }}>
                    <table className="cockpit-table">
                      <thead>
                        <tr>
                          <th>报告期</th>
                          <th className="num-col">营收 / 同比</th>
                          <th className="num-col">归母净利 / 同比</th>
                          <th className="num-col">ROE</th>
                          <th className="num-col">毛利率</th>
                          <th className="num-col">净利率</th>
                          <th className="num-col">资产负债率</th>
                        </tr>
                      </thead>
                      <tbody>
                        {profileData.financials.map((row, idx) => (
                          <tr key={idx}>
                            <td className="mono" style={{ fontWeight: 600 }}>{row.reportName || '--'}</td>
                            <td className="mono num num-col">
                              {formatBigMoney(row.revenue)}{' '}
                              <span style={{ color: pctColor(row.revenueYoyPct) }}>({formatPct(row.revenueYoyPct)})</span>
                            </td>
                            <td className="mono num num-col">
                              {formatBigMoney(row.netProfit)}{' '}
                              <span style={{ color: pctColor(row.netProfitYoyPct) }}>({formatPct(row.netProfitYoyPct)})</span>
                            </td>
                            <td className="mono num num-col">{row.roePct != null ? `${row.roePct}%` : '--'}</td>
                            <td className="mono num num-col">{row.grossMarginPct != null ? `${row.grossMarginPct}%` : '--'}</td>
                            <td className="mono num num-col">{row.netMarginPct != null ? `${row.netMarginPct}%` : '--'}</td>
                            <td className="mono num num-col">{row.debtRatioPct != null ? `${row.debtRatioPct}%` : '--'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* 热门讨论 + 公告 */}
                {profileData.discussions.length > 0 && (
                  <div style={{ border: '1px solid var(--border)' }}>
                    <div className="cockpit-sheet-head">
                      <h4 className="cockpit-sheet-title">雪球热门高赞讨论（{profileData.discussions.length} 条）</h4>
                      {onSendPostsToIntel && (
                        <button
                          type="button"
                          className="cockpit-seg-btn"
                          style={{ padding: '3px 8px', fontSize: 11, color: 'var(--navy)' }}
                          onClick={() => {
                            const converted = profileData.discussions.slice(0, 6).map((p) => ({
                              itemKey: `xueqiu_manual:${p.id}`,
                              channel: 'xueqiu',
                              sourceName: `雪球讨论(${profileData.xueqiuSymbol})`,
                              sourceId: `xueqiu_${profileData.xueqiuSymbol}`,
                              route: 'cognition',
                              title: p.title,
                              author: p.author,
                              publishedAt: p.publishedAt,
                              date: p.date,
                              url: p.url,
                              tags: ['雪球讨论', profileData.xueqiuSymbol],
                              wordCount: p.wordCount,
                              content: p.content,
                            }));
                            onSendPostsToIntel(converted);
                          }}
                        >
                          <Sparkles size={11} /> 全部送入 AI 提纯
                        </button>
                      )}
                    </div>
                    <div style={{ maxHeight: 280, overflowY: 'auto' }}>
                      {profileData.discussions.map((p, idx) => (
                        <div
                          key={p.id}
                          style={{
                            padding: '8px 14px',
                            borderBottom: idx === profileData.discussions.length - 1 ? 'none' : '1px solid var(--border)',
                            fontSize: 12,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 3 }}>
                            <span>
                              <strong>{p.author}</strong>{' '}
                              <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                                {p.publishedAt} · 赞 {p.likeCount} · 评 {p.replyCount}
                              </span>
                            </span>
                            <a href={p.url} target="_blank" rel="noreferrer" className="cockpit-link-btn" style={{ fontSize: 11 }}>
                              <ExternalLink size={10} /> 原文
                            </a>
                          </div>
                          <div style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>{p.excerpt}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
