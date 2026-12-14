import React from 'react';
import {
  ExternalLink,
  FolderPlus,
  Globe,
  Loader2,
  MessageSquareText,
  Play,
  Plus,
  Rss,
  Save,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type {
  IntelHubConfig,
  IntelHubOverviewResponse,
  IntelRoute,
  IntelZsxqGroupConfig,
} from '../../types';
import { IS_PERSONAL_COMPANION_ENABLED } from './intelHubHelpers';

export interface IntelSourcesPanelProps {
  overview: IntelHubOverviewResponse;
  cfg: IntelHubConfig;
  displayedZsxqGroups: IntelZsxqGroupConfig[];
  saving: boolean;
  probingZsxq: boolean;
  zsxqProbeMsg: string;
  wechatDirInput: string;
  onChangeWechatDirInput: (val: string) => void;
  syncingWechat: boolean;
  launchingWechatUi: boolean;
  newFolderName: string;
  onChangeNewFolderName: (val: string) => void;
  newFolderPath: string;
  onChangeNewFolderPath: (val: string) => void;
  newFolderKeyword: string;
  onChangeNewFolderKeyword: (val: string) => void;
  newFolderRoute: IntelRoute;
  onChangeNewFolderRoute: (r: IntelRoute) => void;
  newRssName: string;
  onChangeNewRssName: (val: string) => void;
  newRssUrl: string;
  onChangeNewRssUrl: (val: string) => void;
  onPersistConfig: (patch: Partial<IntelHubConfig>, toastMsg?: string) => void;
  onProbeZsxq: () => void;
  onToggleZsxqGroup: (group: IntelZsxqGroupConfig, patch: Partial<IntelZsxqGroupConfig>) => void;
  onWechatAccountUpdate: (bookId: string, patch: { enabled?: boolean; route?: IntelRoute }) => void;
  onWechatSyncNow: (bookId?: string) => void;
  onLaunchWechatUi: () => void;
  onAddLocalFolder: () => void;
  onAddRss: (preset?: { id: string; name: string; url: string; route: IntelRoute }) => void;
  onAddRssBatch?: (presets: Array<{ id: string; name: string; url: string; route: IntelRoute }>) => void;
  isReplaying: boolean;
  asOfDate: string | null;
}

export const IntelSourcesPanel: React.FC<IntelSourcesPanelProps> = ({
  overview,
  cfg,
  displayedZsxqGroups,
  saving,
  probingZsxq,
  zsxqProbeMsg,
  wechatDirInput,
  onChangeWechatDirInput,
  syncingWechat,
  launchingWechatUi,
  newFolderName,
  onChangeNewFolderName,
  newFolderPath,
  onChangeNewFolderPath,
  newFolderKeyword,
  onChangeNewFolderKeyword,
  newFolderRoute,
  onChangeNewFolderRoute,
  newRssName,
  onChangeNewRssName,
  newRssUrl,
  onChangeNewRssUrl,
  onPersistConfig,
  onProbeZsxq,
  onToggleZsxqGroup,
  onWechatAccountUpdate,
  onWechatSyncNow,
  onLaunchWechatUi,
  onAddLocalFolder,
  onAddRss,
  onAddRssBatch,
  isReplaying,
  asOfDate,
}) => {
  const { t } = useI18n();

  return (
    <div className="cockpit-stack" style={{ gap: 16 }}>
      {isReplaying && asOfDate && (
        <ReplayMuteNotice
          moduleName={t('信源接入与实时探测', 'Source Connectors & Live Probing')}
          supportLevel="live_only_muted"
          reason={t(
            `历史回溯态（${asOfDate}）下实时信源探测与增量同步入口已静默；仍可查看已配置的三轨路由规则。`,
            `Live source probing and incremental sync are muted during historical replay (${asOfDate}). Existing routing rules remain visible.`
          )}
        />
      )}

      {/* Band 1: 知识星球 | 本地配套清洗归档（按 edition 合规门控） */}
      <section className="cockpit-split-2">
        {/* 1. 知识星球 */}
        <div className="cockpit-pane">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <Globe size={14} color="var(--navy)" />
                {t('通道 1 · 知识星球（zsxq-cli）', 'Channel 1 · ZSXQ (zsxq-cli)')}
              </h2>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={cfg.zsxq.enabled}
                onChange={(e) => onPersistConfig({ zsxq: { ...cfg.zsxq, enabled: e.target.checked } })}
              />
              <span>{t('启用', 'Enabled')}</span>
            </label>
          </div>

          <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.45 }}>
              {t('自动探测本机已登录的 ', 'Auto-discover subscribed groups via local authenticated ')}
              <code>zsxq-cli</code>
              {t(' 账号下全部星球并测试 Skill 权限。', ' and verify Skill read permissions.')}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={probingZsxq || isReplaying}
                onClick={onProbeZsxq}
              >
                {probingZsxq ? <Loader2 size={12} className="spin" /> : <Search size={12} />}
                <span>
                  {probingZsxq
                    ? t('正在探测星球权限...', 'Probing ZSXQ groups...')
                    : t('自动探测我的知识星球与权限', 'Auto-Probe My ZSXQ Groups')}
                </span>
              </button>
            </div>
            {zsxqProbeMsg && (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', paddingTop: 4, borderTop: '1px dashed var(--border)' }}>
                {zsxqProbeMsg}
              </div>
            )}
          </div>

          {displayedZsxqGroups.length === 0 ? (
            <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              {t('尚未探测或配置星球。请先点击上方「自动探测」；如未安装 CLI，可运行：', 'No groups detected yet. Click Auto-Probe above, or install & authenticate CLI first:')}
              <div className="mono" style={{ marginTop: 4, fontSize: 11.5, color: 'var(--text-secondary)' }}>
                npm i -g zsxq-cli &amp;&amp; zsxq-cli auth login
              </div>
            </div>
          ) : (
            <div style={{ maxHeight: 330, overflowY: 'auto' }}>
              {displayedZsxqGroups.map((g, idx) => {
                const locked = g.readable === false;
                return (
                  <div
                    key={g.groupId}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      padding: '8px 16px',
                      borderBottom: idx === displayedZsxqGroups.length - 1 ? 'none' : '1px solid var(--border)',
                      opacity: locked ? 0.58 : 1,
                    }}
                  >
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, cursor: locked ? 'not-allowed' : 'pointer' }}>
                      <input
                        type="checkbox"
                        disabled={locked}
                        checked={Boolean(g.enabled) && !locked}
                        onChange={(e) => onToggleZsxqGroup(g, { enabled: e.target.checked })}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 12.5, display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' }}>
                          <span>{g.name}</span>
                          {g.readable === true && (
                            <span className="cockpit-status cockpit-status-emerald" style={{ fontSize: 11 }}>
                              <span className="cockpit-dot cockpit-dot-emerald" />
                              {t('已通接口', 'API Ready')}
                            </span>
                          )}
                          {locked && (
                            <span className="cockpit-status cockpit-status-muted" style={{ fontSize: 11 }}>
                              <span className="cockpit-dot cockpit-dot-muted" />
                              {t('未开Skill权限', 'No Skill Access')}
                            </span>
                          )}
                        </div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                          ID: {g.groupId}
                          {g.memberCount ? t(` · ${g.memberCount}人`, ` · ${g.memberCount} members`) : ''}
                          {g.latestDate ? t(` · 最新 ${g.latestDate}`, ` · Latest ${g.latestDate}`) : ''}
                        </div>
                      </div>
                    </label>
                    {!locked && (
                      <select
                        className="input"
                        style={{ width: 142, height: 28, padding: '2px 6px', fontSize: 11.5 }}
                        value={g.route}
                        onChange={(e) => onToggleZsxqGroup(g, { route: e.target.value as IntelRoute })}
                      >
                        <option value="cognition">{t('→ 行业认知库', '→ Cognition')}</option>
                        <option value="methodology">{t('→ 方法论库', '→ Methodology')}</option>
                        <option value="both">{t('→ 双轨提纯', '→ Dual-Track')}</option>
                        <option value="sentiment">{t('→ 日度情绪参考', '→ Sentiment')}</option>
                      </select>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 2. 本地配套文章归档桥接（S5-15: 按 edition 控制，彻底移除个人 GitHub 组织名与已封禁公众号引导） */}
        {IS_PERSONAL_COMPANION_ENABLED ? (
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <MessageSquareText size={14} color="var(--emerald)" />
                  {t('通道 2 · 本地配套文章清洗桥接（个人版）', 'Channel 2 · Local Companion Article Bridge (Personal)')}
                </h2>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={cfg.wechat.enabled}
                  onChange={(e) => onPersistConfig({ wechat: { ...cfg.wechat, enabled: e.target.checked } })}
                />
                <span>{t('启用', 'Enabled')}</span>
              </label>
            </div>

            <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="input mono"
                  style={{ flex: 1, minWidth: 0, fontSize: 11.5 }}
                  placeholder={t('填写本机配套文章清洗工具目录路径', 'Enter local companion article cleaner folder path')}
                  value={wechatDirInput}
                  onChange={(e) => onChangeWechatDirInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() =>
                    onPersistConfig(
                      { wechat: { ...cfg.wechat, toolDir: wechatDirInput.trim(), enabled: Boolean(wechatDirInput.trim()) } },
                      t('已更新本地配套归档目录并重新探测', 'Updated local companion directory and re-probed')
                    )
                  }
                >
                  <Save size={12} /> {t('绑定', 'Bind')}
                </button>
              </div>

              {overview.wechatBridge.connected && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 12 }}>
                  <span className="cockpit-status cockpit-status-emerald mono" style={{ fontSize: 11.5, fontVariantNumeric: 'tabular-nums' }}>
                    <span className="cockpit-dot cockpit-dot-emerald" />
                    {t(
                      `已桥接 · 归档 ${overview.wechatBridge.totalArchived} 篇 · 最新 ${overview.wechatBridge.latestArchivedDate || '-'}`,
                      `Connected · ${overview.wechatBridge.totalArchived} archived · Latest ${overview.wechatBridge.latestArchivedDate || '-'}`
                    )}
                  </span>
                  <div className="cockpit-action-group">
                    <button
                      type="button"
                      className="cockpit-seg-btn"
                      style={{ padding: '4px 8px', fontSize: 11.5 }}
                      disabled={syncingWechat || isReplaying}
                      onClick={() => onWechatSyncNow('')}
                    >
                      {syncingWechat ? <Loader2 size={11} className="spin" /> : <Play size={11} />}
                      <span>{t('安全增量同步', 'Safe Sync')}</span>
                    </button>
                    <button
                      type="button"
                      className="cockpit-seg-btn"
                      style={{ padding: '4px 8px', fontSize: 11.5 }}
                      disabled={launchingWechatUi || isReplaying}
                      onClick={onLaunchWechatUi}
                    >
                      <ExternalLink size={11} />
                      <span>
                        {overview.wechatBridge.webUiRunning
                          ? t('打开配套工具', 'Open Tool UI')
                          : t('启动配套工具', 'Launch Tool UI')}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {overview.wechatBridge.connected ? (
              <div style={{ maxHeight: 300, overflowY: 'auto' }}>
                {overview.wechatBridge.accounts.map((acc, idx) => (
                  <div
                    key={acc.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      padding: '8px 16px',
                      borderBottom: idx === overview.wechatBridge.accounts.length - 1 ? 'none' : '1px solid var(--border)',
                    }}
                  >
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={acc.enabled}
                        onChange={(e) => onWechatAccountUpdate(acc.id, { enabled: e.target.checked })}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 12.5, display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' }}>
                          <span>{acc.name}</span>
                          <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}>
                            {t(`${acc.totalSynced} 篇`, `${acc.totalSynced} docs`)}
                          </span>
                          {acc.lastStatus === 'rate_limited' && (
                            <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }} title={acc.lastError}>
                              <span className="cockpit-dot cockpit-dot-amber" />
                              {t('频控冷却', 'Cooldown')}
                            </span>
                          )}
                        </div>
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--text-muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            maxWidth: '100%',
                          }}
                          title={acc.lastArticleTitle}
                        >
                          {acc.lastArticleDate || t('待同步', 'Pending')} · {acc.lastArticleTitle || t('尚未拉取', 'Not synced yet')}
                        </div>
                      </div>
                    </label>
                    <select
                      className="input"
                      style={{ width: 142, height: 28, padding: '2px 6px', fontSize: 11.5 }}
                      value={acc.route}
                      onChange={(e) => onWechatAccountUpdate(acc.id, { route: e.target.value as IntelRoute })}
                    >
                      <option value="sentiment">{t('→ 日度情绪参考', '→ Sentiment')}</option>
                      <option value="cognition">{t('→ 行业认知库', '→ Cognition')}</option>
                      <option value="methodology">{t('→ 方法论库', '→ Methodology')}</option>
                      <option value="both">{t('→ 双轨提纯', '→ Dual-Track')}</option>
                    </select>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.55 }}>
                {overview.wechatBridge.message && <div>{overview.wechatBridge.message}</div>}
                <div style={{ marginTop: 6 }}>
                  {t(
                    '个人版支持绑定用户本机自备的文档清洗归档目录：将本地工具目录路径贴入上方即可读取本地清洗后的 Markdown 归档；若无本地配套工具，请直接使用下方「本地研报/日报目录监听」或标准 RSS / Atom 订阅。',
                    'Personal edition supports binding a local companion document-cleaner directory. Paste your local archive directory above, or use Local Folder Watching and standard RSS/Atom feeds below.'
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <ShieldCheck size={14} color="var(--emerald)" />
                  {t('通道 2 · 合规本地文档与公开标准源说明', 'Channel 2 · Compliant Local & Standard Feed Policy')}
                </h2>
              </div>
              <span className="cockpit-status cockpit-status-emerald" style={{ fontSize: 11 }}>
                <span className="cockpit-dot cockpit-dot-emerald" />
                {t('标准合规模式', 'Compliant Mode')}
              </span>
            </div>
            <div style={{ padding: '14px 16px', fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.65 }}>
              {t(
                '当前发行版本仅内置合规公开数据源与本地文档接入，不集成任何第三方社区/封闭生态采集插件。推荐通过下方「通道 3 · 本地研报/日报目录监听」、「通道 4 · 公开电报与标准 RSS / Atom」以及「存量知识库批量导入」构建你的专属投研信息流。',
                'This edition only integrates compliant public feeds, standard RSS/Atom subscriptions, and user-owned local document folders (no third-party closed-platform scrapers). Use Channel 3 (Local Folders), Channel 4 (Public Wires & RSS/Atom), or Local Vault Batch Import.'
              )}
            </div>
          </div>
        )}
      </section>

      {/* Band 2: 本地目录监听 | 公开电报 & RSS */}
      <section className="cockpit-split-2">
        {/* 3. 本地研报 / 日报文件夹监听 */}
        <div className="cockpit-pane">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <FolderPlus size={14} color="var(--navy)" />
                {t('通道 3 · 本地研报 / 日报目录监听', 'Channel 3 · Local Research / Report Folder Watch')}
              </h2>
              <span className="cockpit-sheet-meta">Obsidian / PDF / MD</span>
            </div>
          </div>

          <div style={{ padding: '9px 16px', borderBottom: '1px solid var(--border)', fontSize: 12, color: 'var(--text-muted)' }}>
            {t('挂载任意本地文件夹（例如 ', 'Mount any local folder (e.g. ')}
            <code>reports</code>
            {t(' 每日总结或券商 PDF 研报库），自动增量解析入池。', ' daily summaries or broker PDF library) for incremental ingestion.')}
          </div>

          {cfg.localFolders.length > 0 && (
            <div>
              {cfg.localFolders.map((f, idx) => (
                <div
                  key={f.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                    padding: '8px 16px',
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={f.enabled}
                      onChange={(e) => {
                        const next = [...cfg.localFolders];
                        next[idx] = { ...f, enabled: e.target.checked };
                        onPersistConfig({ localFolders: next });
                      }}
                    />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 12.5 }}>{f.name}</div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', wordBreak: 'break-all' }}>
                        {f.dirPath}
                        {f.nameIncludes ? t(` (含"${f.nameIncludes}")`, ` (contains "${f.nameIncludes}")`) : ''}
                      </div>
                    </div>
                  </label>
                  <div style={{ display: 'flex', gap: 5, alignItems: 'center', flexShrink: 0 }}>
                    <select
                      className="input"
                      style={{ width: 128, height: 28, padding: '2px 6px', fontSize: 11.5 }}
                      value={f.route}
                      onChange={(e) => {
                        const next = [...cfg.localFolders];
                        next[idx] = { ...f, route: e.target.value as IntelRoute };
                        onPersistConfig({ localFolders: next });
                      }}
                    >
                      <option value="cognition">{t('→ 行业认知库', '→ Cognition')}</option>
                      <option value="methodology">{t('→ 方法论库', '→ Methodology')}</option>
                      <option value="both">{t('→ 双轨提纯', '→ Dual-Track')}</option>
                      <option value="sentiment">{t('→ 日度情绪', '→ Sentiment')}</option>
                    </select>
                    <button
                      type="button"
                      className="cockpit-util-btn"
                      onClick={() =>
                        onPersistConfig(
                          { localFolders: cfg.localFolders.filter((x) => x.id !== f.id) },
                          t('已移除目录监听', 'Removed folder watcher')
                        )
                      }
                      title={t('移除目录', 'Remove folder')}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="cockpit-grid-2" style={{ gap: 8, padding: '12px 16px' }}>
            <input
              className="input"
              style={{ fontSize: 12 }}
              placeholder={t('显示名称（如：券商深度PDF库）', 'Display name (e.g. Broker PDFs)')}
              value={newFolderName}
              onChange={(e) => onChangeNewFolderName(e.target.value)}
            />
            <input
              className="input"
              style={{ fontSize: 12 }}
              placeholder={t('文件名过滤词（可选，留空扫全部）', 'Filename filter (optional)')}
              value={newFolderKeyword}
              onChange={(e) => onChangeNewFolderKeyword(e.target.value)}
            />
            <input
              className="input mono"
              style={{ fontSize: 11.5 }}
              placeholder={t('本地绝对路径（如 D:\\研报归档）', 'Absolute local path (e.g. D:\\Research\\Reports)')}
              value={newFolderPath}
              onChange={(e) => onChangeNewFolderPath(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                className="input"
                style={{ flex: 1, minWidth: 0, fontSize: 12 }}
                value={newFolderRoute}
                onChange={(e) => onChangeNewFolderRoute(e.target.value as IntelRoute)}
              >
                <option value="cognition">{t('→ 行业认知库', '→ Cognition')}</option>
                <option value="both">{t('→ 双轨提纯', '→ Dual-Track')}</option>
                <option value="methodology">{t('→ 方法论库', '→ Methodology')}</option>
              </select>
              <button type="button" className="btn btn-sm btn-primary" onClick={onAddLocalFolder}>
                <Plus size={12} /> {t('添加', 'Add')}
              </button>
            </div>
          </div>
        </div>

        {/* 4. 免费公开实时电报 & 自定义 RSS / Atom */}
        <div className="cockpit-pane">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <Rss size={14} color="var(--amber)" />
                {t('通道 4 · 公开电报 & 自定义 RSS / Atom', 'Channel 4 · Public Wire & Custom RSS / Atom')}
              </h2>
            </div>
          </div>

          <div>
            {cfg.publicFeeds.map((f, idx) => {
              const cat = overview.publicFeedCatalog.find((c) => c.id === f.id);
              return (
                <div
                  key={f.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '8px 16px',
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', minWidth: 0 }}>
                      <input
                        type="checkbox"
                        checked={f.enabled}
                        onChange={(e) => {
                          const next = [...cfg.publicFeeds];
                          next[idx] = { ...f, enabled: e.target.checked };
                          onPersistConfig({ publicFeeds: next });
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 12.5 }}>{f.name}</div>
                        {cat && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{cat.desc}</div>}
                      </div>
                    </label>
                    {f.id === 'stocktwits_sentiment' && (
                      <div style={{ paddingLeft: 22, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>
                          {t('监控美股代码：', 'US Tickers: ')}
                        </span>
                        <input
                          className="input mono"
                          style={{ height: 24, fontSize: 11, padding: '1px 6px', maxWidth: 340 }}
                          defaultValue={(f.symbols || ['NVDA', 'AAPL', 'MSFT', 'TSLA', 'META', 'QQQ', 'SPY']).join(', ')}
                          placeholder="NVDA, AAPL, MSFT, TSLA, QQQ"
                          onBlur={(e) => {
                            const syms = e.target.value
                              .split(/[,\s;，]+/)
                              .map((s) => s.trim().toUpperCase().replace(/[^A-Z0-9.-]/g, ''))
                              .filter(Boolean)
                              .slice(0, 12);
                            const next = [...cfg.publicFeeds];
                            next[idx] = { ...f, symbols: syms.length ? syms : ['NVDA', 'AAPL', 'SPY'] };
                            onPersistConfig({ publicFeeds: next });
                          }}
                        />
                      </div>
                    )}
                  </div>
                  <select
                    className="input"
                    style={{ width: 120, height: 26, padding: '1px 5px', fontSize: 11, flexShrink: 0 }}
                    value={f.route}
                    onChange={(e) => {
                      const next = [...cfg.publicFeeds];
                      next[idx] = { ...f, route: e.target.value as IntelRoute };
                      onPersistConfig({ publicFeeds: next });
                    }}
                  >
                    <option value="cognition">{t('→ 行业认知', '→ Cognition')}</option>
                    <option value="sentiment">{t('→ 情绪参考', '→ Sentiment')}</option>
                    <option value="both">{t('→ 双轨', '→ Dual-Track')}</option>
                  </select>
                </div>
              );
            })}
          </div>

          {/* Custom RSS list */}
          <div style={{ padding: '10px 16px 6px', fontWeight: 700, fontSize: 12, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border)' }}>
            {t('已订阅 RSS / Atom 源', 'Subscribed RSS / Atom Feeds')}
          </div>
          {cfg.rssFeeds.length > 0 && (
            <div>
              {cfg.rssFeeds.map((r, idx) => (
                <div
                  key={r.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '7px 16px',
                    borderBottom: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                >
                  <label style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={r.enabled}
                      onChange={(e) => {
                        const next = [...cfg.rssFeeds];
                        next[idx] = { ...r, enabled: e.target.checked };
                        onPersistConfig({ rssFeeds: next });
                      }}
                    />
                    <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.url}>
                      {r.name}
                    </span>
                  </label>
                  <div style={{ display: 'flex', gap: 5, alignItems: 'center', flexShrink: 0 }}>
                    <select
                      className="input"
                      style={{ width: 110, height: 25, padding: '1px 4px', fontSize: 11 }}
                      value={r.route}
                      onChange={(e) => {
                        const next = [...cfg.rssFeeds];
                        next[idx] = { ...r, route: e.target.value as IntelRoute };
                        onPersistConfig({ rssFeeds: next });
                      }}
                    >
                      <option value="cognition">{t('→ 认知库', '→ Cognition')}</option>
                      <option value="methodology">{t('→ 方法论', '→ Method')}</option>
                      <option value="both">{t('→ 双轨', '→ Dual')}</option>
                    </select>
                    <button
                      type="button"
                      className="cockpit-util-btn"
                      style={{ padding: '2px 5px' }}
                      onClick={() => onPersistConfig({ rssFeeds: cfg.rssFeeds.filter((x) => x.id !== r.id) })}
                      title={t('移除订阅', 'Remove feed')}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 1-click presets & Add Custom RSS */}
          <div style={{ padding: '10px 16px 14px', display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('精选预设一键加：', 'Quick Presets: ')}</span>
              {(() => {
                const subscribedUrls = new Set(cfg.rssFeeds.map((r) => r.url.trim()));
                const missingPresets = overview.rssPresetCatalog.filter((p) => !subscribedUrls.has(p.url.trim()));
                return (
                  <>
                    {overview.rssPresetCatalog.map((p) => {
                      const subscribed = subscribedUrls.has(p.url.trim());
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className="cockpit-util-btn"
                          disabled={subscribed}
                          title={p.desc || p.url}
                          style={{
                            fontSize: 11,
                            padding: '2px 7px',
                            border: '1px solid var(--border)',
                            color: subscribed ? 'var(--text-muted)' : 'var(--text-secondary)',
                            opacity: subscribed ? 0.6 : 1,
                          }}
                          onClick={() => onAddRss(p)}
                        >
                          {subscribed ? '✓' : '+'} {p.category} · {p.name.split('（')[0]}
                        </button>
                      );
                    })}
                    {missingPresets.length > 0 && onAddRssBatch && (
                      <button
                        type="button"
                        className="cockpit-util-btn"
                        title={t('一键订阅尚未添加的全部精选 RSS（自动去重）', 'Subscribe all missing preset RSS feeds without duplicates')}
                        style={{
                          fontSize: 11,
                          padding: '2px 8px',
                          border: '1px solid var(--accent)',
                          color: 'var(--accent)',
                          fontWeight: 600,
                        }}
                        onClick={() => onAddRssBatch(missingPresets)}
                      >
                        + {t(`一键补齐未订阅 (${missingPresets.length})`, `Add Missing (${missingPresets.length})`)}
                      </button>
                    )}
                  </>
                );
              })()}
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <input
                className="input"
                style={{ width: 130, fontSize: 11.5 }}
                placeholder={t('源名称', 'Feed Name')}
                value={newRssName}
                onChange={(e) => onChangeNewRssName(e.target.value)}
              />
              <input
                className="input mono"
                style={{ flex: '1 1 160px', minWidth: 0, fontSize: 11.5 }}
                placeholder={t('粘贴 RSS / Atom URL', 'Paste RSS / Atom URL')}
                value={newRssUrl}
                onChange={(e) => onChangeNewRssUrl(e.target.value)}
              />
              <button type="button" className="btn btn-sm btn-primary" onClick={() => onAddRss()}>
                <Plus size={12} /> {t('订阅', 'Subscribe')}
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
