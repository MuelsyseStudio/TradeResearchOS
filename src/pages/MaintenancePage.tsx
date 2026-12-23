import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Brain,
  CalendarClock,
  CheckCircle2,
  Clock,
  Database,
  Download,
  FileSpreadsheet,
  FolderArchive,
  History,
  Layers,
  Play,
  Plug,
  Printer,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import { api, createCombinedTimeoutSignal, getWorkspaceHeaders } from '../api';
import { useI18n } from '../i18n';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';
import { WorkspaceRecoveryBanner } from '../components/WorkspaceRecoveryBanner';
import { OpenApiMcpPanel } from '../components/OpenApiMcpPanel';
import { usePaneActive } from '../components/KeepAlivePane';
import {
  commitBackupVolumeRestore,
  createBackupVolumeExportSession,
  createBackupVolumeRestoreSession,
  deleteBackupVolumeRestoreSession,
  downloadBackupVolumeBlob,
  previewBackupVolumeRestore,
  uploadBackupVolumeFile,
} from '../services/phase1-client';
import type {
  BackupVolumeExportSession,
  BackupVolumeUploadResult,
  MultiVolumeRestorePreview,
} from '../types/phase1-evidence';
import type {
  AgentMemoryHealth,
  AgentMemorySafeConfig,
  AuditReport,
  BackupManifest,
  EntityRef,
  KbStaleItem,
  KbStaleReport,
  SchedulerConfig,
  SchedulerStatusResponse,
  WorkspaceData,
} from '../types';

interface MaintenancePageProps {
  workspace: WorkspaceData;
  audit: AuditReport | null;
  isActive?: boolean;
  onRerunAudit: () => Promise<void>;
  onRequestMutation: (action: string, payload: Record<string, unknown>, onSuccess?: () => void) => void;
  onRestored: (message: string) => void;
  onReload?: () => Promise<void> | void;
  onOpenEntity?: (ref: EntityRef) => void;
  onToast?: (message: string) => void;
}

export const MaintenancePage: React.FC<MaintenancePageProps> = ({
  workspace,
  audit,
  isActive = true,
  onRerunAudit,
  onRequestMutation,
  onRestored,
  onReload,
  onOpenEntity,
  onToast,
}) => {
  const { t } = useI18n();
  const paneActive = usePaneActive();
  const effectiveActive = isActive && paneActive;
  const mountedRef = useRef(true);
  const staleRef = useRef(false);
  const lastLoadedAtRef = useRef<string | null>(null);
  const auditReqSeqRef = useRef(0);
  const backupsReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      auditReqSeqRef.current += 1;
      backupsReqSeqRef.current += 1;
    };
  }, []);
  const [backups, setBackups] = useState<BackupManifest[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditLogs, setAuditLogs] = useState<
    { id: string; timestamp: string; category: string; action: string; summary: string; targetIds: string[]; backupId: string | null; actor: string }[]
  >([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditCategory, setAuditCategory] = useState('all');
  const [auditSearch, setAuditSearch] = useState('');
  const [loadingAuditLogs, setLoadingAuditLogs] = useState(false);
  const [exportingCsvScope, setExportingCsvScope] = useState<string | null>(null);

  // P1-3：盘中定时巡检 + 离屏 Webhook 推送调度器状态
  const [schedStatus, setSchedStatus] = useState<SchedulerStatusResponse | null>(null);
  const [schedCfg, setSchedCfg] = useState<SchedulerConfig | null>(null);
  const [savingSched, setSavingSched] = useState(false);
  const [runningSchedTask, setRunningSchedTask] = useState<string | null>(null);

  // 智能体长期记忆引擎与可插拔 MemoryProvider 配置
  const [memCfg, setMemCfg] = useState<AgentMemorySafeConfig | null>(null);
  const [memHealth, setMemHealth] = useState<AgentMemoryHealth | null>(null);
  const [memStats, setMemStats] = useState<{ activeCount: number; pendingCount: number; supersededCount: number } | null>(null);
  const [memApiKeyInput, setMemApiKeyInput] = useState('');
  const [savingMemCfg, setSavingMemCfg] = useState(false);
  const [rebuildingMemIdx, setRebuildingMemIdx] = useState(false);
  const [testingMemProvider, setTestingMemProvider] = useState(false);

  // KB v2 双模引擎管理（无损升级 / 单文件快照导出 / 时效巡检清单）
  const [confirmMigrateV2, setConfirmMigrateV2] = useState(false);
  const [migratingV2, setMigratingV2] = useState(false);
  const [exportingMonolith, setExportingMonolith] = useState(false);
  const [monolithResult, setMonolithResult] = useState<{
    methodologySnapshot?: { path: string; bytes: number; cardCount: number; conflictCount: number };
    cognitionSnapshot?: { path: string; bytes: number; cardCount: number };
    files?: string[];
    message?: string;
  } | null>(null);
  const [liveStaleReport, setLiveStaleReport] = useState<KbStaleReport | null>(workspace.staleReport || null);
  const [loadingStale, setLoadingStale] = useState(false);
  const [staleFilter, setStaleFilter] = useState<'all' | 'expired' | 'checkDue'>('all');

  useEffect(() => {
    setLiveStaleReport(workspace.staleReport || null);
  }, [workspace.staleReport, workspace.loadedAt]);

  const isKbV2 = workspace.kbMode === 'v2';

  const normalizeCognitionId = (rawId: string) => {
    const m = String(rawId || '').trim().match(/^C[:\-]?(\d+)$/i);
    return m ? m[1].padStart(3, '0') : String(rawId || '').trim();
  };

  const handleConfirmMigrateV2 = async () => {
    setMigratingV2(true);
    try {
      const res = await api.kbMigrateFromV1(false);
      setConfirmMigrateV2(false);
      const msg =
        res.message ||
        t(
          '已无损升级至三库 v2（原现行三库 Markdown 保持严格只读未改动），全文检索索引已就绪！',
          'Losslessly upgraded to multi-dimensional knowledge base (original v1 Markdown files untouched); full-text search index is ready!'
        );
      if (onReload) {
        await onReload();
        onToast?.(msg);
      } else {
        onRestored(msg);
      }
    } catch (err: any) {
      onToast?.(t(`升级三库 v2 失败：${sanitizeDisplayText(err.message)}`, `Knowledge store upgrade failed: ${sanitizeDisplayText(err.message)}`));
    } finally {
      setMigratingV2(false);
    }
  };

  const handleExportMonolith = async () => {
    setExportingMonolith(true);
    try {
      const res = await api.kbExportMonolith();
      setMonolithResult(res);
      onToast?.(
        sanitizeDisplayText(res.message) ||
          t(
            '已逆向编译导出经典单文件兼容快照至 kb/exports/*.compiled.md',
            'Exported classic single-file compatibility snapshots to kb/exports/*.compiled.md'
          )
      );
    } catch (err: any) {
      onToast?.(t(`导出单文件快照失败：${sanitizeDisplayText(err.message)}`, `Snapshot export failed: ${sanitizeDisplayText(err.message)}`));
    } finally {
      setExportingMonolith(false);
    }
  };

  const handleRefreshStale = async () => {
    setLoadingStale(true);
    try {
      const res = await api.kbStale();
      setLiveStaleReport(res);
      onToast?.(
        t(
          `时效巡检已更新：已过期 ${res.expiredCount} 张，到期巡检 ${res.checkDueCount} 张`,
          `Freshness patrol refreshed: ${res.expiredCount} expired, ${res.checkDueCount} check-due`
        )
      );
    } catch (err: any) {
      onToast?.(t(`刷新时效巡检失败：${sanitizeDisplayText(err.message)}`, `Failed to refresh stale report: ${sanitizeDisplayText(err.message)}`));
    } finally {
      setLoadingStale(false);
    }
  };

  const staleRows: { kind: 'expired' | 'checkDue'; item: KbStaleItem }[] = liveStaleReport
    ? [
        ...(staleFilter !== 'checkDue'
          ? (liveStaleReport.expired || []).map((item) => ({ kind: 'expired' as const, item }))
          : []),
        ...(staleFilter !== 'expired'
          ? (liveStaleReport.checkDue || []).map((item) => ({ kind: 'checkDue' as const, item }))
          : []),
      ]
    : [];

  const loadScheduler = async () => {
    try {
      const res = await api.getSchedulerStatus();
      setSchedStatus(res);
      setSchedCfg(res.config);
    } catch {
      // ignore
    }
  };

  const loadBackups = async () => {
    const reqSeq = ++backupsReqSeqRef.current;
    setLoadingBackups(true);
    try {
      const res = await api.listBackups();
      if (!mountedRef.current || reqSeq !== backupsReqSeqRef.current) return;
      setBackups(res.backups || []);
    } catch (err: any) {
      if (!mountedRef.current || reqSeq !== backupsReqSeqRef.current) return;
      onToast?.(
        t(
          `加载备份快照列表失败：${sanitizeDisplayText(err?.message) || '请稍后重试'}`,
          `Failed to load backup snapshots: ${sanitizeDisplayText(err?.message) || 'please retry'}`
        )
      );
    } finally {
      if (mountedRef.current && reqSeq === backupsReqSeqRef.current) {
        setLoadingBackups(false);
      }
    }
  };

  const loadAuditTrail = async (cat = auditCategory, q = auditSearch) => {
    const reqSeq = ++auditReqSeqRef.current;
    setLoadingAuditLogs(true);
    try {
      const res = await api.getAuditTrail({ category: cat, q, limit: 200 });
      if (!mountedRef.current || reqSeq !== auditReqSeqRef.current) return;
      setAuditLogs(res.items || []);
      setAuditTotal(res.total || 0);
    } catch (err: any) {
      if (!mountedRef.current || reqSeq !== auditReqSeqRef.current) return;
      onToast?.(
        t(
          `加载审计日志失败：${sanitizeDisplayText(err?.message) || '请稍后重试'}`,
          `Failed to load audit trail: ${sanitizeDisplayText(err?.message) || 'please retry'}`
        )
      );
    } finally {
      if (mountedRef.current && reqSeq === auditReqSeqRef.current) {
        setLoadingAuditLogs(false);
      }
    }
  };

  const handleDownloadCsv = async (url: string, fallbackName: string, scopeKey: string) => {
    setExportingCsvScope(scopeKey);
    const combined = createCombinedTimeoutSignal(60_000);
    try {
      const resp = await fetch(url, {
        headers: { 'X-SRW-Client': 'workbench', ...getWorkspaceHeaders() },
        signal: combined.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const disp = resp.headers.get('content-disposition') || '';
      const match = disp.match(/filename="([^"]+)"/);
      const fileName = match?.[1] || fallbackName;
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
      onToast?.(t(`已导出 ${fileName}（UTF-8 BOM 兼容 Excel，页脚已附合规免责声明）`, `Exported ${fileName} (Excel CSV with compliance footer)`));
    } catch (err: any) {
      onToast?.(
        t(
          `导出 CSV 失败：${combined.didTimeout() ? '请求超时（>60s）' : sanitizeDisplayText(err.message)}`,
          `CSV export failed: ${combined.didTimeout() ? 'request timed out (>60s)' : sanitizeDisplayText(err.message)}`
        )
      );
    } finally {
      combined.cleanup();
      setExportingCsvScope(null);
    }
  };

  const loadMemoryEngine = async () => {
    try {
      const ov = await api.getMemoryOverview(false);
      setMemCfg(ov.config);
      setMemHealth(ov.health);
      setMemStats({
        activeCount: ov.stats.activeCount,
        pendingCount: ov.stats.pendingCount,
        supersededCount: ov.stats.supersededCount,
      });
    } catch {
      // non-fatal
    }
  };

  const handleSaveMemoryConfig = async (clearApiKey = false) => {
    if (!memCfg) return;
    setSavingMemCfg(true);
    try {
      const res = await api.saveMemoryConfig({
        providerId: memCfg.providerId,
        autoDistillEnabled: memCfg.autoDistillEnabled,
        preCompactionFlushEnabled: memCfg.preCompactionFlushEnabled,
        injectIntoDailyReview: memCfg.injectIntoDailyReview,
        injectIntoJudgment: memCfg.injectIntoJudgment,
        focusHalfLifeDays: memCfg.focusHalfLifeDays,
        externalHttp: {
          enabled: memCfg.externalHttp.enabled,
          baseUrl: memCfg.externalHttp.baseUrl,
          userId: memCfg.externalHttp.userId,
          timeoutMs: memCfg.externalHttp.timeoutMs,
          dualWriteLocal: memCfg.externalHttp.dualWriteLocal,
          ...(memApiKeyInput.trim() ? { apiKey: memApiKeyInput.trim() } : {}),
          ...(clearApiKey ? { clearApiKey: true } : {}),
        },
      });
      setMemCfg(res.config);
      setMemApiKeyInput('');
      onToast?.('智能体记忆引擎配置已保存（外部凭据已本地加密存储，导出 ZIP 自动脱敏）');
      await loadMemoryEngine();
    } catch (err: any) {
      onToast?.(`保存记忆引擎配置失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setSavingMemCfg(false);
    }
  };

  const handleRebuildMemoryIndex = async () => {
    setRebuildingMemIdx(true);
    try {
      const res = await api.rebuildMemoryIndex();
      onToast?.(
        res.ok
          ? `已重建记忆索引：${res.indexedCount ?? 0} 条`
          : `重建索引失败：${sanitizeDisplayText(res.error) || '未知错误'}`
      );
      await loadMemoryEngine();
    } catch (err: any) {
      onToast?.(`重建记忆索引失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setRebuildingMemIdx(false);
    }
  };

  const handleTestMemoryProvider = async () => {
    setTestingMemProvider(true);
    try {
      await handleSaveMemoryConfig(false);
      const res = await api.testMemoryProvider();
      if (res.ok) {
        onToast?.(`外部记忆存储引擎连通成功！${sanitizeDisplayText(res.message) || ''} (${res.latencyMs ?? 0}ms)`);
      } else {
        onToast?.(`外部记忆存储引擎测试失败：${sanitizeDisplayText(res.error) || '请检查地址与鉴权'}`);
      }
    } catch (err: any) {
      onToast?.(`外部记忆存储引擎测试失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setTestingMemProvider(false);
    }
  };

  useEffect(() => {
    const loadedAtChanged =
      lastLoadedAtRef.current !== null && lastLoadedAtRef.current !== workspace.loadedAt;
    if (!effectiveActive) {
      if (loadedAtChanged) {
        staleRef.current = true;
      }
      return;
    }
    if (lastLoadedAtRef.current === null || staleRef.current || loadedAtChanged) {
      lastLoadedAtRef.current = workspace.loadedAt;
      staleRef.current = false;
      void loadBackups();
      void loadScheduler();
      void loadAuditTrail();
      void loadMemoryEngine();
    }
  }, [effectiveActive, workspace.loadedAt]);

  const handleSaveScheduler = async () => {
    if (!schedCfg) return;
    setSavingSched(true);
    try {
      const res = await api.saveSchedulerConfig(schedCfg);
      setSchedCfg(res.config);
      onToast?.('已保存定时巡检与 Webhook 多通道推送配置！');
      await loadScheduler();
    } catch (err: any) {
      onToast?.(`保存失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setSavingSched(false);
    }
  };

  const handleTestWebhook = async (channel: string) => {
    setRunningSchedTask(`test-${channel}`);
    try {
      if (schedCfg) await api.saveSchedulerConfig(schedCfg);
      const res = await api.testWebhook(channel);
      const r = res.results[0];
      if (r?.ok) onToast?.(`通道 [${channel}] 推送测试成功！请检查手机/群聊消息。`);
      else onToast?.(`通道 [${channel}] 推送失败：${sanitizeDisplayText(r?.error) || '请检查 Webhook 地址'}`);
    } catch (err: any) {
      onToast?.(`测试失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setRunningSchedTask(null);
    }
  };

  const handleRunScanNow = async () => {
    setRunningSchedTask('scan');
    try {
      const res = await api.runSchedulerScanNow();
      onToast?.(`手动巡检完成：命中 ${res.totalAlerts} 条预警（含画线 ${res.drawingAlertCount} 条），新增推送 ${res.freshCount} 条`);
      await loadScheduler();
    } catch (err: any) {
      onToast?.(`巡检失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setRunningSchedTask(null);
    }
  };

  const handleRunPostMarketNow = async () => {
    setRunningSchedTask('post');
    try {
      const res = await api.runPostMarketCaptureNow();
      onToast?.(res.ok ? `${res.date} 盘后任务已完成，分钟行情 ${res.packetBars} 条`
        : `${res.date} 待补跑：${res.failedLabels.join('、')}。再次运行只补未成功的步骤。`);
      await loadScheduler();
    } catch (err: any) {
      onToast?.(`盘后抓取失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setRunningSchedTask(null);
    }
  };

  const handleRunGlobalSyncNow = async () => {
    setRunningSchedTask('global_sync');
    try {
      const res = await api.runGlobalMarketSyncNow('ALL', 14);
      onToast?.(
        res.ok
          ? `已启动港美股成分增量同步后台任务（近 ${res.lookbackDays} 日），完成后港美三因子 B/F 自动生效`
          : '港美股增量同步启动失败'
      );
      await loadScheduler();
    } catch (err: any) {
      onToast?.(`港美股增量同步启动失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setRunningSchedTask(null);
    }
  };

  const handleEnableBrowserNotif = async () => {
    if (typeof Notification === 'undefined') {
      onToast?.('当前浏览器不支持桌面系统通知');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      new Notification('二级投研 · 三库工作台', { body: '浏览器桌面预警通知已开启！' });
      onToast?.('浏览器桌面通知已授权开启');
    } else {
      onToast?.('通知权限未授予，可在浏览器地址栏左侧开启');
    }
  };

  const [pendingRestoreId, setPendingRestoreId] = useState<string | null>(null);
  const [exportingDiag, setExportingDiag] = useState(false);
  const [exportingBackupZip, setExportingBackupZip] = useState(false);
  const [downloadingVolumeIdx, setDownloadingVolumeIdx] = useState<number | null>(null);
  const [lastExportSession, setLastExportSession] = useState<BackupVolumeExportSession | null>(null);
  const [importingBackupZip, setImportingBackupZip] = useState(false);
  const [restoreUploadProgress, setRestoreUploadProgress] = useState<{
    current: number;
    total: number;
    fileName: string;
    uploadedBytes: number;
    totalBytes: number;
    phase: 'uploading' | 'previewing' | 'committing';
  } | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [pendingZipRestore, setPendingZipRestore] = useState<{
    sessionId: string;
    fileNames: string[];
    uploadedFiles: BackupVolumeUploadResult[];
    preview: MultiVolumeRestorePreview;
  } | null>(null);
  const backupZipInputRef = React.useRef<HTMLInputElement | null>(null);

  const triggerBlobDownload = (blob: Blob, fileName: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  };

  const handleDownloadSingleExportVolume = async (
    session: BackupVolumeExportSession,
    volumeIndex: number,
    fallbackName: string
  ) => {
    setDownloadingVolumeIdx(volumeIndex);
    try {
      const { blob, fileName } = await downloadBackupVolumeBlob(session.sessionId, volumeIndex);
      triggerBlobDownload(blob, fileName || fallbackName);
      onToast?.(`已下载备份分卷 ${volumeIndex}/${session.totalVolumes}：${fileName || fallbackName}`);
    } catch (err: any) {
      onToast?.(`下载备份分卷失败：${sanitizeDisplayText(err?.message || String(err))}`);
    } finally {
      setDownloadingVolumeIdx(null);
    }
  };

  const handleExportFullBackupZip = async () => {
    setExportingBackupZip(true);
    setRestoreError(null);
    try {
      const session = await createBackupVolumeExportSession();
      setLastExportSession(session);
      const volumes = [...(session.volumes || [])].sort((a, b) => a.volumeIndex - b.volumeIndex);
      for (let i = 0; i < volumes.length; i += 1) {
        const vol = volumes[i];
        setDownloadingVolumeIdx(vol.volumeIndex);
        const { blob, fileName } = await downloadBackupVolumeBlob(session.sessionId, vol.volumeIndex);
        triggerBlobDownload(blob, fileName || vol.fileName);
        if (i < volumes.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 180));
        }
      }
      onToast?.(
        volumes.length > 1
          ? `已导出全量分卷备份（批次 ${session.backupBatchId}，共 ${volumes.length} 卷，总计 ${formatBytes(session.totalBytes)}；含不可变看图证据仓，不含 API Key）`
          : `已导出全量数据备份：${volumes[0]?.fileName || session.backupBatchId}（含三库 Markdown、研究状态与证据仓，不含 API Key）`
      );
    } catch (err: any) {
      onToast?.(`导出全量备份失败：${sanitizeDisplayText(err?.message || String(err))}`);
    } finally {
      setDownloadingVolumeIdx(null);
      setExportingBackupZip(false);
    }
  };

  const cancelPendingZipRestore = async () => {
    const cur = pendingZipRestore;
    setPendingZipRestore(null);
    if (cur?.sessionId) {
      await deleteBackupVolumeRestoreSession(cur.sessionId);
    }
  };

  const handleSelectBackupZipFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    // Clean any previously open unconfirmed restore session
    if (pendingZipRestore?.sessionId) {
      await deleteBackupVolumeRestoreSession(pendingZipRestore.sessionId);
      setPendingZipRestore(null);
    }

    setRestoreError(null);
    setImportingBackupZip(true);
    const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
    let sessionId: string | null = null;
    try {
      const created = await createBackupVolumeRestoreSession();
      sessionId = created.sessionId;
      const uploadedFiles: BackupVolumeUploadResult[] = [];
      let uploadedBytes = 0;

      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        setRestoreUploadProgress({
          current: i + 1,
          total: files.length,
          fileName: file.name,
          uploadedBytes,
          totalBytes,
          phase: 'uploading',
        });
        const res = await uploadBackupVolumeFile(sessionId, file, file.name);
        uploadedFiles.push(res);
        uploadedBytes += file.size || res.byteLength || 0;
      }

      setRestoreUploadProgress({
        current: files.length,
        total: files.length,
        fileName: files[files.length - 1]?.name || '',
        uploadedBytes: totalBytes,
        totalBytes,
        phase: 'previewing',
      });

      const { preview } = await previewBackupVolumeRestore(sessionId);
      setPendingZipRestore({
        sessionId,
        fileNames: files.map((f) => f.name),
        uploadedFiles,
        preview,
      });
    } catch (err: any) {
      if (sessionId) {
        await deleteBackupVolumeRestoreSession(sessionId);
      }
      const msg = sanitizeDisplayText(err instanceof Error ? err.message : String(err)) || '备份分卷上传或完整性预检失败';
      setRestoreError(msg);
      onToast?.(`分卷备份预检拒绝：${msg}`);
    } finally {
      setRestoreUploadProgress(null);
      setImportingBackupZip(false);
    }
  };

  const executeZipRestore = async () => {
    if (!pendingZipRestore) return;
    const { sessionId, fileNames, preview } = pendingZipRestore;
    setPendingZipRestore(null);
    setRestoreError(null);
    setImportingBackupZip(true);
    setRestoreUploadProgress({
      current: fileNames.length,
      total: fileNames.length,
      fileName: fileNames.join('、'),
      uploadedBytes: 1,
      totalBytes: 1,
      phase: 'committing',
    });
    try {
      const res = await commitBackupVolumeRestore(sessionId, preview.token);
      await loadBackups();
      const label = fileNames.length > 1 ? `${fileNames.length} 个分卷 (${preview.backupBatchId || fileNames[0]})` : fileNames[0];
      const snapCount = Array.isArray(res.restoredEvidenceSnapshots)
        ? res.restoredEvidenceSnapshots.length
        : Number(res.restoredEvidenceSnapshots || 0);
      const blobCount = Array.isArray(res.restoredEvidenceBlobs)
        ? res.restoredEvidenceBlobs.length
        : Number(res.restoredEvidenceBlobs || 0);
      const evidenceNote = snapCount > 0 || blobCount > 0 ? `、${snapCount} 份看图证据快照与 ${blobCount} 个图片 Blob` : '';
      if (res.auditRecorded === false) {
        onRestored(
          t(
            `已从 ${label} 安全还原（原数据已备份为 ${res.preRestoreBackupId}），但审计日志写入失败：${sanitizeDisplayText(res.auditError) || '磁盘受阻'}`,
            `Restored from ${label} (backup ${res.preRestoreBackupId}), but audit log write failed: ${sanitizeDisplayText(res.auditError) || 'disk error'}`
          )
        );
      } else {
        onRestored(
          `已从 ${label} 安全还原 ${res.restoredMarkdown.length} 份三库文档、${res.restoredKb?.length || 0} 份 v2 知识库文件、${res.restoredState.length} 份状态文件${evidenceNote}（原数据已备份为 ${res.preRestoreBackupId}）`
        );
      }
    } catch (err: any) {
      await deleteBackupVolumeRestoreSession(sessionId);
      const msg = sanitizeDisplayText(err?.message || String(err)) || '分卷恢复执行失败';
      setRestoreError(msg);
      onToast?.(`从分卷备份还原失败：${msg}`);
    } finally {
      setRestoreUploadProgress(null);
      setImportingBackupZip(false);
    }
  };

  const handleAudit = async () => {
    setAuditing(true);
    try {
      await onRerunAudit();
    } catch (err: any) {
      onToast?.(
        t(
          `全库质检失败：${sanitizeDisplayText(err?.message) || '请稍后重试'}`,
          `Integrity audit failed: ${sanitizeDisplayText(err?.message) || 'please retry'}`
        )
      );
    } finally {
      setAuditing(false);
    }
  };

  const handleRestore = (backupId: string) => {
    setPendingRestoreId(backupId);
  };

  const executeRestore = async () => {
    if (!pendingRestoreId) return;
    const backupId = pendingRestoreId;
    setPendingRestoreId(null);
    setRestoringId(backupId);
    try {
      const res = await api.restoreBackup(backupId);
      await loadBackups();
      if (res.auditRecorded === false) {
        onRestored(
          t(
            `已从快照 ${backupId} 安全回滚三库文件，但审计日志写入失败：${sanitizeDisplayText(res.auditError) || '磁盘受阻'}`,
            `Rolled back to snapshot ${backupId}, but audit log write failed: ${sanitizeDisplayText(res.auditError) || 'disk error'}`
          )
        );
      } else {
        onRestored(`已从快照 ${backupId} 安全回滚三库文件`);
      }
    } catch (err: any) {
      onToast?.(`回滚失败：${sanitizeDisplayText(err.message)}`);
    } finally {
      setRestoringId(null);
    }
  };

  const handleDownloadDiagnosticZip = async () => {
    setExportingDiag(true);
    const combined = createCombinedTimeoutSignal(60_000);
    try {
      const resp = await fetch('/api/maintenance/diagnostic-zip', {
        headers: { 'X-SRW-Client': 'workbench', ...getWorkspaceHeaders() },
        signal: combined.signal,
      });
      if (!resp.ok) {
        const j = await resp.json().catch(() => ({}));
        throw new Error(j.error || `导出失败 (${resp.status})`);
      }
      const blob = await resp.blob();
      const disp = resp.headers.get('content-disposition') || '';
      const match = disp.match(/filename="([^"]+)"/);
      const nowLocal = new Date();
      const localDateStamp = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;
      const fileName = match?.[1] || `research-workbench-diagnostic-${localDateStamp}.zip`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2500);
      onToast?.(`已导出脱敏诊断包：${fileName}（已自动排除密钥、三库正文与交割单）`);
    } catch (err: any) {
      onToast?.(
        `导出诊断包失败：${combined.didTimeout() ? '请求超时（>60s）' : sanitizeDisplayText(err.message)}`
      );
    } finally {
      combined.cleanup();
      setExportingDiag(false);
    }
  };

  const formatBytes = (n: number) => {
    if (!Number.isFinite(n) || n < 0) return '0 B';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${Math.round(n)} B`;
  };

  return (
    <div className="scroll-page">
      <div className="detail-centered-doc cockpit-canvas">
        <WorkspaceRecoveryBanner
          onRecovered={async () => {
            await loadBackups();
            await onReload?.();
          }}
          onToast={(msg) => onToast?.(msg)}
        />
        {/* 头部命令条（平铺发丝线，单主按钮 + 分段工具组） */}
        <header className="cockpit-header">
          <div className="cockpit-header-main">
            <div className="cockpit-title-row">
              <h2 className="cockpit-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <ShieldCheck size={18} color="var(--navy)" />
                {t('工作模式五 · 三库全量质检、审计与维护中心', 'Governance · Integrity Audit, Trail & Maintenance Center')}
              </h2>
            </div>
            <div className="cockpit-meta-strip">
              <span>
                {t(
                  '遵循质检铁律：默认只读扫描并定位问题，任何修复动作均须经过确认门 Diff 预览并由用户拍板后执行',
                  'Read-only integrity scans by default; all writes pass through Diff Confirmation Gate with atomic backups.'
                )}
              </span>
            </div>
          </div>
          <div className="cockpit-actions">
            <div className="cockpit-action-group" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
              <button
                type="button"
                className="cockpit-seg-btn"
                onClick={() => window.print()}
                title={t('使用机构级打印样式表导出 PDF 报告', 'Print / Export clean institutional PDF')}
              >
                <Printer size={12} /> {t('打印 / 导出 PDF', 'Print PDF')}
              </button>
              <button
                type="button"
                className="cockpit-seg-btn"
                disabled={exportingDiag}
                onClick={handleDownloadDiagnosticZip}
                title={t('一键导出脱敏售后诊断包（自动排除 API Key、私钥、三库正文与交割单）', 'Export sanitized diagnostic ZIP')}
              >
                <ShieldCheck size={12} /> {exportingDiag ? t('打包诊断中...', 'Exporting...') : t('导出脱敏诊断包 (.zip)', 'Diagnostic ZIP')}
              </button>
              <button
                type="button"
                className="cockpit-seg-btn"
                onClick={() => onRequestMutation('maintenance.syncCompanionVersions', {})}
              >
                <Wrench size={12} /> {t('预览同步三库版本互挂', 'Sync Cross-Versions')}
              </button>
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={handleAudit} disabled={auditing}>
              <RefreshCw size={13} /> {auditing ? t('正在扫描...', 'Scanning...') : t('重新全库质检', 'Run Audit')}
            </button>
          </div>
        </header>

        {/* 三库底层架构（KB v2 双模管理） */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h3 className="cockpit-sheet-title">
                <Database size={15} color={isKbV2 ? 'var(--teal)' : 'var(--navy)'} />
                {t('三库存储与检索架构', 'Knowledge Base Storage & Indexing')}
              </h3>
              <span className="cockpit-meta-sep" aria-hidden="true" />
              <span
                className={`cockpit-status mono ${
                  isKbV2
                    ? workspace.kbSummary?.sqliteAvailable === false
                      ? 'cockpit-status-amber'
                      : 'cockpit-status-navy'
                    : 'cockpit-status-muted'
                }`}
                style={{ fontSize: 11.5 }}
              >
                <span
                  className={`cockpit-dot ${
                    isKbV2
                      ? workspace.kbSummary?.sqliteAvailable === false
                        ? 'cockpit-dot-amber'
                        : 'cockpit-dot-teal'
                      : 'cockpit-dot-muted'
                  }`}
                />
                {isKbV2
                  ? workspace.kbSummary?.sqliteAvailable === false
                    ? t('v2 · JSON 降级索引', 'v2 · JSON Index')
                    : t('v2 · 全文索引', 'v2 · Full-Text Index')
                  : t('v1 · 经典单文件', 'v1 · Single-File')}
              </span>
            </div>
            <div className="cockpit-actions">
              {isKbV2 ? (
                <div className="cockpit-action-group" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    disabled={loadingStale}
                    onClick={handleRefreshStale}
                  >
                    <RefreshCw size={12} className={loadingStale ? 'spin' : ''} />{' '}
                    {loadingStale ? t('巡检中...', 'Checking...') : t('刷新时效巡检', 'Refresh Stale Check')}
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={{ color: 'var(--teal)' }}
                    disabled={exportingMonolith}
                    onClick={handleExportMonolith}
                  >
                    <Download size={12} />{' '}
                    {exportingMonolith
                      ? t('编译导出中...', 'Exporting...')
                      : t('一键导出经典单文件兼容快照', 'Export Classic Monolith Snapshot')}
                  </button>
                </div>
              ) : (
                !confirmMigrateV2 && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => setConfirmMigrateV2(true)}
                  >
                    <Sparkles size={13} /> {t('无损升级至多维知识库（原件只读）', 'Upgrade to Multi-Dimensional KB (Read-Only Source)')}
                  </button>
                )
              )}
            </div>
          </div>

          <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {!isKbV2 ? (
              <>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.65 }}>
                  {t(
                    '当前工作空间运行在经典 v1 单文件模式（直接读写现行三库/*.md）。升级至多维知识库后，将获得单卡独立归档、毫秒级全文与关联图谱检索、冲突与反证自动提示、产业链专题视图以及独立复盘验证日志（review-log.jsonl）。',
                    'Workspace is currently in classic v1 single-file mode. Upgrading to multi-dimensional KB unlocks one-file-per-card Markdown + YAML, hybrid full-text & graph search, 1-hop conflict/refuter grounding, living topic views, and append-only review-log.jsonl.'
                  )}
                </div>

                {confirmMigrateV2 && (
                  <div
                    style={{
                      padding: '12px 0',
                      borderTop: '1px solid var(--teal)',
                      borderBottom: '1px solid var(--border)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--teal)', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Layers size={15} />
                      {t('二次确认：执行无损升级至多维知识库（原件只读）', 'Confirm Upgrade to Multi-Dimensional KB')}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                      {t(
                        '系统将严格只读当前现行三库/*.md（原件零修改、SHA-256 保持不变），在工作空间旁新建 kb/ 分卡目录并自动完成全文索引对账与完整性核验。升级后可随时一键逆向导出经典单文件兼容快照。确认继续吗？',
                        'Original v1 Markdown files are strictly read-only (zero modifications). A new kb/ directory and full-text search index will be generated alongside them with full verification. Proceed?'
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={migratingV2}
                        onClick={() => setConfirmMigrateV2(false)}
                      >
                        {t('取消', 'Cancel')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={migratingV2}
                        onClick={handleConfirmMigrateV2}
                      >
                        <Sparkles size={13} />{' '}
                        {migratingV2
                          ? t('正在无损迁移并构建检索索引...', 'Migrating & Indexing...')
                          : t('确认立即无损升级', 'Confirm Upgrade Now')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                {workspace.kbSummary && (
                  <div
                    className="cockpit-grid-6 cockpit-hairline-grid"
                    style={{
                      borderTop: '1px solid var(--border)',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    {[
                      { label: t('图谱节点 (Cards)', 'Nodes'), value: workspace.kbSummary.nodeCount, dot: 'cockpit-dot-navy', color: 'var(--navy)' },
                      { label: t('有向图谱边 (Edges)', 'Edges'), value: workspace.kbSummary.edgeCount, dot: 'cockpit-dot-teal', color: 'var(--teal)' },
                      { label: t('正交标签 (Tags)', 'Tags'), value: workspace.kbSummary.tagCount, dot: 'cockpit-dot-violet', color: 'var(--violet)' },
                      { label: t('标的实体锚 (Entities)', 'Entities'), value: workspace.kbSummary.entityCount, dot: 'cockpit-dot-emerald', color: 'var(--emerald)' },
                      { label: t('复盘实证流水 (Events)', 'Review Events'), value: workspace.kbSummary.reviewEventCount, dot: 'cockpit-dot-amber', color: 'var(--amber)' },
                      { label: t('产业链活视图 (Topics)', 'Topics'), value: workspace.kbSummary.topicCount, dot: 'cockpit-dot-navy', color: 'var(--navy)' },
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        style={{
                          padding: '10px 12px',
                        }}
                      >
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 3, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <span className={`cockpit-dot ${stat.dot}`} />
                          {stat.label}
                        </div>
                        <div className="mono num" style={{ fontSize: 19, fontWeight: 700, color: stat.color }}>
                          {stat.value}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {monolithResult && (
                  <div
                    style={{
                      padding: '10px 0',
                      borderTop: '1px solid var(--emerald)',
                      borderBottom: '1px solid var(--border)',
                      fontSize: 12.5,
                      color: 'var(--text)',
                    }}
                  >
                    <div style={{ fontWeight: 700, color: 'var(--emerald)', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CheckCircle2 size={14} /> {t('单文件兼容快照已导出成功', 'Monolith Compatibility Snapshots Exported')}
                    </div>
                    {monolithResult.methodologySnapshot && (
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        • {monolithResult.methodologySnapshot.path} ({monolithResult.methodologySnapshot.cardCount}{' '}
                        {t('方法论卡', 'rules')} / {monolithResult.methodologySnapshot.conflictCount}{' '}
                        {t('冲突', 'conflicts')} · {formatBytes(monolithResult.methodologySnapshot.bytes)})
                      </div>
                    )}
                    {monolithResult.cognitionSnapshot && (
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        • {monolithResult.cognitionSnapshot.path} ({monolithResult.cognitionSnapshot.cardCount}{' '}
                        {t('认知卡', 'intel cards')} · {formatBytes(monolithResult.cognitionSnapshot.bytes)})
                      </div>
                    )}
                  </div>
                )}

                {/* 完整时效巡检报告（过期 + 到期复核认知卡） */}
                {liveStaleReport && (
                  <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                        marginBottom: 8,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <CalendarClock size={15} color="var(--amber)" />
                        <strong style={{ fontSize: 13.5 }}>
                          {t('认知卡时效巡检全量清单', 'Full Cognition Freshness & Stale Report')}
                        </strong>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {t(`基准日 ${liveStaleReport.asOfDate} · 活跃 ${liveStaleReport.activeTotal} 张`, `As of ${liveStaleReport.asOfDate} · ${liveStaleReport.activeTotal} active`)}
                        </span>
                      </div>
                      <div className="cockpit-action-group" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
                        {(
                          [
                            ['all', `${t('全部', 'All')} (${liveStaleReport.expiredCount + liveStaleReport.checkDueCount})`],
                            ['expired', `${t('已过期', 'Expired')} (${liveStaleReport.expiredCount})`],
                            ['checkDue', `${t('到期巡检', 'Check Due')} (${liveStaleReport.checkDueCount})`],
                          ] as const
                        ).map(([k, label]) => (
                          <button
                            key={k}
                            type="button"
                            className="cockpit-seg-btn"
                            style={{
                              padding: '3px 9px',
                              fontSize: 11.5,
                              ...(staleFilter === k
                                ? {
                                    background:
                                      k === 'expired'
                                        ? 'var(--crimson-soft)'
                                        : k === 'checkDue'
                                        ? 'var(--amber-soft)'
                                        : 'var(--navy-soft)',
                                    color:
                                      k === 'expired'
                                        ? 'var(--crimson)'
                                        : k === 'checkDue'
                                        ? 'var(--amber)'
                                        : 'var(--navy)',
                                  }
                                : {}),
                            }}
                            onClick={() => setStaleFilter(k)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {staleRows.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: 'var(--emerald)', display: 'flex', alignItems: 'center', gap: 6, padding: '8px 2px' }}>
                        <CheckCircle2 size={14} />{' '}
                        {t('当前筛选下无已过期或到期巡检认知卡。', 'No expired or check-due cognition cards in this view.')}
                      </div>
                    ) : (
                      <div style={{ maxHeight: 340, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 4 }}>
                        <table className="cockpit-table">
                          <thead>
                            <tr>
                              <th style={{ width: 92 }}>{t('状态', 'Status')}</th>
                              <th style={{ width: 78 }}>{t('卡号', 'ID')}</th>
                              <th style={{ width: 54 }}>{t('证据', 'Grade')}</th>
                              <th style={{ width: 120 }}>{t('类型', 'Type')}</th>
                              <th style={{ width: 102 }}>{t('有效至', 'Valid Until')}</th>
                              <th style={{ width: 102 }}>{t('下次复核', 'Next Check')}</th>
                              <th>{t('标题摘要', 'Title')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {staleRows.map(({ kind, item }) => {
                              const cid = normalizeCognitionId(item.id);
                              const grade = item.primaryGrade || item.primary_grade || '-';
                              const subKind = item.subKind || item.sub_kind || '-';
                              const validUntil = item.validUntil || item.valid_until || '-';
                              const nextCheck = item.nextCheckDate || item.next_check_date || '-';
                              return (
                                <tr
                                  key={`${kind}-${item.id}`}
                                  className={onOpenEntity ? 'clickable' : undefined}
                                  onClick={() => onOpenEntity?.({ kind: 'cognition', id: cid })}
                                >
                                  <td>
                                    <span
                                      className={`cockpit-status ${kind === 'expired' ? 'cockpit-status-crimson' : 'cockpit-status-amber'}`}
                                      style={{ fontSize: 11.5 }}
                                    >
                                      <span className={`cockpit-dot ${kind === 'expired' ? 'cockpit-dot-crimson' : 'cockpit-dot-amber'}`} />
                                      {kind === 'expired' ? t('已过期', 'Expired') : t('到期巡检', 'Check Due')}
                                    </span>
                                  </td>
                                  <td className="mono" style={{ fontWeight: 700, color: 'var(--teal)' }}>
                                    {item.id}
                                  </td>
                                  <td className="mono" style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>
                                    {grade}
                                  </td>
                                  <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                    {subKind}
                                  </td>
                                  <td
                                    className="mono"
                                    style={{
                                      fontSize: 11.5,
                                      color: kind === 'expired' ? 'var(--crimson)' : 'var(--text-muted)',
                                      fontWeight: kind === 'expired' ? 700 : 400,
                                    }}
                                  >
                                    {validUntil}
                                  </td>
                                  <td
                                    className="mono"
                                    style={{
                                      fontSize: 11.5,
                                      color: kind === 'checkDue' ? 'var(--amber)' : 'var(--text-muted)',
                                      fontWeight: kind === 'checkDue' ? 700 : 400,
                                    }}
                                  >
                                    {nextCheck}
                                  </td>
                                  <td style={{ fontSize: 12.5, color: 'var(--text)' }}>{item.title}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        {/* 机构级三库与交割单 Excel/CSV 一键汇总导出 */}
        <section className="cockpit-sheet">
          <div className="panel-pad" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 7 }}>
                <FileSpreadsheet size={15} color="var(--emerald)" />
                {t('机构级标准数据汇总导出（Excel/CSV · 自动附合规免责页脚）', 'Institutional Summary Exports (Excel/CSV with Disclaimer Footer)')}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                {t('支持按三库全量、方法论卡片、行业认知卡、复盘研判台账或交易交割单分别导出 UTF-8 BOM CSV', 'Export unified or per-module UTF-8 BOM CSV reports compatible with Microsoft Excel')}
              </div>
            </div>
            <div className="cockpit-action-group" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
              {(
                [
                  ['all', t('全量汇总 CSV', 'All Summary CSV')],
                  ['methodology', t('方法论库', 'Methodology')],
                  ['cognition', t('认知库', 'Cognition')],
                  ['ledger', t('复盘台账', 'Ledger')],
                  ['trades', t('交易交割单', 'Trades')],
                ] as const
              ).map(([scope, label]) => (
                <button
                  key={scope}
                  type="button"
                  className="cockpit-seg-btn"
                  style={scope === 'all' ? { color: 'var(--navy)', fontWeight: 700 } : undefined}
                  disabled={exportingCsvScope === scope}
                  onClick={() =>
                    handleDownloadCsv(
                      `/api/maintenance/export-summary-csv?scope=${scope}`,
                      `srw-${scope}.csv`,
                      scope
                    )
                  }
                >
                  <Download size={12} /> {exportingCsvScope === scope ? t('导出中...', 'Exporting...') : label}
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 质检结果摘要与明细 */}
        {audit && (
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title">
                实时质检报告（{new Date(audit.summary.checkedAt).toLocaleString()}）
              </div>
              <div className="cockpit-meta-strip" style={{ gap: '4px 10px' }}>
                <span className={`cockpit-status num ${audit.summary.errorCount ? 'cockpit-status-crimson' : 'cockpit-status-emerald'}`}>
                  <span className={`cockpit-dot ${audit.summary.errorCount ? 'cockpit-dot-crimson' : 'cockpit-dot-emerald'}`} />
                  错误 {audit.summary.errorCount}
                </span>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className={`cockpit-status num ${audit.summary.warningCount ? 'cockpit-status-amber' : 'cockpit-status-muted'}`}>
                  <span className={`cockpit-dot ${audit.summary.warningCount ? 'cockpit-dot-amber' : 'cockpit-dot-muted'}`} />
                  告警 {audit.summary.warningCount}
                </span>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="cockpit-status cockpit-status-navy num">
                  <span className="cockpit-dot cockpit-dot-navy" />
                  提示 {audit.summary.infoCount}
                </span>
              </div>
            </div>

            <div className="panel-pad">
              {/* 通过的检查项（平铺点状列表，消除绿色药丸刷屏） */}
              <div style={{ display: 'flex', gap: '6px 14px', flexWrap: 'wrap', marginBottom: 14 }}>
                {audit.summary.passedChecks.map((pc, i) => (
                  <span
                    key={i}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12,
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <span className="cockpit-dot cockpit-dot-emerald" /> {pc}
                  </span>
                ))}
              </div>

              {audit.issues.length === 0 ? (
                <div style={{ padding: 14, textAlign: 'center', color: 'var(--emerald)', fontWeight: 600, borderTop: '1px solid var(--border)' }}>
                  所有编号、契约字段、跨库引用、目录与三处可信度检查全部通过！
                </div>
              ) : (
                <div className="cockpit-ledger-list">
                  {audit.issues.map((issue) => (
                    <div
                      key={issue.id}
                      className="field-block"
                      style={{ marginBottom: 0, padding: '11px 0' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 5, flexWrap: 'wrap' }}>
                        <div className="cockpit-meta-strip" style={{ gap: '4px 9px' }}>
                          <span
                            className={`cockpit-dot ${
                              issue.severity === 'error'
                                ? 'cockpit-dot-crimson'
                                : issue.severity === 'warning'
                                ? 'cockpit-dot-amber'
                                : 'cockpit-dot-navy'
                            }`}
                          />
                          <span className="mono" style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)' }}>
                            {issue.id}
                          </span>
                          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{issue.category}</span>
                          <span style={{ fontWeight: 700, fontSize: 13.5, color: 'var(--text)' }}>{issue.title}</span>
                        </div>
                        {issue.fixAction === 'sync_companion_versions' && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => onRequestMutation('maintenance.syncCompanionVersions', {})}
                          >
                            预览修复 Diff
                          </button>
                        )}
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 4, paddingLeft: 15 }}>
                        <strong>定位（{issue.target}）：</strong>
                        {issue.detail}
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', paddingLeft: 15 }}>
                        <strong>建议处理：</strong>
                        {issue.suggestion}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* 三库文件技术元数据指纹 */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <h3 className="cockpit-sheet-title">现行三库单一真实源指纹（Markdown 源文件）</h3>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className="cockpit-table">
              <thead>
                <tr>
                  <th>核心库</th>
                  <th>当前版本</th>
                  <th>同步日期</th>
                  <th>体积 / 行数</th>
                  <th>SHA-256 指纹</th>
                </tr>
              </thead>
              <tbody>
                {[
                  { name: '方法论卡片库.md', data: workspace.methodology },
                  { name: '行业前沿认知库.md', data: workspace.cognition },
                  { name: '研判与复盘台账.md', data: workspace.ledger },
                ].map((item) => (
                  <tr key={item.name}>
                    <td style={{ fontWeight: 700 }}>{item.name}</td>
                    <td className="mono" style={{ fontWeight: 700, color: 'var(--navy)' }}>{item.data.meta.version}</td>
                    <td className="mono">{item.data.meta.syncDate || '-'}</td>
                    <td className="mono num">{formatBytes(item.data.fileSize)} · {item.data.lineCount} 行</td>
                    <td className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {item.data.sha256.slice(0, 24)}...
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* P1-3：盘中定时巡检 + 离屏多通道告警推送（飞书/企微/钉钉/Bark）+ 盘后自动快照 */}
        {schedCfg && (
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head">
              <h3 className="cockpit-sheet-title">
                <Bell size={15} color="var(--amber)" />
                盘中定时预警巡检 · 多通道 Webhook 推送 · 盘后自动快照调度器
              </h3>
              <div className="cockpit-actions">
                <div className="cockpit-action-group" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
                  <button type="button" className="cockpit-seg-btn" onClick={handleEnableBrowserNotif}>
                    开启桌面弹窗通知
                  </button>
                  <button type="button" className="cockpit-seg-btn" disabled={runningSchedTask === 'scan'} onClick={handleRunScanNow}>
                    <Play size={12} /> {runningSchedTask === 'scan' ? '扫描中...' : '立即跑一次预警巡检'}
                  </button>
                  <button type="button" className="cockpit-seg-btn" disabled={runningSchedTask === 'post'} onClick={handleRunPostMarketNow}>
                    <Clock size={12} /> {runningSchedTask === 'post' ? '抓数中...' : '立即跑盘后快照落盘'}
                  </button>
                  <button type="button" className="cockpit-seg-btn" disabled={runningSchedTask === 'global_sync'} onClick={handleRunGlobalSyncNow}>
                    <RefreshCw size={12} className={runningSchedTask === 'global_sync' ? 'spin' : ''} /> {runningSchedTask === 'global_sync' ? '启动中...' : '立即增量补港美成分'}
                  </button>
                </div>
                <button type="button" className="btn btn-primary btn-sm" disabled={savingSched} onClick={handleSaveScheduler}>
                  {savingSched ? '保存中...' : '保存调度与推送配置'}
                </button>
              </div>
            </div>

            <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', fontSize: 13 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={schedCfg.enabled}
                    onChange={(e) => setSchedCfg({ ...schedCfg, enabled: e.target.checked })}
                  />
                  启用后台无人值守调度器
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={schedCfg.intradayScanEnabled}
                    onChange={(e) => setSchedCfg({ ...schedCfg, intradayScanEnabled: e.target.checked })}
                  />
                  交易时段自动扫描预警（每
                  <input
                    type="number"
                    min={5}
                    max={60}
                    className="input mono"
                    style={{ width: 58, padding: '2px 6px' }}
                    value={schedCfg.intradayIntervalMin}
                    onChange={(e) => setSchedCfg({ ...schedCfg, intradayIntervalMin: Number(e.target.value) || 15 })}
                  />
                  分钟）
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={schedCfg.postMarketSnapshotEnabled}
                    onChange={(e) => setSchedCfg({ ...schedCfg, postMarketSnapshotEnabled: e.target.checked })}
                  />
                  盘后自动落盘情绪链+1m实盘包（含休眠补跑，15:12）
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={schedCfg.globalMarketSyncEnabled !== false}
                    onChange={(e) => setSchedCfg({ ...schedCfg, globalMarketSyncEnabled: e.target.checked })}
                  />
                  港美股收盘后自动增量补成分（维持 HK/US B/F 三因子
                  {schedCfg.lastHkSyncDate || schedCfg.lastUsSyncDate
                    ? ` · HK ${schedCfg.lastHkSyncDate || '—'} / US ${schedCfg.lastUsSyncDate || '—'}`
                    : ''}
                  ）
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={schedCfg.onlyHighSeverityPush}
                    onChange={(e) => setSchedCfg({ ...schedCfg, onlyHighSeverityPush: e.target.checked })}
                  />
                  仅推送高危(High)信号
                </label>
              </div>

              {/* 多通道 Webhook 配置表（平铺发丝线行，消除嵌套灰盒） */}
              <div style={{ borderTop: '1px solid var(--border)' }}>
                {(
                  [
                    { key: 'feishu', label: '飞书机器人 Webhook', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
                    { key: 'wecom', label: '企业微信机器人 Webhook', placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' },
                    { key: 'dingtalk', label: '钉钉机器人 Webhook', placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
                    { key: 'bark', label: 'Bark (iOS 手机推送地址)', placeholder: 'https://api.day.app/你的Key' },
                    { key: 'custom', label: '自定义 JSON Webhook', placeholder: 'https://your-endpoint.example.com/hook' },
                  ] as const
                ).map((ch) => {
                  const item = schedCfg.webhooks[ch.key];
                  return (
                    <div
                      key={ch.key}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 8,
                        padding: '8px 0',
                        borderBottom: '1px solid var(--border)',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={item.enabled}
                        onChange={(e) =>
                          setSchedCfg({
                            ...schedCfg,
                            webhooks: { ...schedCfg.webhooks, [ch.key]: { ...item, enabled: e.target.checked } },
                          })
                        }
                      />
                      <span style={{ width: 150, fontSize: 12, fontWeight: 600, flexShrink: 0 }}>{ch.label}</span>
                      <input
                        className="input mono"
                        style={{ flex: '1 1 200px', minWidth: 0, fontSize: 11.5, padding: '4px 8px' }}
                        placeholder={ch.placeholder}
                        value={item.url}
                        onChange={(e) =>
                          setSchedCfg({
                            ...schedCfg,
                            webhooks: { ...schedCfg.webhooks, [ch.key]: { ...item, url: e.target.value } },
                          })
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: '3px 8px', fontSize: 11 }}
                        disabled={!item.url.trim() || runningSchedTask === `test-${ch.key}`}
                        onClick={() => handleTestWebhook(ch.key)}
                      >
                        <Send size={11} /> 测试
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* 最近巡检与推送日志 */}
              {schedStatus && schedStatus.logs.length > 0 && (
                <div style={{ paddingTop: 4 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
                    最近调度执行与推送日志（最多保留 50 条）
                  </div>
                  <div style={{ maxHeight: 150, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {schedStatus.logs.slice(0, 12).map((l) => (
                      <div key={l.id} className="mono" style={{ fontSize: 11.5, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 9, color: 'var(--text-secondary)' }}>
                        <span style={{ color: 'var(--text-muted)', flexShrink: 0 }}>{l.time.slice(0, 19).replace('T', ' ')}</span>
                        <span
                          className={`cockpit-status mono ${l.status === 'ok' ? 'cockpit-status-emerald' : 'cockpit-status-crimson'}`}
                          style={{ fontSize: 11, flexShrink: 0 }}
                        >
                          <span className={`cockpit-dot ${l.status === 'ok' ? 'cockpit-dot-emerald' : 'cockpit-dot-crimson'}`} />
                          {l.type}
                        </span>
                        <span style={{ minWidth: 0, flex: '1 1 240px', overflowWrap: 'anywhere' }}>{l.summary}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {/* Open API / Stdio MCP 与 CLI 统一接入中心 */}
        <OpenApiMcpPanel
          projectRoot={workspace.paths.projectRoot}
          isActive={effectiveActive}
          onToast={onToast}
        />

        {/* 机构级结构化操作审计日志时间线（audit-trail.local.jsonl） */}
        <div className="panel">
          <div className="panel-header" style={{ flexWrap: 'wrap', gap: 8 }}>
            <h3 className="panel-title">
              <History size={16} color="var(--navy)" />
              {t(`操作审计日志时间线（共 ${auditTotal} 条）`, `Audit Trail Log (${auditTotal} entries)`)}
            </h3>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                className="select"
                style={{ fontSize: 12, padding: '4px 8px' }}
                value={auditCategory}
                onChange={(e) => {
                  setAuditCategory(e.target.value);
                  loadAuditTrail(e.target.value, auditSearch);
                }}
              >
                <option value="all">{t('全部分类', 'All Categories')}</option>
                <option value="library_mutation">{t('三库写盘', 'Library Writes')}</option>
                <option value="rule_change">{t('规则/红线变更', 'Rule Changes')}</option>
                <option value="trade_import">{t('交易/交割变更', 'Trade Ledger')}</option>
                <option value="backup_restore">{t('备份/还原', 'Backup/Restore')}</option>
                <option value="workspace_switch">{t('工作空间切换', 'Workspace')}</option>
                <option value="license_change">{t('授权变更', 'Licensing')}</option>
              </select>
              <div style={{ position: 'relative' }}>
                <Search size={12} color="var(--text-muted)" style={{ position: 'absolute', left: 8, top: 8 }} />
                <input
                  className="input"
                  style={{ paddingLeft: 24, fontSize: 12, width: 170, height: 28 }}
                  placeholder={t('筛选动作/摘要/ID...', 'Filter action or ID...')}
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') loadAuditTrail(auditCategory, auditSearch);
                  }}
                />
              </div>
              <button type="button" className="btn btn-sm" onClick={() => loadAuditTrail(auditCategory, auditSearch)} disabled={loadingAuditLogs}>
                <RefreshCw size={12} className={loadingAuditLogs ? 'spin' : ''} /> {t('查询', 'Filter')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={exportingCsvScope === 'audit_csv'}
                onClick={() =>
                  handleDownloadCsv(
                    `/api/maintenance/audit-trail/csv?category=${encodeURIComponent(auditCategory)}&q=${encodeURIComponent(auditSearch)}`,
                    'audit-trail.csv',
                    'audit_csv'
                  )
                }
              >
                <Download size={12} /> {t('导出审计 CSV', 'Export Audit CSV')}
              </button>
            </div>
          </div>
          <div className="panel-pad">
            {auditLogs.length === 0 ? (
              <div style={{ padding: '16px 10px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
                {t('暂无匹配的操作审计记录。后续每次写库、规则变更、交割导入与备份回滚均会自动追加记录至此。', 'No audit entries yet. Library mutations, rule changes, trade imports and restores are automatically logged here.')}
              </div>
            ) : (
              <div style={{ maxHeight: 280, overflow: 'auto' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th style={{ width: 150 }}>{t('时间', 'Time')}</th>
                      <th style={{ width: 110 }}>{t('分类', 'Category')}</th>
                      <th style={{ width: 165 }}>{t('动作', 'Action')}</th>
                      <th>{t('变更摘要与涉及对象', 'Summary & Targets')}</th>
                      <th style={{ width: 120 }}>{t('关联快照', 'Snapshot')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditLogs.slice(0, 80).map((row) => (
                      <tr key={row.id}>
                        <td className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {row.timestamp.slice(0, 19).replace('T', ' ')}
                        </td>
                        <td className="mono" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--navy)' }}>
                          {row.category}
                        </td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          {row.action}
                        </td>
                        <td style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
                          <div>{row.summary}</div>
                          {row.targetIds && row.targetIds.length > 0 && (
                            <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                              {row.targetIds.join(', ')}
                            </div>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {row.backupId || '-'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* 智能体长期记忆引擎与开源可插拔 MemoryProvider 槽位 */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h3 className="cockpit-sheet-title">
                <Brain size={15} color="var(--navy)" />
                智能体长期记忆引擎 & 可插拔外部记忆存储引擎（Apache-2.0 开源架构）
              </h3>
              {memHealth && (
                <>
                  <span className="cockpit-meta-sep" aria-hidden="true" />
                  <span className="mono" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--navy)' }}>
                    检索引擎：{memHealth.sqliteAvailable ? '本地全文索引' : '轻量词频检索'}
                  </span>
                </>
              )}
              {memStats && (
                <>
                  <span className="cockpit-meta-sep" aria-hidden="true" />
                  <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    生效 {memStats.activeCount} · 待审红线 {memStats.pendingCount} · 历史演化 {memStats.supersededCount}
                  </span>
                </>
              )}
            </div>
            <div className="cockpit-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={rebuildingMemIdx}
                onClick={handleRebuildMemoryIndex}
              >
                <RefreshCw size={12} className={rebuildingMemIdx ? 'spin' : ''} />
                {rebuildingMemIdx ? '重建中...' : '重建检索索引'}
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={savingMemCfg || !memCfg}
                onClick={() => handleSaveMemoryConfig(false)}
              >
                <Save size={12} /> {savingMemCfg ? '保存中...' : '保存记忆配置'}
              </button>
            </div>
          </div>

          {memCfg && (
            <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                默认零外部服务依赖：人类可读 <code className="mono">agent-memory-core.md</code>（MEMORY.md）与双时态演化日志{' '}
                <code className="mono">agent-memory-episodes.jsonl</code> 作为工作空间私有真源；派生本地记忆检索索引随时可一键重建。所有个人记忆严格隔离于工作空间目录，开源打包与备份自动剥离凭据。
              </div>

              <div className="cockpit-grid-4" style={{ gap: 10 }}>
                <label className="field-block" style={{ marginBottom: 0, cursor: 'pointer', display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <input
                    type="checkbox"
                    style={{ marginTop: 3 }}
                    checked={memCfg.autoDistillEnabled}
                    onChange={(e) => setMemCfg({ ...memCfg, autoDistillEnabled: e.target.checked })}
                  />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 12.5 }}>对话后台自动记忆提炼</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>仅在检测到偏好/红线信号时零阻塞提炼；隐式风控红线必须经审批生效</div>
                  </div>
                </label>

                <label className="field-block" style={{ marginBottom: 0, cursor: 'pointer', display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <input
                    type="checkbox"
                    style={{ marginTop: 3 }}
                    checked={memCfg.preCompactionFlushEnabled}
                    onChange={(e) => setMemCfg({ ...memCfg, preCompactionFlushEnabled: e.target.checked })}
                  />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 12.5 }}>上下文压缩前刷盘（Pre-Compaction Flush）</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>对话滚出 36 条窗口或清空前自动抢救长期记忆</div>
                  </div>
                </label>

                <label className="field-block" style={{ marginBottom: 0, cursor: 'pointer', display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <input
                    type="checkbox"
                    style={{ marginTop: 3 }}
                    checked={memCfg.injectIntoDailyReview}
                    onChange={(e) => setMemCfg({ ...memCfg, injectIntoDailyReview: e.target.checked })}
                  />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 12.5 }}>注入「AI 日度复盘」只读画像</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>对照个人风控红线与高频坏习惯生成定制提醒（与客观盘面隔离）</div>
                  </div>
                </label>

                <label className="field-block" style={{ marginBottom: 0, cursor: 'pointer', display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <input
                    type="checkbox"
                    style={{ marginTop: 3 }}
                    checked={memCfg.injectIntoJudgment}
                    onChange={(e) => setMemCfg({ ...memCfg, injectIntoJudgment: e.target.checked })}
                  />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 12.5 }}>注入「AI 个股研判 / 投委会」只读画像</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>风控合规官自动核对个人单票仓位/乖离底线，不污染客观结论</div>
                  </div>
                </label>
              </div>

              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                    <Plug size={13} style={{ verticalAlign: -2 }} /> 记忆存储引擎（Provider）：
                  </span>
                  <select
                    className="input"
                    style={{ fontSize: 12.5, width: 280, maxWidth: '100%' }}
                    value={memCfg.providerId}
                    onChange={(e) =>
                      setMemCfg({
                        ...memCfg,
                        providerId: e.target.value as 'local_markdown_sqlite' | 'external_http_mem0',
                      })
                    }
                  >
                    <option value="local_markdown_sqlite">内置本地投研记忆引擎（推荐）</option>
                    <option value="external_http_mem0">外部 HTTP 记忆桥接（Mem0 / OpenMemory 自建服务）</option>
                  </select>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>近期关注主线衰减半衰期（天）：</span>
                  <input
                    type="number"
                    min={3}
                    max={365}
                    className="input mono"
                    style={{ width: 72, fontSize: 12 }}
                    value={memCfg.focusHalfLifeDays}
                    onChange={(e) =>
                      setMemCfg({
                        ...memCfg,
                        focusHalfLifeDays: Math.max(3, Math.min(365, Number(e.target.value) || 21)),
                      })
                    }
                  />
                </div>
              </div>

              {memCfg.providerId === 'external_http_mem0' && (
                <div
                  className="field-block"
                  style={{
                    marginBottom: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={memCfg.externalHttp.enabled}
                        onChange={(e) =>
                          setMemCfg({
                            ...memCfg,
                            externalHttp: { ...memCfg.externalHttp, enabled: e.target.checked },
                          })
                        }
                      />
                      <span>启用外部 HTTP Mem0 / OpenMemory 联邦检索与双写（超时自动回退本地引擎）</span>
                    </label>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={testingMemProvider || !memCfg.externalHttp.baseUrl.trim()}
                      onClick={handleTestMemoryProvider}
                    >
                      <Play size={11} /> {testingMemProvider ? '连通测试中...' : '保存并测试连通'}
                    </button>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))', gap: 8 }}>
                    <div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 3 }}>服务地址（Base URL）</div>
                      <input
                        className="input mono"
                        style={{ width: '100%', fontSize: 12 }}
                        placeholder="http://127.0.0.1:8765"
                        value={memCfg.externalHttp.baseUrl}
                        onChange={(e) =>
                          setMemCfg({
                            ...memCfg,
                            externalHttp: { ...memCfg.externalHttp, baseUrl: e.target.value },
                          })
                        }
                      />
                    </div>
                    <div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 3 }}>用户命名空间（user_id）</div>
                      <input
                        className="input mono"
                        style={{ width: '100%', fontSize: 12 }}
                        placeholder="default-trader"
                        value={memCfg.externalHttp.userId}
                        onChange={(e) =>
                          setMemCfg({
                            ...memCfg,
                            externalHttp: { ...memCfg.externalHttp, userId: e.target.value },
                          })
                        }
                      />
                    </div>
                    <div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 3 }}>
                        API Key（本地 AES 加密，ZIP 备份强制脱敏）
                      </div>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <input
                          type="password"
                          className="input mono"
                          style={{ flex: 1, fontSize: 12 }}
                          placeholder={
                            memCfg.externalHttp.hasApiKey
                              ? `已保存 (${memCfg.externalHttp.maskedApiKey})，留空不变`
                              : '可选：输入 Bearer Token'
                          }
                          value={memApiKeyInput}
                          onChange={(e) => setMemApiKeyInput(e.target.value)}
                        />
                        {memCfg.externalHttp.hasApiKey && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ fontSize: 11, color: 'var(--crimson)' }}
                            onClick={() => handleSaveMemoryConfig(true)}
                          >
                            清除
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {/* 安全备份快照与一键回滚 */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <h3 className="cockpit-sheet-title">
              <FolderArchive size={15} color="var(--teal)" />
              全量备份迁移 & 原子写盘自动备份快照
            </h3>
            <div className="cockpit-actions">
              <input
                ref={backupZipInputRef}
                type="file"
                multiple
                accept=".zip,application/zip"
                style={{ display: 'none' }}
                onChange={handleSelectBackupZipFile}
              />
              <div className="cockpit-action-group" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  disabled={importingBackupZip}
                  onClick={() => backupZipInputRef.current?.click()}
                  title="支持多选单卷或分卷备份 ZIP 流式上传，整批核验 SHA-256 与工作区归属后原子切换（还原前自动存留快照）"
                >
                  <Upload size={12} /> {importingBackupZip ? '分卷核验/还原中...' : '从单卷/分卷 ZIP 安全还原'}
                </button>
                <button type="button" className="cockpit-seg-btn" onClick={loadBackups} disabled={loadingBackups}>
                  <RefreshCw size={12} /> 刷新列表
                </button>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={exportingBackupZip}
                onClick={handleExportFullBackupZip}
                title="一键分卷导出当前工作区全部三库 Markdown、本地研究状态与不可变看图证据仓（自动排除 API Key，无 24MB 上限）"
              >
                <FolderArchive size={13} />{' '}
                {exportingBackupZip
                  ? downloadingVolumeIdx != null
                    ? `下载第 ${downloadingVolumeIdx} 卷...`
                    : '打包分卷中...'
                  : '一键导出全量/分卷备份 ZIP'}
              </button>
            </div>
          </div>
          <div className="panel-pad">
            {restoreUploadProgress && (
              <div
                role="status"
                style={{
                  marginBottom: 12,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid color-mix(in srgb, var(--navy) 30%, var(--border))',
                  background: 'var(--bg-soft)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ color: 'var(--navy)' }}>
                    {restoreUploadProgress.phase === 'uploading'
                      ? `正在流式上传备份分卷 (${restoreUploadProgress.current}/${restoreUploadProgress.total})`
                      : restoreUploadProgress.phase === 'previewing'
                      ? '全卷上传完成，正在核验批次号、工作区归属与 SHA-256...'
                      : '正在临时区校验并原子切换恢复...'}
                  </strong>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {restoreUploadProgress.phase === 'uploading'
                      ? `${formatBytes(restoreUploadProgress.uploadedBytes)} / ${formatBytes(restoreUploadProgress.totalBytes)}`
                      : restoreUploadProgress.fileName}
                  </span>
                </div>
                <div className="cockpit-cred-track">
                  <div
                    className="cockpit-cred-fill"
                    style={{
                      width: `${
                        restoreUploadProgress.phase === 'uploading'
                          ? Math.max(
                              8,
                              Math.min(
                                95,
                                Math.round(
                                  (restoreUploadProgress.current / Math.max(1, restoreUploadProgress.total)) * 100
                                )
                              )
                            )
                          : 100
                      }%`,
                      background: 'var(--navy)',
                    }}
                  />
                </div>
                {restoreUploadProgress.phase === 'uploading' && (
                  <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    当前文件：{restoreUploadProgress.fileName}
                  </div>
                )}
              </div>
            )}

            {restoreError && (
              <div
                role="alert"
                style={{
                  marginBottom: 12,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid color-mix(in srgb, var(--crimson) 40%, var(--border))',
                  background: 'color-mix(in srgb, var(--crimson) 7%, var(--bg-soft))',
                  color: 'var(--crimson)',
                  fontSize: 12.5,
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>分卷备份预检 / 还原已拦截（原工作区数据零变更）</strong>
                    <div style={{ marginTop: 2, overflowWrap: 'anywhere' }}>{restoreError}</div>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '2px 5px', color: 'var(--crimson)' }}
                  onClick={() => setRestoreError(null)}
                  aria-label="关闭错误提示"
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {lastExportSession && (
              <div
                style={{
                  marginBottom: 14,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid color-mix(in srgb, var(--teal) 35%, var(--border))',
                  background: 'var(--bg-soft)',
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <CheckCircle2 size={14} color="var(--teal)" />
                    <strong>最近一次分卷导出清单</strong>
                    <span className="badge badge-teal mono" style={{ fontSize: 10.5 }}>
                      批次 {lastExportSession.backupBatchId}
                    </span>
                    <span className="badge badge-navy mono" style={{ fontSize: 10.5 }}>
                      共 {lastExportSession.totalVolumes} 卷 · {formatBytes(lastExportSession.totalBytes)}
                    </span>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                      工作区哈希 {lastExportSession.workspaceHash}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '2px 6px', fontSize: 11 }}
                    onClick={() => setLastExportSession(null)}
                  >
                    收起
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {lastExportSession.volumes.map((vol) => (
                    <div
                      key={vol.volumeIndex}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                        padding: '5px 8px',
                        borderRadius: 6,
                        background: 'var(--bg-elev)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', minWidth: 0 }}>
                        <span className="badge badge-muted mono" style={{ fontSize: 10.5 }}>
                          {vol.volumeIndex}/{lastExportSession.totalVolumes}
                        </span>
                        <span className="mono" style={{ fontWeight: 600, fontSize: 11.5 }}>{vol.fileName}</span>
                        <span className="badge badge-navy" style={{ fontSize: 10 }}>{vol.kind}</span>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {formatBytes(vol.byteLength)}
                        </span>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }} title={vol.sha256}>
                          SHA256: {vol.sha256.slice(0, 16)}…
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: '2px 8px', fontSize: 11 }}
                        disabled={downloadingVolumeIdx === vol.volumeIndex}
                        onClick={() => handleDownloadSingleExportVolume(lastExportSession, vol.volumeIndex, vol.fileName)}
                      >
                        <Download size={11} />
                        {downloadingVolumeIdx === vol.volumeIndex ? '下载中...' : '重新下载'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {backups.length === 0 ? (
              <div style={{ padding: '22px 12px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                尚无写盘历史快照。当你通过工作台确认门执行首次写库时，系统将自动在此保存修改前的完整三库原件快照。
              </div>
            ) : (
              <div className="cockpit-ledger-list">
                {backups.map((b) => (
                  <div
                    key={b.backupId}
                    className="field-block"
                    style={{ marginBottom: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}
                  >
                    <div style={{ flex: 1, minWidth: 'min(100%, 260px)' }}>
                      <div className="cockpit-meta-strip" style={{ gap: '4px 9px', marginBottom: 4 }}>
                        <span className="mono" style={{ fontWeight: 700, fontSize: 12, color: 'var(--teal)' }}>{b.backupId}</span>
                        <span className="cockpit-meta-sep" aria-hidden="true" />
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {new Date(b.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--text)' }}>
                        {b.summary.join('；')}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3 }}>
                        涉及文件：{b.files.map((f) => `${f.label} (${f.versionBefore}→${f.versionAfter})`).join('、')}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={restoringId === b.backupId}
                      onClick={() => handleRestore(b.backupId)}
                    >
                      <RotateCcw size={13} />
                      {restoringId === b.backupId ? '回滚中...' : '恢复此快照'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      {pendingZipRestore && (() => {
        const pv = pendingZipRestore.preview;
        const totalVols = pv.totalVolumes ?? pendingZipRestore.uploadedFiles.length;
        const evSnapCount = pv.counts?.evidenceSnapshots ?? pv.evidenceSnapshotsCount ?? 0;
        const evBlobCount = pv.counts?.evidenceBlobs ?? pv.evidenceBlobsCount ?? 0;
        const mdCount = pv.counts?.markdown;
        const kbCount = pv.counts?.kb;
        const stateCount = pv.counts?.state;
        return (
          <div className="modal-backdrop" onClick={() => void cancelPendingZipRestore()}>
            <div className="modal-box" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <strong style={{ fontSize: 14.5 }}>确认从全量 / 分卷备份 ZIP 安全还原</strong>
              </div>
              <div className="modal-body" style={{ fontSize: 12.5, lineHeight: 1.65, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  {pv.backupBatchId && (
                    <span className="badge badge-teal mono" style={{ fontSize: 11 }}>
                      批次 {pv.backupBatchId}
                    </span>
                  )}
                  <span className="badge badge-navy mono" style={{ fontSize: 11 }}>
                    已核验 {pendingZipRestore.uploadedFiles.length}/{totalVols} 卷
                  </span>
                  {pv.sha256Verified !== false && (
                    <span className="badge badge-emerald mono" style={{ fontSize: 11 }}>
                      <ShieldCheck size={11} /> SHA-256 校验通过
                    </span>
                  )}
                  {pv.workspaceMatch === true && (
                    <span className="badge badge-emerald mono" style={{ fontSize: 11 }}>
                      工作区归属一致
                    </span>
                  )}
                  {pv.workspaceMatch === false && (
                    <span className="badge badge-crimson mono" style={{ fontSize: 11 }}>
                      工作区哈希不一致
                    </span>
                  )}
                </div>

                <div>
                  <div>备份时间：{pv.createdAt || '未知'}</div>
                  <div style={{ overflowWrap: 'anywhere' }}>目标工作区：{pv.workspace}</div>
                  {(pv.workspaceHash || pv.targetWorkspaceHash) && (
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      源工作区哈希：{pv.workspaceHash || '—'} · 当前工作区哈希：{pv.targetWorkspaceHash || '—'}
                    </div>
                  )}
                </div>

                <div
                  className="mono"
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 8,
                    padding: '7px 9px',
                    borderRadius: 6,
                    background: 'var(--bg-soft)',
                    border: '1px solid var(--border)',
                    fontSize: 11.5,
                  }}
                >
                  {mdCount != null && <span>三库文档 <b>{mdCount}</b></span>}
                  {kbCount != null && <span>v2知识库 <b>{kbCount}</b></span>}
                  {stateCount != null && <span>状态文件 <b>{stateCount}</b></span>}
                  <span>看图证据快照 <b>{evSnapCount}</b></span>
                  <span>证据图片Blob <b>{evBlobCount}</b></span>
                </div>

                {pv.kbMode === 'v1' && pv.targetKbMode === 'v2' && (
                  <div style={{ padding: '6px 9px', borderRadius: 6, background: 'var(--bg-soft)', fontSize: 12 }}>
                    本包仅含旧版三库与状态，当前 v2 卡片将保留。
                  </div>
                )}

                {Array.isArray(pv.warnings) && pv.warnings.length > 0 && (
                  <div
                    role="alert"
                    style={{
                      padding: '7px 10px',
                      borderRadius: 6,
                      border: '1px solid color-mix(in srgb, var(--amber) 45%, var(--border))',
                      background: 'color-mix(in srgb, var(--amber) 9%, var(--bg-soft))',
                      color: 'var(--amber)',
                      fontSize: 12,
                    }}
                  >
                    <strong>预检提示：</strong>
                    {pv.warnings.map((w, idx) => (
                      <div key={idx}>• {w}</div>
                    ))}
                  </div>
                )}

                <details>
                  <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                    已上传分卷明细 ({pendingZipRestore.uploadedFiles.length} 卷)
                  </summary>
                  <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 3 }}>
                    {pendingZipRestore.uploadedFiles.map((f, idx) => (
                      <div key={`${f.fileName}-${idx}`} className="mono" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
                        #{idx + 1} {f.fileName} ({formatBytes(f.byteLength)}) · sha256:{f.sha256.slice(0, 16)}…
                      </div>
                    ))}
                  </div>
                </details>

                <div style={{ maxHeight: '34vh', overflow: 'auto', borderTop: '1px solid var(--border)', paddingTop: 6 }}>
                  {(['add', 'replace', 'clear', 'same'] as const).map((key) => {
                    const names = pv.changes?.[key] || [];
                    return (
                      <details key={key}>
                        <summary style={{ cursor: 'pointer' }}>
                          {{ add: '新增', replace: '覆盖', clear: '清理', same: '无变化' }[key]}　{names.length}
                        </summary>
                        {names.map((name) => (
                          <div className="mono" key={name} style={{ overflowWrap: 'anywhere', fontSize: 11 }}>
                            {name}
                          </div>
                        ))}
                      </details>
                    );
                  })}
                </div>
              </div>
              <div className="modal-footer">
                <button type="button" className="btn btn-sm" onClick={() => void cancelPendingZipRestore()}>
                  取消
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void executeZipRestore()}>
                  <RotateCcw size={13} /> 确认原子安全还原
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {pendingRestoreId && (
        <div className="modal-backdrop" onClick={() => setPendingRestoreId(null)}>
          <div className="modal-box" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong style={{ fontSize: 14.5 }}>确认恢复历史快照</strong>
            </div>
            <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
              确认从快照 <strong className="mono">{pendingRestoreId}</strong> 恢复对应三库文件吗？回滚前系统仍会自动备份当前版本，确保可逆。
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-sm" onClick={() => setPendingRestoreId(null)}>
                取消
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={executeRestore}>
                <RotateCcw size={13} /> 确认回滚
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
