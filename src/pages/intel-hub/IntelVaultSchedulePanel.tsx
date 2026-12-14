import React from 'react';
import {
  Clock,
  FolderInput,
  Link2,
  Loader2,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { AiProviderPicker } from '../../components/AiProviderPicker';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type {
  AiProvider,
  AiSafeConfig,
  BackgroundJobSummary,
  IntelHubConfig,
  IntelHubOverviewResponse,
  IntelRoute,
  VaultScanResponse,
} from '../../types';
import {
  getExtractModeOptions,
  getRouteLabel,
  IS_PERSONAL_COMPANION_ENABLED,
  type ExtractMode,
} from './intelHubHelpers';

export interface IntelVaultImportPanelProps {
  vaultDirPath: string;
  onChangeVaultDirPath: (val: string) => void;
  vaultMode: 'auto' | 'cognition' | 'methodology' | 'both';
  onChangeVaultMode: (m: 'auto' | 'cognition' | 'methodology' | 'both') => void;
  vaultExtractMode: ExtractMode;
  onChangeVaultExtractMode: (m: ExtractMode) => void;
  scanningVault: boolean;
  vaultScan: VaultScanResponse | null;
  selectedVaultFiles: string[];
  onChangeSelectedVaultFiles: React.Dispatch<React.SetStateAction<string[]>>;
  provider: AiProvider;
  aiConfig: AiSafeConfig | null;
  onChangeProvider: (p: AiProvider) => void;
  onOpenAiSettings: () => void;
  runningJob: BackgroundJobSummary | null;
  activeJobId: string | null;
  onScanVault: () => void;
  onStartVaultImport: () => void;
  isReplaying: boolean;
  asOfDate: string | null;
}

export const IntelVaultImportPanel: React.FC<IntelVaultImportPanelProps> = ({
  vaultDirPath,
  onChangeVaultDirPath,
  vaultMode,
  onChangeVaultMode,
  vaultExtractMode,
  onChangeVaultExtractMode,
  scanningVault,
  vaultScan,
  selectedVaultFiles,
  onChangeSelectedVaultFiles,
  provider,
  aiConfig,
  onChangeProvider,
  onOpenAiSettings,
  runningJob,
  activeJobId,
  onScanVault,
  onStartVaultImport,
  isReplaying,
  asOfDate,
}) => {
  const { t } = useI18n();
  const extractOptions = getExtractModeOptions(t);

  return (
    <div className="cockpit-stack" style={{ gap: 16 }}>
      {isReplaying && asOfDate && (
        <ReplayMuteNotice
          moduleName={t('存量知识库批量导入', 'Local Vault Batch Import')}
          supportLevel="live_only_muted"
          reason={t(
            `历史回溯态（${asOfDate}）下已暂停存量库批量写入，防止新导入文档污染历史截面。`,
            `Batch vault import is paused during historical replay (${asOfDate}).`
          )}
        />
      )}

      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h2 className="cockpit-sheet-title">
              <FolderInput size={15} color="var(--navy)" />
              {t('本地存量知识库一键分析导入', 'One-Click Local Vault Analysis & Import')}
            </h2>
            <span className="cockpit-sheet-meta">
              {t('适配 Obsidian / Notion 导出目录 / 券商研报文件夹', 'Supports Obsidian / Notion Exports / Broker PDF Folders')}
            </span>
          </div>
        </div>
        <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
            {t('递归扫描整个本地文件夹（自动跳过 ', 'Recursively scans a local folder (skipping ')}
            <code>.git / .obsidian / assets / node_modules</code>
            {t('，支持 ', ', supporting ')}
            <code>.md / .pdf / .docx / .html / .txt</code>
            {t(
              '），按 2 万字分块自动分诊入「行业前沿认知库」与「方法论卡片库」并做 Top-28 语义去重；结果统一汇入候选收件箱支持多选一键合并 Diff 入库。',
              '), chunks long files for automatic triage into Cognition & Methodology with semantic deduplication, staging results into the Candidate Inbox.'
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 'min(100%, 260px)', fontSize: 12 }}
              placeholder={t(
                '粘贴你的本地知识库文件夹路径，例如：D:\\Notes\\ResearchVault 或 D:\\ResearchReports',
                'Paste local vault path, e.g. D:\\Notes\\ResearchVault or D:\\ResearchReports'
              )}
              value={vaultDirPath}
              onChange={(e) => onChangeVaultDirPath(e.target.value)}
            />
            <select
              className="input"
              style={{ width: 210, fontSize: 12 }}
              value={vaultMode}
              onChange={(e) => onChangeVaultMode(e.target.value as 'auto' | 'cognition' | 'methodology' | 'both')}
            >
              <option value="auto">{t('AI 智能自动分诊（推荐）', 'AI Auto-Triage (Recommended)')}</option>
              <option value="both">{t('全部双轨（认知 + 方法论）', 'Dual-Track (Cognition + Method)')}</option>
              <option value="cognition">{t('全部导入行业前沿认知库', 'All to Industry Cognition')}</option>
              <option value="methodology">{t('全部导入方法论卡片库', 'All to Methodology Cards')}</option>
            </select>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={scanningVault || !vaultDirPath.trim() || isReplaying}
              onClick={onScanVault}
            >
              {scanningVault ? <Loader2 size={13} className="spin" /> : <Search size={13} />}
              <span>{scanningVault ? t('递归扫描中...', 'Scanning...') : t('1. 递归扫描目录', '1. Scan Directory')}</span>
            </button>
          </div>
        </div>
      </section>

      {vaultScan && (
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h3 className="cockpit-sheet-title">{t('扫描结果', 'Scan Results')}</h3>
              <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                {t('共 ', 'Total ')}
                <strong>{vaultScan.totalFiles}</strong>
                {t(
                  ` 份文档 · ${vaultScan.totalSizeKb} KB · 跳过 ${vaultScan.skippedDirs} 个隐藏/附件目录`,
                  ` docs · ${vaultScan.totalSizeKb} KB · ${vaultScan.skippedDirs} hidden/asset dirs skipped`
                )}
              </span>
              <span className="cockpit-meta-sep" aria-hidden="true" />
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                {Object.entries(vaultScan.byExt)
                  .map(([ext, cnt]) => `${ext}×${cnt}`)
                  .join(' · ')}
              </span>
            </div>

            <div className="cockpit-sheet-right">
              <button
                type="button"
                className="cockpit-util-btn"
                onClick={() =>
                  onChangeSelectedVaultFiles(
                    selectedVaultFiles.length === vaultScan.files.length ? [] : vaultScan.files.map((f) => f.relPath)
                  )
                }
              >
                {selectedVaultFiles.length === vaultScan.files.length
                  ? t('取消全选', 'Deselect All')
                  : t(`全选 (${vaultScan.files.length})`, `Select All (${vaultScan.files.length})`)}
              </button>
              <div
                className="cockpit-seg-group"
                style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden', flexWrap: 'wrap', maxWidth: '100%' }}
                title={t('存量库提炼模式：轻量快速 / 深度拆解（长文全量解析） / 离线分析包', 'Vault extraction mode: Fast AI / Deep Parse / Offline Pack')}
              >
                {extractOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="cockpit-seg-btn"
                    title={opt.title}
                    style={
                      vaultExtractMode === opt.id
                        ? { background: 'var(--navy-soft)', color: 'var(--navy)', fontWeight: 700, padding: '3px 8px', fontSize: 11.5 }
                        : { padding: '3px 8px', fontSize: 11.5 }
                    }
                    onClick={() => onChangeVaultExtractMode(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {vaultExtractMode !== 'hlg_handoff' && (
                <AiProviderPicker value={provider} config={aiConfig} onChange={onChangeProvider} onOpenSettings={onOpenAiSettings} />
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={selectedVaultFiles.length === 0 || Boolean(runningJob || activeJobId) || isReplaying}
                onClick={onStartVaultImport}
              >
                <Sparkles size={13} />
                <span>
                  {vaultExtractMode === 'hlg_handoff'
                    ? t(`2. 导出离线分析包 (${selectedVaultFiles.length} 份)`, `2. Export Offline Pack (${selectedVaultFiles.length})`)
                    : vaultExtractMode === 'hlg_deep'
                    ? t(`2. 深度提纯已选 (${selectedVaultFiles.length} 份)`, `2. Deep Parse Selected (${selectedVaultFiles.length})`)
                    : t(`2. 一键分批提纯已选 (${selectedVaultFiles.length} 份)`, `2. Batch Distill Selected (${selectedVaultFiles.length})`)}
                </span>
              </button>
            </div>
          </div>

          <div style={{ maxHeight: 400, overflowY: 'auto' }}>
            {vaultScan.files.map((f, idx) => {
              const checked = selectedVaultFiles.includes(f.relPath);
              return (
                <label
                  key={f.relPath}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    minWidth: 0,
                    padding: '8px 16px',
                    borderBottom: idx === vaultScan.files.length - 1 ? 'none' : '1px solid var(--border)',
                    fontSize: 12,
                    cursor: 'pointer',
                    background: checked ? 'var(--bg-soft)' : 'transparent',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flex: 1 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        onChangeSelectedVaultFiles((prev) =>
                          e.target.checked ? [...new Set([...prev, f.relPath])] : prev.filter((x) => x !== f.relPath)
                        );
                      }}
                    />
                    <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', minWidth: 38 }}>
                      {f.ext}
                    </span>
                    <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text)' }} title={f.relPath}>
                      {f.relPath}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                    <span style={{ fontSize: 11.5, color: 'var(--navy)', fontWeight: 600 }}>
                      → {getRouteLabel(f.suggestedTrack, t)}
                    </span>
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11, minWidth: 46, textAlign: 'right' }}>
                      {Math.max(1, Math.round(f.sizeBytes / 1024))} KB
                    </span>
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11 }}>{f.modifiedAt}</span>
                  </div>
                </label>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};

export interface IntelSchedulePanelProps {
  overview: IntelHubOverviewResponse;
  cfg: IntelHubConfig;
  scheduleTimeLabel: string;
  quickUrl: string;
  onChangeQuickUrl: (val: string) => void;
  quickUrlRoute: IntelRoute;
  onChangeQuickUrlRoute: (r: IntelRoute) => void;
  fetchingUrl: boolean;
  runningJob: BackgroundJobSummary | null;
  activeJobId: string | null;
  onPersistConfig: (patch: Partial<IntelHubConfig>, toastMsg?: string) => void;
  onQuickUrlIngest: () => void;
  onResetWatermarks: () => void;
  isReplaying: boolean;
  asOfDate: string | null;
}

export const IntelSchedulePanel: React.FC<IntelSchedulePanelProps> = ({
  overview,
  cfg,
  scheduleTimeLabel,
  quickUrl,
  onChangeQuickUrl,
  quickUrlRoute,
  onChangeQuickUrlRoute,
  fetchingUrl,
  runningJob,
  activeJobId,
  onPersistConfig,
  onQuickUrlIngest,
  onResetWatermarks,
  isReplaying,
  asOfDate,
}) => {
  const { t } = useI18n();

  return (
    <div className="cockpit-stack" style={{ gap: 16 }}>
      {isReplaying && asOfDate && (
        <ReplayMuteNotice
          moduleName={t('每日定时进化 & 单篇快采', 'Scheduled Digest & Single URL Fetch')}
          supportLevel="live_only_muted"
          reason={t(
            `历史回溯态（${asOfDate}）下单篇网页快采已静默，防未来文章串扰历史视图。`,
            `Live URL fetching is muted during historical replay (${asOfDate}).`
          )}
        />
      )}

      <section className="cockpit-split-2">
        {/* 左栏：每日定时自动采集与三库进化引擎 */}
        <div className="cockpit-pane">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <Clock size={14} color="var(--navy)" />
                {t('每日定时自动采集与三库进化引擎', 'Daily Scheduled Ingestion & Knowledge Evolution Engine')}
              </h2>
            </div>
            <span className={`cockpit-status ${cfg.schedule.enabled ? 'cockpit-status-emerald' : 'cockpit-status-muted'}`}>
              <span className={`cockpit-dot ${cfg.schedule.enabled ? 'cockpit-dot-emerald' : 'cockpit-dot-muted'}`} />
              {cfg.schedule.enabled ? t(`每日 ${scheduleTimeLabel}`, `Daily ${scheduleTimeLabel}`) : t('已暂停', 'Paused')}
            </span>
          </div>

          <div className="cockpit-pane-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
              {t(
                '开启后，工作台在后台运行到达设定时间将自动拉取已启用信源、运行 AI 双轨提纯进「候选收件箱」，并通过已配置的飞书/企微/钉钉/Bark Webhook 发出晚报提醒（若休眠错过时间，唤醒后自动补跑）。',
                'When enabled, the workbench automatically ingests enabled sources at the scheduled time, runs AI dual-track distillation into the Candidate Inbox, and notifies via configured webhooks (catches up on wake if missed).'
              )}
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={cfg.schedule.enabled}
                onChange={(e) =>
                  onPersistConfig(
                    { schedule: { ...cfg.schedule, enabled: e.target.checked } },
                    e.target.checked
                      ? t('已开启每日定时情报进化', 'Daily scheduled intel evolution enabled')
                      : t('已暂停每日定时情报进化', 'Daily scheduled intel evolution paused')
                  )
                }
              />
              <span>{t('启用每日定时情报进化任务', 'Enable Daily Scheduled Intel Job')}</span>
            </label>

            <div className="cockpit-grid-3" style={{ gap: 10 }}>
              <div className="field-group" style={{ margin: 0 }}>
                <label className="field-label">{t('执行小时 (0–23)', 'Hour (0–23)')}</label>
                <input
                  type="number"
                  min={0}
                  max={23}
                  className="input mono"
                  value={cfg.schedule.dailyHour}
                  onChange={(e) => onPersistConfig({ schedule: { ...cfg.schedule, dailyHour: Number(e.target.value) } })}
                />
              </div>
              <div className="field-group" style={{ margin: 0 }}>
                <label className="field-label">{t('执行分钟 (0–59)', 'Minute (0–59)')}</label>
                <input
                  type="number"
                  min={0}
                  max={59}
                  className="input mono"
                  value={cfg.schedule.dailyMinute}
                  onChange={(e) => onPersistConfig({ schedule: { ...cfg.schedule, dailyMinute: Number(e.target.value) } })}
                />
              </div>
              <div className="field-group" style={{ margin: 0 }}>
                <label className="field-label">{t('默认回看天数', 'Default Lookback (d)')}</label>
                <input
                  type="number"
                  min={1}
                  max={7}
                  className="input mono"
                  value={cfg.schedule.lookbackDays}
                  onChange={(e) => onPersistConfig({ schedule: { ...cfg.schedule, lookbackDays: Number(e.target.value) } })}
                />
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5, paddingTop: 4 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={cfg.schedule.autoAiDistill}
                  onChange={(e) => onPersistConfig({ schedule: { ...cfg.schedule, autoAiDistill: e.target.checked } })}
                />
                <span>
                  {t(
                    '采集完成后自动运行 AI 双轨提纯（生成认知/方法论候选卡片）',
                    'Auto-run AI dual-track distillation after ingestion'
                  )}
                </span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={cfg.schedule.pushWebhookSummary}
                  onChange={(e) => onPersistConfig({ schedule: { ...cfg.schedule, pushWebhookSummary: e.target.checked } })}
                />
                <span>
                  {t(
                    '完成后自动通过飞书 / 企微 / 钉钉 / Bark Webhook 推送今日进化摘要',
                    'Push daily digest summary to configured webhooks upon completion'
                  )}
                </span>
              </label>
              {IS_PERSONAL_COMPANION_ENABLED && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={cfg.schedule.autoWechatSync}
                    onChange={(e) => onPersistConfig({ schedule: { ...cfg.schedule, autoWechatSync: e.target.checked } })}
                  />
                  <span>
                    {t(
                      '定时执行前顺带调用本地配套归档工具增量同步（默认关闭，避开频控）',
                      'Sync local companion archive tool before scheduled run (off by default)'
                    )}
                  </span>
                </label>
              )}
            </div>

            <div
              className="mono"
              style={{
                fontSize: 11.5,
                color: 'var(--text-muted)',
                paddingTop: 10,
                marginTop: 'auto',
                borderTop: '1px solid var(--border)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {t('最近一次定时采集：', 'Last Scheduled Run: ')}
              {cfg.schedule.lastRunAt || t('尚未执行', 'Never')}
            </div>
          </div>
        </div>

        {/* 右栏：单篇公开链接快采 + 去重水印维护 */}
        <div className="cockpit-pane">
          {/* 上半：单篇快采 */}
          <div style={{ borderBottom: '1px solid var(--border)' }}>
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <Link2 size={14} color="var(--navy)" />
                  {t('单篇公开文章链接快采', 'Single Public Article URL Quick Fetch')}
                </h2>
                <span className="cockpit-sheet-meta">{t('即贴即抓取并送入 AI 提纯', 'Paste URL to fetch & AI distill')}</span>
              </div>
            </div>
            <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {t(
                  '粘贴公开财经研报网页、海外技术博客或产业新闻 URL，工作台立即抓取正文并走 AI 双轨提纯进入候选收件箱。',
                  'Paste a public research article, industry blog, or news URL to fetch its content and distill it into the Candidate Inbox.'
                )}
              </div>
              <input
                className="input mono"
                style={{ fontSize: 12 }}
                disabled={isReplaying}
                placeholder={t('粘贴 https://example.com/research/article 或任意公开网页链接', 'Paste https://example.com/research/article or any public URL')}
                value={quickUrl}
                onChange={(e) => onChangeQuickUrl(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <select
                  className="input"
                  style={{ width: 190, fontSize: 12 }}
                  disabled={isReplaying}
                  value={quickUrlRoute}
                  onChange={(e) => onChangeQuickUrlRoute(e.target.value as IntelRoute)}
                >
                  <option value="cognition">{t('提纯目标 → 行业认知库', 'Target → Cognition')}</option>
                  <option value="methodology">{t('提纯目标 → 方法论卡片库', 'Target → Methodology')}</option>
                  <option value="both">{t('提纯目标 → 双轨同时提纯', 'Target → Dual-Track')}</option>
                </select>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={fetchingUrl || !quickUrl.trim() || Boolean(runningJob || activeJobId) || isReplaying}
                  onClick={onQuickUrlIngest}
                >
                  {fetchingUrl ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                  <span>{t('抓取并送入 AI 提纯', 'Fetch & AI Distill')}</span>
                </button>
              </div>
            </div>
          </div>

          {/* 下半：去重水印维护 */}
          <div>
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h3 className="cockpit-sheet-title">{t('去重水印维护', 'Deduplication Watermarks')}</h3>
              </div>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                {t(`已记录 ${overview.watermarkCount} 条指纹`, `${overview.watermarkCount} fingerprints`)}
              </span>
            </div>
            <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {t(
                  '已处理文章/帖子指纹用于避免重复消耗 AI Token。如需对近几日全量内容重新提纯，可清空水印。',
                  'Fingerprints of processed articles prevent duplicate AI token spend. Clear watermarks to re-distill recent items.'
                )}
              </div>
              <div>
                <button type="button" className="btn btn-sm" disabled={isReplaying} onClick={onResetWatermarks}>
                  <Trash2 size={12} /> {t('清空去重水印', 'Clear Watermarks')}
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
