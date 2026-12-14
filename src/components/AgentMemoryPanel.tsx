import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Brain,
  Check,
  CheckCircle2,
  Copy,
  Edit3,
  FileText,
  History,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { useSlimeBotCore } from '../contexts/SlimeBotContext';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';
import type {
  AgentMemoryCategory,
  AgentMemoryEntry,
  AgentMemoryOverviewResponse,
  AgentMemoryTaskScope,
} from '../types';

const TASK_LABELS: Record<AgentMemoryTaskScope, string> = {
  all: '全部任务',
  premarket_brief: '盘前早报',
  daily_review: '日度复盘',
  judgment: '个股研判',
};

function TaskScopeSelect({ scope, onChange }: { scope: AgentMemoryTaskScope; onChange: (scope: AgentMemoryTaskScope) => void }) {
  return (
    <label style={{ display: 'grid', gap: 3 }}>
      <span>适用任务</span>
      <select className="input" value={scope} onChange={event => onChange(event.target.value as AgentMemoryTaskScope)}>
        {Object.entries(TASK_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
  );
}

interface AgentMemoryPanelProps {
  compact?: boolean;
  onToast?: (msg: string) => void;
  onMemoryMutated?: () => void;
}

const SOURCE_LABELS: Record<string, string> = {
  explicit_user: '显式指令',
  bot_tool: 'Bot 自编辑',
  auto_distill: '后台提炼',
  pre_compaction_flush: '压缩刷盘',
  manual_ui: '手动录入',
  external_sync: '外部桥接',
};

const CATEGORY_TONES: Record<AgentMemoryCategory, string> = {
  trading_style: 'badge-navy',
  risk_redline: 'badge-crimson',
  behavior_pattern: 'badge-amber',
  focus_radar: 'badge-emerald',
  interaction_pref: 'badge-muted',
};

const CATEGORY_LABELS_SHORT: Record<AgentMemoryCategory, string> = {
  trading_style: '交易风格',
  risk_redline: '风控红线',
  behavior_pattern: '行为错因',
  focus_radar: '近期关注',
  interaction_pref: '交互偏好',
};

const MEMORY_ENGINE_LABELS: Record<string, string> = {
  sqlite_fts5: '全文索引',
  js_bm25: '词频检索',
  js_bm25_fallback: '词频检索',
};

function formatMemoryEngineLabel(engine: string): string {
  return MEMORY_ENGINE_LABELS[engine] || sanitizeDisplayText(engine);
}

export const AgentMemoryPanel: React.FC<AgentMemoryPanelProps> = ({
  compact = false,
  onToast,
  onMemoryMutated,
}) => {
  const { t } = useI18n();
  const { workspaceEpoch, provider, loadState } = useSlimeBotCore();

  const [overview, setOverview] = useState<AgentMemoryOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<'all' | AgentMemoryCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<AgentMemoryEntry[] | null>(null);
  const [searchEngine, setSearchEngine] = useState<string>('');
  const [searching, setSearching] = useState(false);
  const [showSuperseded, setShowSuperseded] = useState(false);

  // 新增记忆表单
  const [composerOpen, setComposerOpen] = useState(false);
  const [newCategory, setNewCategory] = useState<AgentMemoryCategory>('trading_style');
  const [newContent, setNewContent] = useState('');
  const [newScope, setNewScope] = useState<AgentMemoryTaskScope>('all');
  const [newPinned, setNewPinned] = useState(false);
  const [savingNew, setSavingNew] = useState(false);

  // 内联编辑
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [editScope, setEditScope] = useState<AgentMemoryTaskScope>('all');
  const [busyId, setBusyId] = useState<string | null>(null);

  // 立即整理对话 & MEMORY.md 预览
  const [consolidating, setConsolidating] = useState(false);
  const [mdPreview, setMdPreview] = useState<string | null>(null);
  const [loadingMd, setLoadingMd] = useState(false);

  const notify = useCallback(
    (msg: string) => {
      onToast?.(sanitizeDisplayText(msg));
    },
    [onToast]
  );

  const fetchOverview = useCallback(async (forceProfile = false) => {
    setLoading(true);
    try {
      const res = await api.getMemoryOverview(forceProfile);
      setOverview(res);
    } catch (err: any) {
      notify(`加载记忆总览失败：${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    setSearchQuery('');
    setSearchResults(null);
    fetchOverview(false);
  }, [fetchOverview, workspaceEpoch]);

  const handleAfterMutate = useCallback(async () => {
    await fetchOverview(false);
    await loadState();
    onMemoryMutated?.();
  }, [fetchOverview, loadState, onMemoryMutated]);

  const handleSearch = useCallback(
    async (qOverride?: string, catOverride?: 'all' | AgentMemoryCategory) => {
      const q = (qOverride ?? searchQuery).trim();
      const cat = catOverride ?? categoryFilter;
      if (!q) {
        setSearchResults(null);
        setSearchEngine('');
        return;
      }
      setSearching(true);
      try {
        const res = await api.searchMemories({
          q,
          category: cat,
          includeSuperseded: showSuperseded,
          includePending: false,
          limit: 30,
        });
        setSearchResults(res.results || []);
        setSearchEngine(res.engine || '');
      } catch (err: any) {
        notify(`记忆检索失败：${err.message}`);
      } finally {
        setSearching(false);
      }
    },
    [searchQuery, categoryFilter, showSuperseded, notify]
  );

  const handleCreateEntry = async () => {
    const clean = newContent.trim();
    if (!clean) return;
    setSavingNew(true);
    try {
      await api.createMemoryEntry({
        category: newCategory,
        content: clean,
        pinned: newPinned,
        source: 'manual_ui',
        taskScope: newScope,
        operationId: crypto.randomUUID(),
      });
      setNewContent('');
      setNewPinned(false);
      setNewScope('all');
      setComposerOpen(false);
      notify(t('已写入长期投研记忆并同步全文检索索引', 'Memory saved and indexed'));
      await handleAfterMutate();
    } catch (err: any) {
      notify(`保存记忆失败：${err.message}`);
    } finally {
      setSavingNew(false);
    }
  };

  const handleApprovePending = async (entry: AgentMemoryEntry, approve: boolean) => {
    setBusyId(entry.id);
    try {
      await api.updateMemoryEntry(entry.id, { action: approve ? 'approve' : 'reject', expectedRevision: entry.revision });
      notify(approve ? '记忆已生效' : '已驳回记忆候选');
      await handleAfterMutate();
    } catch (err: any) {
      notify(`操作失败：${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePin = async (entry: AgentMemoryEntry) => {
    setBusyId(entry.id);
    try {
      await api.updateMemoryEntry(entry.id, { pinned: !entry.pinned, expectedRevision: entry.revision });
      notify(!entry.pinned ? '已置顶（免疫时间衰减，优先注入 Prompt）' : '已取消置顶');
      await handleAfterMutate();
    } catch (err: any) {
      notify(`更新失败：${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async (entry: AgentMemoryEntry) => {
    const clean = editDraft.trim();
    if (!clean || clean === entry.content && editScope === (entry.taskScope || 'all')) {
      setEditingId(null);
      return;
    }
    setBusyId(entry.id);
    try {
      await api.updateMemoryEntry(entry.id, { content: clean, taskScope: editScope, expectedRevision: entry.revision });
      setEditingId(null);
      notify('已更新记忆内容');
      await handleAfterMutate();
    } catch (err: any) {
      notify(`修改失败：${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (entry: AgentMemoryEntry) => {
    setBusyId(entry.id);
    try {
      await api.deleteMemoryEntry(entry.id, false);
      notify('已遗忘该记忆条目');
      if (searchResults) {
        setSearchResults((prev) => (prev ? prev.filter((x) => x.id !== entry.id) : null));
      }
      await handleAfterMutate();
    } catch (err: any) {
      notify(`删除失败：${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleConsolidateNow = async () => {
    setConsolidating(true);
    try {
      const res = await api.consolidateMemories({ provider, forceLlm: true });
      const committedCount = res.committed?.length || 0;
      const pendingCount = res.pendingProposals?.length || 0;
      if (committedCount === 0 && pendingCount === 0) {
        notify('已扫描当前对话：暂未发现新的稳定个人偏好或红线');
      } else {
        notify(
          `整理完成：自动生效 ${committedCount} 条${pendingCount > 0 ? `，新增 ${pendingCount} 条风控红线待审批` : ''}`
        );
      }
      await handleAfterMutate();
    } catch (err: any) {
      notify(`整理对话记忆失败：${err.message}`);
    } finally {
      setConsolidating(false);
    }
  };

  const handleOpenMarkdown = async () => {
    setLoadingMd(true);
    try {
      const res = await api.getMemoryMarkdown();
      setMdPreview(res.markdown || '');
    } catch (err: any) {
      notify(`读取 MEMORY.md 失败：${err.message}`);
    } finally {
      setLoadingMd(false);
    }
  };

  const visibleEntries = useMemo(() => {
    if (searchResults !== null) return searchResults;
    const active = overview?.activeEntries || [];
    const base = showSuperseded ? [...active, ...(overview?.supersededEntries || [])] : active;
    if (categoryFilter === 'all') return base;
    return base.filter((e) => e.category === categoryFilter);
  }, [overview, searchResults, showSuperseded, categoryFilter]);

  const profile = overview?.behavioralProfile;
  const pendingList = overview?.pendingEntries || [];
  const stats = overview?.stats;

  return (
    <div
      style={{
        flex: 1,
        overflowY: 'auto',
        padding: compact ? '9px 12px' : 12,
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? 8 : 10,
        position: 'relative',
      }}
    >
      {/* 1. 零幻觉实盘行为硬事实画像 */}
      <div
        style={{
          padding: compact ? '7px 9px' : '9px 10px',
          borderRadius: 8,
          background: 'linear-gradient(135deg, rgba(24,49,83,0.06), rgba(14,165,233,0.08))',
          border: '1px solid var(--border)',
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <div style={{ fontSize: 11.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5 }}>
            <Brain size={13} color="#0284c7" />
            <span>{t('实盘行为画像（零幻觉实时统计）', 'Behavioral Hard-Fact Profile')}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {overview?.health && (
              <span
                className="badge badge-muted mono"
                style={{ fontSize: 9.5, padding: '0 5px' }}
                title={overview.health.sqliteAvailable ? '本地检索内核：本地全文索引' : '本地检索内核：轻量词频检索'}
              >
                {overview.health.sqliteAvailable ? '全文索引' : '词频检索'}
              </span>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: '1px 5px', height: 20, fontSize: 10.5 }}
              disabled={loading}
              onClick={() => fetchOverview(true)}
              title="重新聚合交易账本、自选与复盘趋势"
            >
              <RefreshCw size={11} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        {profile?.hasHardStats ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, lineHeight: 1.45 }}>
            {profile.tradeSummary.available && (
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="badge badge-navy" style={{ fontSize: 10 }}>
                  实盘 {profile.tradeSummary.totalTrades} 笔 / 平仓 {profile.tradeSummary.closedCount}
                </span>
                {profile.tradeSummary.winRatePct != null && (
                  <span className="badge badge-emerald" style={{ fontSize: 10 }}>
                    胜率 {profile.tradeSummary.winRatePct}%
                  </span>
                )}
                {profile.tradeSummary.avgR != null && (
                  <span className="badge badge-muted" style={{ fontSize: 10 }}>
                    均R {profile.tradeSummary.avgR}
                  </span>
                )}
                {profile.tradeSummary.stopCoveragePct != null && (
                  <span className="badge badge-muted" style={{ fontSize: 10 }}>
                    硬止损覆盖 {profile.tradeSummary.stopCoveragePct}%
                  </span>
                )}
              </div>
            )}

            {profile.tradeSummary.topCards.length > 0 && (
              <div style={{ color: 'var(--text-secondary)' }}>
                <strong>高频卡：</strong>
                {profile.tradeSummary.topCards
                  .map((c) => `卡${c.cardId}(${c.winRatePct}%/${c.count}笔)`)
                  .join(' · ')}
              </div>
            )}

            {profile.tradeSummary.topMistakes.length > 0 && (
              <div style={{ color: 'var(--crimson)' }}>
                <strong>坏习惯错因：</strong>
                {profile.tradeSummary.topMistakes
                  .map((m) => `${m.tag}(${m.count}次${m.lossByCurrencyText ? ` ${m.lossByCurrencyText}` : ''})`)
                  .join(' · ')}
              </div>
            )}

            {profile.watchlistFocus.totalCount > 0 && (
              <div style={{ color: 'var(--text-muted)' }}>
                <strong>自选聚焦 ({profile.watchlistFocus.totalCount})：</strong>
                {profile.watchlistFocus.topGroups.map((g) => `${g.name}(${g.count})`).join('、')}
              </div>
            )}
          </div>
        ) : (
          <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45 }}>
            当前空间暂无交易账本或自选统计；录入实盘记录后，此处将自动聚合胜率、高胜率卡片与坏习惯错因（0 LLM Token）。
          </div>
        )}
      </div>

      {/* 2. 待审批风控红线提案（分级防污染审批门） */}
      {pendingList.length > 0 && (
        <div
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            background: 'rgba(245, 158, 11, 0.12)',
            border: '1.5px solid #f59e0b',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ fontSize: 11.5, fontWeight: 700, color: '#b45309', display: 'flex', alignItems: 'center', gap: 5 }}>
            <AlertTriangle size={13} />
            <span>待确认记忆 ({pendingList.length})</span>
          </div>
          {pendingList.map((item) => (
            <div
              key={item.id}
              style={{
                padding: '6px 8px',
                borderRadius: 6,
                background: 'var(--bg-card)',
                border: '1px solid rgba(245, 158, 11, 0.45)',
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>{item.content}</div>
              {item.replacementPreview && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                替换 {item.replacementPreview.content}
                {item.replacementPreview.stale && <div role="status">旧条目已有变化，请重新发起替换。</div>}
              </div>}
              {item.evidenceExcerpt && (
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>来源摘录：{item.evidenceExcerpt}</div>
              )}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ fontSize: 10.5, padding: '2px 8px', height: 22 }}
                  disabled={busyId === item.id || item.replacementPreview?.stale}
                  onClick={() => handleApprovePending(item, true)}
                >
                  <CheckCircle2 size={11} /> 批准生效
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: 10.5, padding: '2px 8px', height: 22, color: 'var(--crimson)' }}
                  disabled={busyId === item.id}
                  onClick={() => handleApprovePending(item, false)}
                >
                  <X size={11} /> 驳回
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 3. 搜索 + 类别筛选 + 手动记一条 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', gap: 5 }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <input
              className="input"
              style={{ width: '100%', fontSize: 11.5, paddingLeft: 26, height: 28 }}
              value={searchQuery}
              onChange={(e) => {
                const val = e.target.value;
                setSearchQuery(val);
                if (!val.trim()) {
                  setSearchResults(null);
                  setSearchEngine('');
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSearch();
              }}
              placeholder={t('检索个人记忆（支持金融同义词，如 光模块 / 乖离 / 仓位）', 'Search memories...')}
            />
            <Search
              size={12}
              style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }}
            />
          </div>
          <button
            type="button"
            className="btn btn-sm"
            style={{ height: 28, fontSize: 11, padding: '0 8px' }}
            disabled={searching}
            onClick={() => handleSearch()}
          >
            {searching ? '...' : '搜'}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${composerOpen ? 'btn-primary' : ''}`}
            style={{ height: 28, fontSize: 11, padding: '0 8px' }}
            onClick={() => setComposerOpen((v) => !v)}
          >
            <Plus size={12} /> 记一条
          </button>
        </div>

        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className={`btn btn-sm ${categoryFilter === 'all' ? 'btn-primary' : 'btn-ghost'}`}
            style={{ fontSize: 10.5, padding: '1px 7px', height: 22 }}
            onClick={() => {
              setCategoryFilter('all');
              if (searchQuery.trim()) handleSearch(searchQuery, 'all');
            }}
          >
            全部 ({stats?.activeCount ?? 0})
          </button>
          {(Object.keys(CATEGORY_LABELS_SHORT) as AgentMemoryCategory[]).map((cid) => (
            <button
              key={cid}
              type="button"
              className={`btn btn-sm ${categoryFilter === cid ? 'btn-primary' : 'btn-ghost'}`}
              style={{ fontSize: 10.5, padding: '1px 7px', height: 22 }}
              onClick={() => {
                setCategoryFilter(cid);
                if (searchQuery.trim()) handleSearch(searchQuery, cid);
              }}
            >
              {CATEGORY_LABELS_SHORT[cid]} ({stats?.byCategoryCounts?.[cid] ?? 0})
            </button>
          ))}
          {(stats?.supersededCount || 0) > 0 && (
            <label
              style={{
                marginLeft: 'auto',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 10.5,
                color: 'var(--text-muted)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={showSuperseded}
                onChange={(e) => setShowSuperseded(e.target.checked)}
              />
              <History size={11} /> 历史演化 ({stats?.supersededCount})
            </label>
          )}
        </div>
      </div>

      {/* 手动录入记忆折叠区 */}
      {composerOpen && (
        <div
          className="card"
          style={{
            padding: 9,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            border: '1px solid #38bdf8',
          }}
        >
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              className="input"
              style={{ fontSize: 11.5, height: 26, flex: 1, minWidth: 130 }}
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value as AgentMemoryCategory)}
            >
              <option value="trading_style">交易风格与模式偏好</option>
              <option value="risk_redline">风控红线与仓位纪律</option>
              <option value="behavior_pattern">实盘错因与心魔规律</option>
              <option value="focus_radar">近期关注主线与赛道（21天衰减）</option>
              <option value="interaction_pref">表达风格与交互偏好</option>
            </select>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, cursor: 'pointer' }}>
              <input type="checkbox" checked={newPinned} onChange={(e) => setNewPinned(e.target.checked)} />
              <span>置顶常驻</span>
            </label>
          </div>
          <TaskScopeSelect scope={newScope} onChange={setNewScope} />
          <textarea
            className="input"
            rows={2}
            style={{ fontSize: 11.5, resize: 'vertical' }}
            placeholder="例如：绝不在 MA5 乖离率超过 8% 时追高开仓，单票仓位上限 20%。"
            value={newContent}
            onChange={(e) => setNewContent(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button type="button" className="btn btn-ghost btn-sm" style={{ fontSize: 11 }} onClick={() => setComposerOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ fontSize: 11 }}
              disabled={savingNew || !newContent.trim()}
              onClick={handleCreateEntry}
            >
              <Check size={12} /> {savingNew ? '保存中...' : '确认记住'}
            </button>
          </div>
        </div>
      )}

      {/* 4. 记忆条目列表 */}
      {searchResults !== null && (
        <div style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>
            检索「{searchQuery}」命中 {searchResults.length} 条 {searchEngine ? `(${formatMemoryEngineLabel(searchEngine)})` : ''}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ fontSize: 10.5, padding: '0 6px', height: 20 }}
            onClick={() => {
              setSearchQuery('');
              setSearchResults(null);
              setSearchEngine('');
            }}
          >
            清除筛选
          </button>
        </div>
      )}

      {visibleEntries.length === 0 ? (
        <div
          style={{
            padding: compact ? '14px 8px' : '22px 12px',
            textAlign: 'center',
            fontSize: 11.5,
            color: 'var(--text-muted)',
            lineHeight: 1.6,
            borderRadius: 8,
            border: '1px dashed var(--border)',
          }}
        >
          {searchResults !== null
            ? '未命中匹配的长期记忆。'
            : '当前空间尚未沉淀个人长期记忆。你可以点上方「记一条」，或在对话中直接说「记住我偏好趋势低吸、单票绝不超 20%」。'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {visibleEntries.map((item) => {
            const isSuperseded = item.status === 'superseded';
            const isEditing = editingId === item.id;
            return (
              <div
                key={item.id}
                style={{
                  padding: compact ? '6px 8px' : '8px 9px',
                  borderRadius: 8,
                  border: item.pinned
                    ? '1px solid #0284c7'
                    : isSuperseded
                    ? '1px dashed var(--border)'
                    : '1px solid var(--border)',
                  background: isSuperseded ? 'var(--bg-subtle)' : 'var(--bg-card)',
                  opacity: isSuperseded ? 0.72 : 1,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                    <span className={`badge ${CATEGORY_TONES[item.category] || 'badge-muted'}`} style={{ fontSize: 9.5, padding: '0 5px' }}>
                      {CATEGORY_LABELS_SHORT[item.category] || item.category}
                    </span>
                    {item.pinned && (
                      <span className="badge badge-navy" style={{ fontSize: 9.5, padding: '0 5px' }}>
                        置顶
                      </span>
                    )}
                    {isSuperseded && (
                      <span className="badge badge-muted" style={{ fontSize: 9.5, padding: '0 5px' }}>
                        已替代
                      </span>
                    )}
                    <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                      {SOURCE_LABELS[item.source] || item.source}
                    </span>
                    <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                      {TASK_LABELS[item.taskScope || 'all']}
                    </span>
                    {item.category === 'focus_radar' && !item.pinned && (
                      <span style={{ fontSize: 9.5, color: 'var(--text-muted)' }}>
                        · {item.decayFactor != null ? `热度 ${Math.round(item.decayFactor * 100)}%` : '21d半衰期'}
                      </span>
                    )}
                  </div>
                  {!isSuperseded && (
                    <div style={{ display: 'flex', gap: 2 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: 3, height: 22, color: item.pinned ? '#0284c7' : 'var(--text-muted)' }}
                        disabled={busyId === item.id}
                        onClick={() => handleTogglePin(item)}
                        title={item.pinned ? '取消置顶' : '置顶常驻（不衰减）'}
                      >
                        <Pin size={11} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: 3, height: 22 }}
                        disabled={busyId === item.id}
                        onClick={() => {
                          setEditingId(item.id);
                          setEditDraft(item.content);
                          setEditScope(item.taskScope || 'all');
                        }}
                        title="编辑内容"
                      >
                        <Edit3 size={11} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: 3, height: 22, color: 'var(--crimson)' }}
                        disabled={busyId === item.id}
                        onClick={() => handleDelete(item)}
                        title="遗忘此记忆"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  )}
                </div>

                {isEditing ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <textarea
                      className="input"
                      rows={2}
                      style={{ fontSize: 11.5 }}
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                    />
                    <TaskScopeSelect scope={editScope} onChange={setEditScope} />
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ fontSize: 10.5, height: 22 }}
                        onClick={() => setEditingId(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        style={{ fontSize: 10.5, height: 22 }}
                        disabled={busyId === item.id || !editDraft.trim()}
                        onClick={() => handleSaveEdit(item)}
                      >
                        保存
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      fontSize: 12,
                      lineHeight: 1.5,
                      color: 'var(--text)',
                      textDecoration: isSuperseded ? 'line-through' : 'none',
                    }}
                  >
                    {item.content}
                  </div>
                )}

                <div style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                  <span>生效：{item.validFrom?.slice(0, 10) || '-'}</span>
                  {item.knownFrom && <span>记录：{item.knownFrom.slice(0, 10)}{item.revision ? ` · 第 ${item.revision} 版` : ''}</span>}
                  {isSuperseded && item.supersedeReason && (
                    <span>替代原因：{item.supersedeReason}</span>
                  )}
                </div>
                {item.evidenceExcerpt && !isSuperseded && <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                  来源摘录 {item.evidenceExcerpt}
                </div>}
              </div>
            );
          })}
        </div>
      )}

      {/* 5. 底部快捷运维栏 */}
      <div
        style={{
          marginTop: 'auto',
          paddingTop: 6,
          borderTop: '1px solid var(--border)',
          display: 'flex',
          gap: 6,
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <button
          type="button"
          className="btn btn-sm"
          style={{ fontSize: 11, height: 26 }}
          disabled={consolidating}
          onClick={handleConsolidateNow}
          title="扫描当前对话历史，提取稳定的交易偏好与红线（风控红线会先进入待确认区）"
        >
          <Sparkles size={11} color="#0284c7" />
          {consolidating ? '整理中...' : '立即整理对话记忆'}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ fontSize: 11, height: 26 }}
          disabled={loadingMd}
          onClick={handleOpenMarkdown}
          title="查看人类可读、可审计的 agent-memory-core.md 真源文件"
        >
          <FileText size={11} /> {loadingMd ? '读取中...' : '预览 MEMORY.md'}
        </button>
      </div>

      {/* MEMORY.md 真源只读预览浮层 */}
      {mdPreview !== null && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            zIndex: 1200,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
          onClick={() => setMdPreview(null)}
        >
          <div
            className="card"
            style={{
              width: 'min(680px, 94vw)',
              maxHeight: '82vh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              background: 'var(--bg-card)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: '10px 14px',
                borderBottom: '1px solid var(--border)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <strong style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                <FileText size={14} color="#0284c7" /> agent-memory-core.md（人类可读真源）
              </strong>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ fontSize: 11 }}
                  onClick={() => {
                    navigator.clipboard?.writeText(mdPreview);
                    notify('已复制 MEMORY.md 全文到剪贴板');
                  }}
                >
                  <Copy size={11} /> 复制
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMdPreview(null)}>
                  <X size={14} />
                </button>
              </div>
            </div>
            <pre
              className="mono"
              style={{
                flex: 1,
                margin: 0,
                padding: 14,
                overflowY: 'auto',
                fontSize: 11.5,
                lineHeight: 1.6,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                background: 'var(--bg-subtle)',
              }}
            >
              {mdPreview}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
