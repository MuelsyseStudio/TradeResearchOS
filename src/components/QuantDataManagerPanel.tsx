import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Database,
  Download,
  FolderOpen,
  Gauge,
  HardDrive,
  Layers,
  Loader2,
  RefreshCw,
  Square,
  Trash2,
  Upload,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { quantV2 } from '../services/quant-v2-client';
import type { KronosPredictResult, KronosStatus } from '../types/quant-v2';
import { describeIncompleteSync } from '../utils/manualSyncResult';
import { useVirtualWindow, VirtualTableSpacerRow } from './VirtualList';
import { CRYPTO_ENABLED, IS_CN_EDITION, IS_PARTNER_EDITION } from '../config/edition';
import type {
  BackgroundJobDetail,
  BackgroundJobSummary,
  QuantAccelMode,
  QuantBenchmarkResult,
  QuantDataSummary,
  QuantEnvStatus,
  QuantUniverseDayCoverage,
  QuantUniverseSummary,
  QuantUniverseSyncResult,
} from '../types';

interface UniverseCardDef {
  id: string;
  market: 'CN' | 'US' | 'HK';
  label: string;
  approx: string;
  desc: string;
}

const CN_UNIVERSE_CARDS: UniverseCardDef[] = [
  { id: 'cn_hs300', market: 'CN', label: '沪深300', approx: '~300只', desc: 'A股核心大盘蓝筹与行业龙头' },
  { id: 'cn_zz500', market: 'CN', label: '中证500', approx: '~500只', desc: '中盘成长因子增强主战场' },
  { id: 'cn_zz1000', market: 'CN', label: '中证1000', approx: '~1000只', desc: '小盘量化选股与反转Alpha池' },
  { id: 'cn_sh', market: 'CN', label: '上证指数', approx: '~2239只', desc: '上交所官方全样本广度与参与度池' },
  { id: 'cn_cyb', market: 'CN', label: '创业板指', approx: '100只', desc: '国证官方创业板核心成长广度池' },
  { id: 'cn_kc50', market: 'CN', label: '科创50', approx: '50只', desc: '中证官方硬科技龙头广度池' },
  { id: 'cn_tech', market: 'CN', label: '双创科技', approx: '创业板+科创板', desc: '高弹性成长与硬科技横截面' },
  { id: 'cn_etf', market: 'CN', label: 'A股核心ETF', approx: '宽基/行业/债金', desc: '行业轮动与风险平价大类配置' },
  { id: 'cn_all', market: 'CN', label: '沪深全 A 股', approx: '按日期取实际名录', desc: '包含所选区间内上市、退市的沪深普通 A 股' },
];

const US_UNIVERSE_CARDS: UniverseCardDef[] = [
  { id: 'us_sp500', market: 'US', label: '标普500', approx: '~500只', desc: '美股大盘核心基准与多因子池' },
  { id: 'us_ndx100', market: 'US', label: '纳指100', approx: '~100只', desc: '美股头部科技与成长龙头池' },
  { id: 'us_dji', market: 'US', label: '道琼斯', approx: '30只', desc: '道指30蓝筹权重广度池' },
  { id: 'us_sox', market: 'US', label: '费城半导体', approx: '30只', desc: 'PHLX 半导体30景气广度池' },
  { id: 'us_iwm', market: 'US', label: '罗素2000', approx: '~1950只', desc: 'iShares 官方罗素2000美股小盘广度池' },
  { id: 'us_etf', market: 'US', label: '行业/防御ETF池', approx: '宽基+11行业+债金', desc: 'SPY/QQQ/XL*/GLD/TLT/SHY 风险平价' },
  { id: 'us_core', market: 'US', label: '美股核心池', approx: 'SP500+NDX+DJI+SOX+ETF', desc: '一键同步美股四大指数与跨资产池' },
];

const HK_UNIVERSE_CARDS: UniverseCardDef[] = [
  { id: 'hk_hsi', market: 'HK', label: '恒生指数', approx: '~95只', desc: '港股大盘蓝筹广度与参与度池' },
  { id: 'hk_hstech', market: 'HK', label: '恒生科技', approx: '30只', desc: '港股互联网与硬科技30龙头池' },
  { id: 'hk_hscei', market: 'HK', label: '国企指数', approx: '50只', desc: '恒生中国企业50成分广度池' },
  { id: 'hk_core', market: 'HK', label: '港股核心池', approx: '恒指+恒科+国企', desc: '一键同步港股三大宽基全部成分股' },
];

const KronosPilotCard: React.FC<{ envAvailable?: boolean; onToast: (msg: string) => void }> = ({ envAvailable, onToast }) => {
  const [status, setStatus] = useState<KronosStatus | null>(null);
  const [modelName, setModelName] = useState('kronos-mini');
  const [symbolsText, setSymbolsText] = useState('000001.SZ,600519.SH,300750.SZ');
  const [predLen, setPredLen] = useState(5);
  const [autoDownload, setAutoDownload] = useState(true);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<KronosPredictResult | null>(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!envAvailable) return;
    quantV2.kronosStatus().then(setStatus).catch(() => {});
  }, [envAvailable]);

  const handlePredict = async () => {
    const syms = symbolsText.split(/[,\s;，]+/).map((s) => s.trim()).filter(Boolean);
    if (!syms.length) {
      setErr('请输入至少 1 个本地已入库的标的代码');
      return;
    }
    setRunning(true);
    setErr('');
    try {
      const res = await quantV2.kronosPredict({ symbols: syms, market: 'CN', modelName, predLen, autoDownload });
      setResult(res);
      quantV2.kronosStatus().then(setStatus).catch(() => {});
      onToast(`Kronos (${res.modelName} @ ${res.device}) 完成 ${res.items.length} 只标的推理，耗时 ${res.elapsedMs} ms`);
    } catch (e: any) {
      setErr(e?.message || 'Kronos 推理失败');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="panel" style={{ padding: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Cpu size={16} color="var(--teal)" />
          <div>
            <div style={{ fontWeight: 700, fontSize: 13.5 }}>
              Kronos 金融 K 线基座模型试点（严格因果 · 可选因子 <code className="mono">kronos_pred_5d</code>）
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {status
                ? `PyTorch ${status.torchVersion || '未安装'} · 设备 ${status.cudaAvailable ? `${status.gpuName} (${status.vramGb ?? '?'} GB)` : status.device || '不可用'} · 预训练保守截断日 ${status.pretrainCutoff}`
                : '纯 PyTorch + 原生 safetensors 零新增依赖推理，支持在多因子实验室勾选 kronos_pred_5d 接入 PIT + 3截点未来函数检验'}
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {status?.models.map((m) => (
            <span key={m.name} className={`badge mono ${m.cached ? 'badge-emerald' : ''}`} style={{ fontSize: 10.5 }} title={m.desc}>
              {m.name} ({m.params}) {m.cached ? '已缓存' : `~${m.approxMb}MB`}
            </span>
          ))}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(200px, 2fr) 150px 90px auto auto', gap: 8, alignItems: 'end' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
          <span style={{ color: 'var(--text-muted)' }}>A 股代码（逗号分隔，从本地 DuckDB 读取最近 90 日 K 线）</span>
          <input className="input mono" value={symbolsText} onChange={(e) => setSymbolsText(e.target.value)} placeholder="000001.SZ,600519.SH" />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
          <span style={{ color: 'var(--text-muted)' }}>权重规格</span>
          <select className="input" value={modelName} onChange={(e) => setModelName(e.target.value)}>
            <option value="kronos-mini">kronos-mini (4.1M)</option>
            <option value="kronos-small">kronos-small (24.7M)</option>
            <option value="kronos-base">kronos-base (102.3M)</option>
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
          <span style={{ color: 'var(--text-muted)' }}>预测天数</span>
          <input className="input mono" type="number" min={1} max={20} value={predLen} onChange={(e) => setPredLen(Number(e.target.value) || 5)} />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, paddingBottom: 7, cursor: 'pointer' }}>
          <input type="checkbox" checked={autoDownload} onChange={(e) => setAutoDownload(e.target.checked)} />
          <span>缺权重自动缓存</span>
        </label>
        <button type="button" className="btn btn-primary btn-sm" disabled={running || !envAvailable} onClick={handlePredict}>
          {running ? <Loader2 size={12} className="spin" /> : <Zap size={12} />}
          {running ? 'GPU推理中...' : '运行因果预测'}
        </button>
      </div>

      {err && <div style={{ marginTop: 8, fontSize: 12, color: 'var(--crimson)' }}>{err}</div>}
      {result && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6 }}>
            模型 <strong className="mono">{result.modelName}</strong> · 设备 <strong className="mono">{result.device}</strong> · 耗时 <strong className="mono">{result.elapsedMs} ms</strong>（确定性解码，可复现）
          </div>
          {result.dataQualityFlags.length > 0 && (
            <div style={{ marginBottom: 6, padding: '6px 10px', borderRadius: 6, background: 'rgba(245,158,11,0.12)', fontSize: 11.5, color: 'var(--amber)' }}>
              {result.dataQualityFlags.map((f) => <div key={f.code}>{f.message}</div>)}
            </div>
          )}
          {result.items.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table className="data-table mono" style={{ width: '100%', fontSize: 11.5 }}>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'left' }}>标的</th>
                    <th style={{ textAlign: 'left' }}>截止日</th>
                    <th style={{ textAlign: 'right' }}>最新收盘</th>
                    <th style={{ textAlign: 'right' }}>T+{result.predLen} 预测收盘</th>
                    <th style={{ textAlign: 'right' }}>预测期末收益</th>
                    <th style={{ textAlign: 'right' }}>预测均值收益</th>
                  </tr>
                </thead>
                <tbody>
                  {result.items.map((it) => (
                    <tr key={it.symbol}>
                      <td style={{ fontFamily: 'var(--font-sans)' }}><strong>{it.symbol}</strong> {it.name !== it.symbol ? it.name : ''}</td>
                      <td>{it.asOfDate}</td>
                      <td style={{ textAlign: 'right' }}>{it.lastClose.toFixed(2)}</td>
                      <td style={{ textAlign: 'right' }}>{it.predictedEndClose.toFixed(2)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: it.predictedReturnPct >= 0 ? 'var(--crimson)' : 'var(--emerald)' }}>
                        {it.predictedReturnPct >= 0 ? '+' : ''}{it.predictedReturnPct.toFixed(2)}%
                      </td>
                      <td style={{ textAlign: 'right', color: it.predictedMeanReturnPct >= 0 ? 'var(--crimson)' : 'var(--emerald)' }}>
                        {it.predictedMeanReturnPct >= 0 ? '+' : ''}{it.predictedMeanReturnPct.toFixed(2)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {result.skipped.length > 0 && (
            <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
              已跳过：{result.skipped.map((s) => `${s.symbol}（${s.reason}）`).join('；')}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

async function quantApiFetch<T>(url: string, options?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'X-SRW-Client': 'workbench',
      ...((options?.headers as Record<string, string>) || {}),
    },
  });
  const text = await resp.text();
  let data: any = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (!resp.ok) throw new Error(`服务端响应异常 (${resp.status})：${text.slice(0, 140)}`);
      throw new Error('服务端返回了非 JSON 数据');
    }
  }
  if (!resp.ok) {
    throw new Error(data.message || data.error || `请求失败 (${resp.status})`);
  }
  return data as T;
}

function defaultTwoYearsAgo(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 2);
  return d.toISOString().slice(0, 10);
}

interface QuantDataManagerPanelProps {
  env: QuantEnvStatus | null;
  summary: QuantDataSummary | null;
  activeSyncJob: BackgroundJobDetail | null;
  watchlistSymbols: { cn: string[]; us: string[]; hk: string[]; crypto: string[] };
  onSyncJobStarted: (jobId: string) => void;
  onCancelJob: (jobId: string) => void;
  onDataDirSaved: (nextEnv: QuantEnvStatus) => void;
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

const MARKET_FILTERS = CRYPTO_ENABLED
  ? (['ALL', 'CN', 'US', 'HK', 'CRYPTO', 'FUT'] as const)
  : (['ALL', 'CN', 'US', 'HK', 'FUT'] as const);

export const QuantDataManagerPanel: React.FC<QuantDataManagerPanelProps> = ({
  env,
  summary,
  activeSyncJob,
  watchlistSymbols,
  onSyncJobStarted,
  onCancelJob,
  onDataDirSaved,
  onRefresh,
  onToast,
}) => {
  const [marketFilter, setMarketFilter] = useState<string>('ALL');
  const [coverageDate, setCoverageDate] = useState('');
  const [dayCoverage, setDayCoverage] = useState<QuantUniverseDayCoverage[]>([]);
  const [coverageMessage, setCoverageMessage] = useState('');
  const coverageByPool = useMemo(() => new Map(dayCoverage.map((row) => [row.universeId, row])), [dayCoverage]);

  useEffect(() => {
    setDayCoverage([]);
    if (summary?.writeLocked || activeSyncJob?.status === 'running') {
      setCoverageMessage('行情库正在写入，任务结束后重新核验');
      return;
    }
    if (!summary?.ok) {
      setCoverageMessage('行情库尚未就绪');
      return;
    }
    const controller = new AbortController();
    setCoverageMessage('正在核验日线覆盖');
    api.getQuantUniverseDayCoverage(coverageDate, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDayCoverage(result.pools);
      setCoverageMessage(result.writeLocked ? '行情库正在写入，任务结束后重新核验' :
        result.ok ? '' : '暂时无法读取日线覆盖');
    }).catch(() => {
      if (!controller.signal.aborted) setCoverageMessage('暂时无法读取日线覆盖');
    });
    return () => controller.abort();
  }, [coverageDate, summary, activeSyncJob?.status]);
  const [syncMarket, setSyncMarket] = useState<string>('CN');
  const [syncSymbolsText, setSyncSymbolsText] = useState<string>('000300.SH, 300308.SZ, 002384.SZ');
  const [syncStart, setSyncStart] = useState<string>('2024-11-01');
  const [syncEnd, setSyncEnd] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [syncFreq, setSyncFreq] = useState<string>('1d');
  const [syncSource, setSyncSource] = useState<string>('auto');
  const [forceFull, setForceFull] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // 私募全市场股票池断点同步参数
  const [univStart, setUnivStart] = useState<string>(defaultTwoYearsAgo);
  const [univEnd, setUnivEnd] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [univBatchSize, setUnivBatchSize] = useState<number>(50);
  const [univResume, setUnivResume] = useState<boolean>(true);
  const [univForce, setUnivForce] = useState<boolean>(false);
  const [univLiveRefresh, setUnivLiveRefresh] = useState<boolean>(false);
  const [univMaxSymbols, setUnivMaxSymbols] = useState<string>('');
  const [submittingUniverseId, setSubmittingUniverseId] = useState<string | null>(null);

  // CSV / Parquet 离线导入
  const [csvSymbol, setCsvSymbol] = useState<string>('');
  const [csvMarket, setCsvMarket] = useState<string>('CN');
  const [csvFreq, setCsvFreq] = useState<string>('1d');
  const [csvName, setCsvName] = useState<string>('');
  const [csvFilePath, setCsvFilePath] = useState<string>('');
  const [csvVolMult, setCsvVolMult] = useState<string>('1');
  const [importingCsv, setImportingCsv] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [indexUniverse, setIndexUniverse] = useState('cn_hs300');
  const [indexSource, setIndexSource] = useState('');
  const [indexFile, setIndexFile] = useState<File | null>(null);

  // 自定义数据目录
  const [dataDirDraft, setDataDirDraft] = useState<string>(env?.dataDir || '');
  const [savingDir, setSavingDir] = useState<boolean>(false);

  // SEC EDGAR contact: the user's own name and email, required before any US filing download.
  const { t } = useI18n();
  const [secNameDraft, setSecNameDraft] = useState<string>(env?.config?.secContactName || '');
  const [secEmailDraft, setSecEmailDraft] = useState<string>(env?.config?.secContactEmail || '');
  const [savingSec, setSavingSec] = useState<boolean>(false);

  // 硬件加速配置（CPU 多核 + Numba JIT + GPU CUDA 自动切换 + 常驻内存面板缓存）
  const [accelMode, setAccelMode] = useState<QuantAccelMode>(env?.config?.accelMode || 'auto');
  const [accelWorkers, setAccelWorkers] = useState<number>(env?.config?.accelWorkers ?? 0);
  const [accelNumba, setAccelNumba] = useState<boolean>(env?.config?.accelNumba !== false);
  const [accelWorkerCache, setAccelWorkerCache] = useState<boolean>(env?.config?.accelWorkerCache !== false);
  const [savingAccel, setSavingAccel] = useState<boolean>(false);
  const [clearingCache, setClearingCache] = useState<boolean>(false);
  const [runningBenchmark, setRunningBenchmark] = useState<boolean>(false);
  const [benchmarkResult, setBenchmarkResult] = useState<QuantBenchmarkResult | null>(null);

  useEffect(() => {
    if (env?.dataDir) setDataDirDraft(env.dataDir);
    if (env?.config) {
      setAccelMode(env.config.accelMode || 'auto');
      setAccelWorkers(env.config.accelWorkers ?? 0);
      setAccelNumba(env.config.accelNumba !== false);
      setAccelWorkerCache(env.config.accelWorkerCache !== false);
    }
  }, [env?.dataDir, env?.config?.accelMode, env?.config?.accelWorkers, env?.config?.accelNumba, env?.config?.accelWorkerCache]);

  const handleSaveAccelConfig = async (overrides?: Partial<{
    accelMode: QuantAccelMode;
    accelWorkers: number;
    accelNumba: boolean;
    accelWorkerCache: boolean;
  }>) => {
    const nextPatch = {
      accelMode: overrides?.accelMode ?? accelMode,
      accelWorkers: overrides?.accelWorkers ?? accelWorkers,
      accelNumba: overrides?.accelNumba ?? accelNumba,
      accelWorkerCache: overrides?.accelWorkerCache ?? accelWorkerCache,
    };
    setSavingAccel(true);
    try {
      const next = await api.saveQuantConfig(nextPatch);
      onDataDirSaved(next);
      onToast(`硬件加速配置已更新：${next.hardware?.autoRoutingSummary || nextPatch.accelMode}`);
    } catch (err: any) {
      onToast(`保存加速配置失败：${err.message || err}`);
    } finally {
      setSavingAccel(false);
    }
  };

  const handleClearWarmCache = async () => {
    setClearingCache(true);
    try {
      const res = await api.clearQuantWorkerCache();
      onToast(`已清空常驻量化内核缓存（释放 ${res.cleared ?? 0} 份内存行情面板）`);
      onRefresh();
    } catch (err: any) {
      onToast(`清空缓存失败：${err.message || err}`);
    } finally {
      setClearingCache(false);
    }
  };

  const handleRunHardwareBenchmark = async () => {
    if (!env?.available) {
      onToast('Python 量化环境尚未就绪，请先完成初始化');
      return;
    }
    setRunningBenchmark(true);
    try {
      const res = await api.runQuantHardwareBenchmark({ days: 1000, stocks: 1000 });
      setBenchmarkResult(res);
      onToast('硬件加速基准测速完成，可对照查看 CPU 多核+JIT 与 GPU CUDA 实测提速');
    } catch (err: any) {
      onToast(`硬件测速失败：${err.message || err}`);
    } finally {
      setRunningBenchmark(false);
    }
  };

  const items = summary?.items || [];
  const [symbolQuery, setSymbolQuery] = useState('');
  const deferredSymbolQuery = useDeferredValue(symbolQuery);
  const symbolTableScrollRef = useRef<HTMLDivElement | null>(null);
  const [releasingFabric, setReleasingFabric] = useState(false);

  const filteredItems = useMemo(() => {
    const q = deferredSymbolQuery.trim().toLowerCase();
    return items.filter((it) => {
      if (marketFilter !== 'ALL' && it.market !== marketFilter) return false;
      if (!q) return true;
      return (
        String(it.symbol || '').toLowerCase().includes(q) ||
        String(it.name || '').toLowerCase().includes(q) ||
        String(it.boardType || '').toLowerCase().includes(q)
      );
    });
  }, [items, marketFilter, deferredSymbolQuery]);

  const symbolWin = useVirtualWindow({
    itemCount: filteredItems.length,
    itemHeight: 34,
    overscan: 8,
    threshold: 50,
    scrollRef: symbolTableScrollRef,
    defaultViewportHeight: 460,
    headerOffset: 36,
  });
  const visibleSymbolItems = symbolWin.isVirtualized
    ? filteredItems.slice(symbolWin.startIndex, symbolWin.endIndex)
    : filteredItems;

  const universeMap = useMemo(() => {
    const rawList = summary?.universes ?? [];
    const map = new Map<string, QuantUniverseSummary>();
    for (const u of rawList) {
      if (u && u.universeId) map.set(u.universeId, u);
    }
    return map;
  }, [summary]);

  const isSyncRunning = activeSyncJob?.status === 'running' || activeSyncJob?.status === 'queued';
  const overseasPublicFeed = !IS_CN_EDITION && !IS_PARTNER_EDITION;
  const incompleteManualSync = activeSyncJob?.kind === 'quant_sync' && activeSyncJob.status === 'completed'
    ? describeIncompleteSync(activeSyncJob.result) : '';
  const universeSync = activeSyncJob?.kind === 'quant_universe_sync' && activeSyncJob.status === 'completed'
    ? (activeSyncJob.result as QuantUniverseSyncResult | null)?.summary
    : undefined;
  const partialUniverseSync = universeSync?.status === 'partial' || (universeSync?.failedCount ?? 0) > 0;

  const triggerUniverseSync = async (card: UniverseCardDef) => {
    if (!env?.available) {
      onToast('Python 量化环境尚未就绪，请先初始化隔离环境');
      return;
    }
    setSubmittingUniverseId(card.id);
    try {
      const maxNum = univMaxSymbols.trim() ? Math.trunc(Number(univMaxSymbols)) : undefined;
      const res = await api.startQuantUniverseSync({
        universeId: card.id, start: univStart, end: univEnd,
        batchSize: Math.max(1, Math.min(500, univBatchSize)), resume: univResume,
        force: univForce, liveRefresh: univLiveRefresh, maxSymbols: maxNum,
      });
      onSyncJobStarted(res.job.id);
      onToast(`已启动股票池断点同步：${card.label}${maxNum ? ` (试跑前${maxNum}只)` : ''}`);
    } catch (err: any) {
      onToast(`股票池同步启动失败：${err.message || err}`);
    } finally {
      setSubmittingUniverseId(null);
    }
  };

  const triggerFundamentalsSync = async (universeId = 'stored_cn', forceFlag = false) => {
    if (!env?.available) {
      onToast('本地量化环境尚未就绪，请先初始化隔离环境');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.startQuantFundamentalsSync({
        universeId,
        resume: !forceFlag,
        force: forceFlag,
      });
      onSyncJobStarted(res.job.id);
      onToast(`已启动批量财报季报同步：${res.job.title}（同步后即可使用披露ROE/营收增速/毛利率多因子选股）`);
    } catch (err: any) {
      onToast(`启动财报同步失败：${err.message || err}`);
    } finally {
      setSubmitting(false);
    }
  };

  const triggerSync = async (symbols: string[] | string, mkt?: string, forceFlag = false) => {
    if (!overseasPublicFeed && mkt && mkt !== 'CN' && syncSource !== 'custom_rest') {
      onToast('该市场可从已获授权的 CSV/Parquet 导入，或在数据通道中选择自有 REST 行情源。');
      return;
    }
    if (!env?.available) {
      onToast('Python 量化环境尚未就绪，请先初始化隔离环境');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.startQuantDataSync({
        symbols,
        market: mkt || undefined,
        start: syncStart,
        end: syncEnd,
        freq: syncFreq,
        source: syncSource,
        force: forceFlag,
      });
      onSyncJobStarted(res.job.id);
      onToast(`已启动历史行情增量同步任务：${res.job.title}`);
    } catch (err: any) {
      onToast(`同步启动失败：${err.message || err}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveDataDir = async () => {
    if (!dataDirDraft.trim()) return;
    setSavingDir(true);
    try {
      const next = await api.saveQuantConfig({ dataDir: dataDirDraft.trim() });
      onDataDirSaved(next);
      onRefresh();
      onToast(`本地历史行情仓目录已更新至 ${next.dataDir}`);
    } catch (err: any) {
      onToast(`保存目录失败：${err.message || err}`);
    } finally {
      setSavingDir(false);
    }
  };

  const handleSaveSecContact = async () => {
    setSavingSec(true);
    try {
      const next = await api.saveQuantConfig({ secContactName: secNameDraft.trim(), secContactEmail: secEmailDraft.trim() });
      onDataDirSaved(next);
      onToast(
        secEmailDraft.trim()
          ? t('已保存 SEC EDGAR 联系人', 'SEC EDGAR contact saved')
          : t('已清除 SEC EDGAR 联系人，美股财报下载将暂停', 'SEC EDGAR contact cleared; US filing downloads are paused')
      );
    } catch (err: any) {
      onToast(`${t('保存 SEC 联系人失败', 'Could not save the SEC contact')}：${err.message || err}`);
    } finally {
      setSavingSec(false);
    }
  };

  const handleCsvFileUpload = async (file: File) => {
    if (!csvSymbol.trim()) {
      onToast('请先填写目标标的代码（例如 300308.SZ 或 NVDA.US）再上传 CSV');
      return;
    }
    setImportingCsv(true);
    try {
      const csvText = await file.text();
      const res = await api.importQuantCsv({
        symbol: csvSymbol.trim(),
        market: csvMarket,
        freq: csvFreq,
        csvText,
        fileName: file.name,
        volumeMultiplier: Number(csvVolMult) || 1,
        name: csvName.trim() || undefined,
      });
      onToast(`离线导入完成：${res.result?.symbol || csvSymbol} 入库 ${res.result?.rows || 0} 条行情、${res.result?.actionRows || 0} 条公司行动、${res.result?.statusRows || 0} 条历史 ST`);
      onRefresh();
    } catch (err: any) {
      onToast(`CSV 导入失败：${err.message || err}`);
    } finally {
      setImportingCsv(false);
    }
  };

  const importIndexHistory = async () => {
    if (!indexFile || !indexSource.trim()) return;
    if (indexFile.size > 35 * 1024 * 1024) {
      onToast('CSV 超过 35 MB，可使用量化引擎 import-constituents 从本地文件导入。');
      return;
    }
    setImportingCsv(true);
    try {
      const result = await api.importQuantConstituents({
        universeId: indexUniverse, source: indexSource.trim(), csvText: await indexFile.text(),
      });
      onToast(`历史成分已导入 · ${result.intervalCount} 段 · ${result.source}`);
      onRefresh();
    } catch (err: any) {
      onToast(`成分导入失败 · ${err.message || err}`);
    } finally {
      setImportingCsv(false);
    }
  };

  const handleLocalPathImport = async () => {
    if (!csvSymbol.trim() || !csvFilePath.trim()) {
      onToast('请填写标的代码与本地 CSV/Parquet 文件绝对路径');
      return;
    }
    setImportingCsv(true);
    try {
      const res = await api.importQuantCsv({
        symbol: csvSymbol.trim(),
        market: csvMarket,
        freq: csvFreq,
        filePath: csvFilePath.trim(),
        volumeMultiplier: Number(csvVolMult) || 1,
        name: csvName.trim() || undefined,
      });
      onToast(`本地文件导入成功：${res.result?.symbol || csvSymbol} 入库 ${res.result?.rows || 0} 条行情、${res.result?.actionRows || 0} 条公司行动、${res.result?.statusRows || 0} 条历史 ST`);
      onRefresh();
    } catch (err: any) {
      onToast(`本地导入失败：${err.message || err}`);
    } finally {
      setImportingCsv(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* 顶部概览 & 磁盘配置 */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Database size={18} color="var(--navy)" />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>本地多市场历史行情数据仓</div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                所有回测严格只读本地历史行情仓，绝不编造历史 K 线；已支持自动增量续传与跨市场基准校验
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="badge badge-navy mono">
              <HardDrive size={11} /> {summary?.dbSizeMb ?? 0} MB · {summary?.totalSeries ?? 0} 序列
            </span>
            <span
              className={`badge ${(summary?.fundamentalsSummary?.quarterlySymbolsCount || 0) >= 50 ? 'badge-emerald' : 'badge-amber'} mono`}
              title="本地财报库已同步季报的标的数（用于披露ROE、营收增速、毛利率多因子选股）"
            >
              财报季报 {summary?.fundamentalsSummary?.quarterlySymbolsCount ?? 0} 只
            </span>
            {(CRYPTO_ENABLED ? (['CN', 'US', 'CRYPTO'] as const) : (['CN', 'US'] as const)).map((mk) => (
              <span
                key={mk}
                className={`badge ${summary?.benchmarksReady?.[mk] ? 'badge-emerald' : 'badge-amber'}`}
                style={{ fontSize: 11 }}
              >
                {summary?.benchmarksReady?.[mk] ? <CheckCircle2 size={11} /> : null}
                {mk} 基准{summary?.benchmarksReady?.[mk] ? '就绪' : '待同步'}
              </span>
            ))}
            <button type="button" className="btn btn-sm" onClick={onRefresh}>
              <RefreshCw size={12} /> 刷新仓况
            </button>
          </div>
        </div>

        {/* 存储路径自定义 */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12, flexWrap: 'wrap' }}>
          <FolderOpen size={14} color="var(--text-muted)" />
          <span style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>数据目录 (dataDir)：</span>
          <input
            type="text"
            className="input mono"
            style={{ flex: '1 1 320px', fontSize: 12 }}
            value={dataDirDraft}
            onChange={(e) => setDataDirDraft(e.target.value)}
            placeholder="默认 quant_data/，可改到 D:\QuantData 等大空间磁盘"
          />
          <button type="button" className="btn btn-sm" onClick={handleSaveDataDir} disabled={savingDir}>
            {savingDir ? <Loader2 size={12} className="spin" /> : null} 保存路径
          </button>
          {typeof env?.diskFreeGb === 'number' && (
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }} className="mono">
              剩余磁盘 {env.diskFreeGb} GB
            </span>
          )}
        </div>

        {/* SEC EDGAR contact (needed for US fundamentals) */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>
            {t('SEC EDGAR 联系人：', 'SEC EDGAR contact:')}
          </span>
          <input
            type="text"
            className="input"
            style={{ flex: '0 1 180px', fontSize: 12 }}
            value={secNameDraft}
            onChange={(e) => setSecNameDraft(e.target.value)}
            placeholder={t('您的姓名或机构', 'Your name or organization')}
            maxLength={80}
          />
          <input
            type="email"
            className="input mono"
            style={{ flex: '1 1 220px', fontSize: 12 }}
            value={secEmailDraft}
            onChange={(e) => setSecEmailDraft(e.target.value)}
            placeholder={t('您本人的联系邮箱', 'Your own contact email')}
            maxLength={254}
          />
          <button type="button" className="btn btn-sm" onClick={handleSaveSecContact} disabled={savingSec}>
            {savingSec ? <Loader2 size={12} className="spin" /> : null} {t('保存联系人', 'Save contact')}
          </button>
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)', flexBasis: '100%' }}>
            {t(
              '美股财报来自 SEC EDGAR，SEC 要求每个自动请求附带真实联系人。仅保存在本机，只随发往 sec.gov 的请求发送。',
              'US fundamentals come from SEC EDGAR, which asks every automated client to identify itself with a real contact. It stays on this computer and is only sent with requests to sec.gov.'
            )}
          </span>
        </div>
      </div>

      {/* 计算引擎与硬件加速（CPU 多核 + Numba JIT + GPU CUDA 按需自动切换） */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Zap size={17} color="var(--navy)" />
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5 }}>计算引擎与硬件加速（CPU / GPU 按需自动切换）</div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                {env?.hardware?.autoRoutingSummary ||
                  '智能调度：事件撮合与滚动验证使用 CPU 多核并行 + Numba JIT；大矩阵多因子中性化与批量权重海选自动切换 GPU CUDA。'}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {env?.hardware && (
              <span className="badge badge-navy mono" style={{ fontSize: 11 }}>
                <Cpu size={11} /> CPU {env.hardware.cpuPhysicalCores || Math.max(1, Math.floor((env.hardware.cpuCount || 1) / 2))}核/{env.hardware.cpuCount}线程
                {env.hardware.ramTotalGb ? ` · ${env.hardware.ramTotalGb}GB` : ''}
              </span>
            )}
            <span
              className={`badge ${env?.hardware?.numba?.installed ? 'badge-emerald' : 'badge-amber'} mono`}
              style={{ fontSize: 11 }}
            >
              Numba JIT {env?.hardware?.numba?.installed ? `v${env.hardware.numba.version || 'OK'}` : '未安装'}
            </span>
            <span
              className={`badge ${env?.hardware?.gpu?.available ? 'badge-emerald' : ''} mono`}
              style={{ fontSize: 11 }}
              title={env?.hardware?.gpu?.error || undefined}
            >
              {env?.hardware?.gpu?.available
                ? `GPU ${env.hardware.gpu.deviceName} (${env.hardware.gpu.vramGb ?? '?'}GB · ${env.hardware.gpu.smArch || 'CUDA'})`
                : 'GPU CUDA 未检测到（自动 CPU 回退）'}
            </span>
            {env?.workerStatus?.running && (
              <span className="badge badge-emerald mono" style={{ fontSize: 11 }}>
                热内核 PID {env.workerStatus.pid} · 缓存 {env.workerStatus.cache?.entries ?? 0}/{env.workerStatus.cache?.maxEntries ?? 3}（命中 {env.workerStatus.cache?.hits ?? 0}）
              </span>
            )}
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))',
            gap: 10,
            marginTop: 12,
            padding: 10,
            borderRadius: 8,
            background: 'var(--bg-subtle)',
            border: '1px solid var(--border)',
          }}
        >
          <div>
            <label className="field-label">硬件加速模式</label>
            <select
              className="input"
              value={accelMode}
              onChange={(e) => setAccelMode(e.target.value as QuantAccelMode)}
            >
              <option value="auto">智能自动（CPU多核+JIT / 大矩阵自动切GPU）</option>
              <option value="cpu">仅 CPU 加速（多核并行 + Numba JIT）</option>
              <option value="gpu">优先 GPU 加速（大中小矩阵均尽量走 CUDA）</option>
              <option value="off">关闭加速（单核纯 NumPy 兼容基准）</option>
            </select>
          </div>

          <div>
            <label className="field-label">WFO / 网格并行核心数</label>
            <select
              className="input mono"
              value={accelWorkers}
              onChange={(e) => setAccelWorkers(Number(e.target.value) || 0)}
            >
              <option value={0}>自动推荐（{env?.hardware?.recommendedWorkers ?? 4} 核）</option>
              {[1, 2, 4, 6, 8, 12, 16, 24]
                .filter((n) => n <= Math.max(16, env?.hardware?.cpuCount || 16))
                .map((n) => (
                  <option key={n} value={n}>
                    {n} 个并行进程
                  </option>
                ))}
            </select>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 6, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={accelNumba}
                disabled={accelMode === 'off'}
                onChange={(e) => setAccelNumba(e.target.checked)}
              />
              启用 Numba JIT 编译（技术指标 & 面板循环）
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={accelWorkerCache}
                disabled={accelMode === 'off'}
                onChange={(e) => setAccelWorkerCache(e.target.checked)}
              />
              启用常驻计算内核 & 内存行情面板缓存
            </label>
          </div>

          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={savingAccel}
              onClick={() => handleSaveAccelConfig()}
            >
              {savingAccel ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
              保存加速设置
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={runningBenchmark || !env?.available}
              onClick={handleRunHardwareBenchmark}
              title="实测当前主机 纯NumPy vs CPU多核+Numba vs GPU CUDA 耗时与精度误差"
            >
              {runningBenchmark ? <Loader2 size={12} className="spin" /> : <Gauge size={12} />}
              {runningBenchmark ? '测速中...' : '一键硬件测速'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={clearingCache}
              onClick={handleClearWarmCache}
              title="释放常驻 Python 进程中缓存的内存行情面板与显存缓存"
            >
              {clearingCache ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
              清缓存
            </button>
          </div>
        </div>

        {benchmarkResult && (
          <div style={{ marginTop: 10, overflowX: 'auto' }}>
            <table className="data-table mono" style={{ width: '100%', fontSize: 11.5 }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left' }}>测速项目</th>
                  <th style={{ textAlign: 'right' }}>纯基准耗时</th>
                  <th style={{ textAlign: 'right' }}>CPU 多核+JIT</th>
                  <th style={{ textAlign: 'right' }}>GPU CUDA</th>
                  <th style={{ textAlign: 'right' }}>最高提速</th>
                  <th style={{ textAlign: 'left' }}>自动路由推荐</th>
                  <th style={{ textAlign: 'right' }}>数值最大误差</th>
                </tr>
              </thead>
              <tbody>
                {benchmarkResult.benchmarks.map((row) => {
                  const err = row.maxAbsDiffGpu ?? row.maxAbsDiffCpu;
                  return (
                    <tr key={row.id}>
                      <td style={{ fontFamily: 'var(--font-sans)' }}>{row.label}</td>
                      <td style={{ textAlign: 'right' }}>{row.baselineMs.toFixed(1)} ms</td>
                      <td style={{ textAlign: 'right' }}>
                        {row.cpuAccelMs != null ? `${row.cpuAccelMs.toFixed(1)} ms` : '—'}
                      </td>
                      <td style={{ textAlign: 'right', color: row.gpuAccelMs != null ? 'var(--emerald)' : 'var(--text-muted)' }}>
                        {row.gpuAccelMs != null ? `${row.gpuAccelMs.toFixed(1)} ms` : '不适用/无GPU'}
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--emerald)' }}>
                        {row.speedup}x
                      </td>
                      <td style={{ fontFamily: 'var(--font-sans)' }}>{row.recommended}</td>
                      <td style={{ textAlign: 'right', color: 'var(--text-muted)' }}>
                        {err != null ? err.toExponential(1) : '0.0'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Kronos 金融 K 线基座模型试点（RTX CUDA） */}
      <KronosPilotCard envAvailable={env?.available} onToast={onToast} />

      {/* 财报季报一键批量同步（解锁 披露ROE / 营收增速 / 毛利率 本地多因子选股） */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 13.5 }}>股票池财报季报一键批量同步（解锁 披露ROE / 营收增速 / 毛利率）</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              当前本地财报库已入库 <strong className="mono">{summary?.fundamentalsSummary?.quarterlySymbolsCount ?? 0}</strong> 只标的季报
              {summary?.fundamentalsSummary?.latestReportDate ? `（最新报告期 ${summary.fundamentalsSummary.latestReportDate}）` : ''}。
              续传跳过已取得最近结束报告期的标的，其余继续核验新披露，供多因子选股使用。
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={submitting || isSyncRunning}
              onClick={() => triggerFundamentalsSync('stored_cn', false)}
            >
              {submitting ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
              一键补齐当前已入库 A 股财报（断点续传）
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={submitting || isSyncRunning}
              onClick={() => triggerFundamentalsSync('cn_hs300', false)}
            >
              同步沪深300财报
            </button>
          </div>
        </div>
      </div>

      {/* 私募全市场股票池一键断点同步 */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Layers size={16} color="var(--navy)" />
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5 }}>私募全市场股票池一键断点同步</div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                按股票池分批下载日线、行业分类与市场基准并写入断点检查点（sync_checkpoints），中断可续传，供多因子动态调仓与全市场 PIT 选股直接调用
              </div>
            </div>
          </div>
          {isSyncRunning && activeSyncJob && (
            <button type="button" className="btn btn-sm" style={{ color: 'var(--crimson)' }} onClick={() => onCancelJob(activeSyncJob.id)}>
              <Square size={12} /> 停止当前同步
            </button>
          )}
        </div>

        {/* 股票池同步参数控制行 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(138px, 1fr))',
            gap: 8,
            marginBottom: 10,
            padding: 10,
            borderRadius: 8,
            background: 'var(--bg-subtle)',
            border: '1px solid var(--border)',
          }}
        >
          <div>
            <label className="field-label">起始日期</label>
            <input type="date" className="input mono" value={univStart} onChange={(e) => setUnivStart(e.target.value)} />
          </div>
          <div>
            <label className="field-label">结束日期</label>
            <input type="date" className="input mono" value={univEnd} onChange={(e) => setUnivEnd(e.target.value)} />
          </div>
          <div>
            <label className="field-label">批大小 (batchSize)</label>
            <input
              type="number"
              className="input mono"
              min={5}
              max={500}
              value={univBatchSize}
              onChange={(e) => setUnivBatchSize(Math.max(5, Math.min(500, Number(e.target.value) || 50)))}
            />
          </div>
          <div>
            <label className="field-label">快速试跑上限 (maxSymbols)</label>
            <select className="input" value={univMaxSymbols} onChange={(e) => setUnivMaxSymbols(e.target.value)}>
              <option value="">全部成分股</option>
              <option value="50">50 只快速试跑</option>
              <option value="200">200 只中等验证</option>
              <option value="500">500 只深度验证</option>
            </select>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 5, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input type="checkbox" checked={univResume} onChange={(e) => setUnivResume(e.target.checked)} />
              断点续传 (resume)
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input type="checkbox" checked={univLiveRefresh} onChange={(e) => setUnivLiveRefresh(e.target.checked)} />
              刷新在线成分股 (liveRefresh)
            </label>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 5, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input type="checkbox" checked={univForce} onChange={(e) => setUnivForce(e.target.checked)} />
              强制重刷 (忽略旧断点)
            </label>
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              已建池 {universeMap.size} 组
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            日线覆盖核验日期
            <input type="date" className="input mono" value={coverageDate} onChange={(e) => setCoverageDate(e.target.value)} />
          </label>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>留空时显示各市场最近一个有日线的日期</span>
          {coverageMessage && <span role="status" style={{ fontSize: 11 }}>{coverageMessage}</span>}
        </div>

        {/* CN / US / HK 一键股票池卡片 */}
        {[
          { title: 'A 股股票池 (CN · 中证/国证名册 + BaoStock 交易日历)', cards: CN_UNIVERSE_CARDS },
          ...(overseasPublicFeed
            ? [
                { title: '美股股票池 (US · 标普/纳指/道指/费半/ETF)', cards: US_UNIVERSE_CARDS },
                { title: '港股股票池 (HK · 恒生指数/恒生科技/国企指数)', cards: HK_UNIVERSE_CARDS },
              ]
            : []),
        ].map((group) => (
          <div key={group.title} style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 6 }}>
              {group.title}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 245px), 1fr))', gap: 8 }}>
              {group.cards.map((card) => {
                const stat = universeMap.get(card.id);
                const synced = stat?.syncedCount ?? 0;
                const coverage = coverageByPool.get(card.id);
                const hasDatedRoster = coverage && (coverage.basis === 'lifecycle' || coverage.basis === 'interval' ||
                  coverage.snapshotDate === coverage.date);
                const fullySynced = coverage?.session === 'open' && hasDatedRoster &&
                  coverage.expected > 0 && coverage.present === coverage.expected;
                const isThisSubmitting = submittingUniverseId === card.id;
                return (
                  <div
                    key={card.id}
                    style={{
                      padding: '9px 10px',
                      borderRadius: 8,
                      border: `1px solid ${fullySynced ? 'color-mix(in srgb, var(--emerald) 45%, var(--border))' : 'var(--border)'}`,
                      background: 'var(--surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      gap: 6,
                    }}
                  >
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontWeight: 700, fontSize: 12.5 }}>{card.label}</span>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          {card.approx}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.35 }}>
                        {card.desc}
                      </div>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginTop: 2 }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                        <span
                          className={`badge mono ${fullySynced ? 'badge-emerald' : coverage?.session === 'open' ? 'badge-amber' : ''}`}
                          style={{ fontSize: 10.5, width: 'fit-content' }}
                        >
                          {coverage
                            ? coverage.session === 'open'
                              ? `实有 ${coverage.present} / 应有 ${coverage.expected} · 停牌 ${coverage.suspended}`
                              : coverage.session === 'closed' ? '该日休市' : '该日期交易状态待核'
                            : '该池暂无日线覆盖结果'}
                        </span>
                        {coverage && (
                          <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                            {coverage.date}{coverage.snapshotDate ? ` · 成分快照 ${coverage.snapshotDate}`
                              : coverage.basis === 'current' ? ' · 按现存名册核对' : ''}
                          </span>
                        )}
                        {stat?.updatedAt && (
                          <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                            {String(stat.updatedAt).slice(0, 16).replace('T', ' ')}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm ${fullySynced ? '' : 'btn-primary'}`}
                        disabled={Boolean(submittingUniverseId) || submitting || isSyncRunning}
                        onClick={() => triggerUniverseSync(card)}
                        title={`一键同步 ${card.label} (${card.id})`}
                      >
                        {isThisSubmitting ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                        {synced > 0 ? (univResume && !univForce ? '续传' : '同步') : '同步'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        {/* 活跃同步任务实时进度条与日志（股票池断点同步） */}
        {activeSyncJob && activeSyncJob.kind === 'quant_universe_sync' && (
          <div
            style={{
              marginTop: 6,
              padding: 10,
              borderRadius: 8,
              background: 'var(--bg-subtle)',
              border: '1px solid var(--border)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 6 }}>
              <span style={{ fontWeight: 600 }}>
                {activeSyncJob.status === 'queued'
                  ? '排队等待写锁：'
                  : activeSyncJob.status === 'running'
                  ? '正在同步：'
                  : activeSyncJob.status === 'completed'
                  ? partialUniverseSync
                    ? '部分完成：'
                    : '同步完成：'
                  : '同步状态：'}
                {activeSyncJob.stage || activeSyncJob.title}
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span className="mono">{Math.round(activeSyncJob.pct || 0)}%</span>
                {isSyncRunning && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ padding: '2px 8px', fontSize: 11, color: 'var(--crimson)' }}
                    onClick={() => onCancelJob(activeSyncJob.id)}
                  >
                    终止同步（保留断点）
                  </button>
                )}
              </span>
            </div>
            <div style={{ height: 6, borderRadius: 4, background: 'var(--border)', overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.min(100, Math.max(4, activeSyncJob.pct || 0))}%`,
                  height: '100%',
                  background: activeSyncJob.status === 'failed' ? 'var(--crimson)' : partialUniverseSync ? 'var(--amber)' : 'var(--emerald)',
                  transition: 'width 0.25s ease',
                }}
              />
            </div>
            {universeSync && (
              <div role="status" style={{ marginTop: 8, fontSize: 12, color: 'var(--text-secondary)' }}>
                新增 {universeSync.syncedCount} 只 · 已同步 {universeSync.skippedCount} 只 · 失败 {universeSync.failedCount} 只
                {partialUniverseSync && (
                  <details style={{ marginTop: 4 }}>
                    <summary>失败样本与原因 · 可继续断点同步</summary>
                    <ul>{universeSync.failedSamples?.map(({ symbol, error }) => <li key={symbol}>{symbol} · {error}</li>)}</ul>
                  </details>
                )}
              </div>
            )}
            {activeSyncJob.logs && activeSyncJob.logs.length > 0 && (
              <div
                className="mono"
                style={{
                  marginTop: 8,
                  maxHeight: 96,
                  overflowY: 'auto',
                  fontSize: 11,
                  color: 'var(--text-secondary)',
                  lineHeight: 1.5,
                }}
              >
                {activeSyncJob.logs.slice(-8).map((l, idx) => (
                  <div key={idx} style={{ color: l.level === 'error' ? 'var(--crimson)' : l.level === 'warn' || l.level === 'warning' ? 'var(--amber)' : undefined }}>
                    [{l.level}] {l.msg}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 一键免费数据包 & 自定义同步面板 */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 10 }}>一键同步历史 K 线（支持增量续传与免费/付费多源切换）</div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={submitting || isSyncRunning}
            onClick={() => {
              const list = Array.from(new Set(['000300.SH', '300308.SZ', '002384.SZ', ...watchlistSymbols.cn.slice(0, 10)]));
              triggerSync(list, 'CN', false);
            }}
          >
            <Download size={13} /> A股基础包（沪深300 + 自选股）
          </button>
          {overseasPublicFeed && <>
          <button
            type="button"
            className="btn btn-sm"
            disabled={submitting || isSyncRunning}
            onClick={() => {
              const list = Array.from(new Set(['SPY.US', 'NVDA.US', 'AAPL.US', ...watchlistSymbols.us.slice(0, 6)]));
              triggerSync(list, 'US', false);
            }}
          >
            <Download size={13} /> 美股基础包（SPY + NVDA + 自选）
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={submitting || isSyncRunning}
            onClick={() => {
              const list = Array.from(new Set(['00700.HK', '09988.HK', '02800.HK', ...watchlistSymbols.hk.slice(0, 5)]));
              triggerSync(list, 'HK', false);
            }}
          >
            <Download size={13} /> 港股基础包（盈富 + 腾讯 + 阿里）
          </button>
          </>}
          {!overseasPublicFeed && <span className="field-label">港美股可导入已获授权的 CSV/Parquet，或使用自有 REST 行情源。</span>}
          {CRYPTO_ENABLED && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={submitting || isSyncRunning}
              onClick={() => {
                const list = Array.from(new Set(['BTC_USDT.CRYPTO', 'ETH_USDT.CRYPTO', ...watchlistSymbols.crypto.slice(0, 4)]));
                triggerSync(list, 'CRYPTO', false);
              }}
            >
              <Download size={13} /> Crypto 基础包（BTC / ETH 24×7）
            </button>
          )}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, marginBottom: 10 }}>
          <div>
            <label className="field-label">市场类型</label>
            <select className="input" value={syncMarket} onChange={(e) => setSyncMarket(e.target.value)}>
              <option value="CN">CN · A股</option>
              <option value="US">US · 美股</option>
              <option value="HK">HK · 港股</option>
              {CRYPTO_ENABLED && <option value="CRYPTO">CRYPTO · 加密</option>}
              <option value="FUT">FUT · 期货</option>
            </select>
          </div>
          <div>
            <label className="field-label">起始日期</label>
            <input type="date" className="input mono" value={syncStart} onChange={(e) => setSyncStart(e.target.value)} />
          </div>
          <div>
            <label className="field-label">结束日期</label>
            <input type="date" className="input mono" value={syncEnd} onChange={(e) => setSyncEnd(e.target.value)} />
          </div>
          <div>
            <label className="field-label">K 线周期</label>
            <select className="input" value={syncFreq} onChange={(e) => setSyncFreq(e.target.value)}>
              <option value="1d">日线 (1d)</option>
              <option value="60m">60分钟 (60m)</option>
              <option value="15m">15分钟 (15m)</option>
              <option value="5m">5分钟 (5m)</option>
            </select>
          </div>
          <div>
            <label className="field-label">数据通道</label>
            <select className="input" value={syncSource} onChange={(e) => setSyncSource(e.target.value)}>
              <option value="auto">{overseasPublicFeed ? '自动选择可用行情源' : '沪深行情 (BaoStock)'}</option>
              {overseasPublicFeed && <option value="eastmoney">腾讯/东财镜像（日线）</option>}
              {overseasPublicFeed && <option value="yfinance">yfinance（海外）</option>}
              <option value="tushare">Tushare Pro (复用数据源Token)</option>
              <option value="custom_rest">自定义付费 REST 网关</option>
            </select>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            type="text"
            className="input mono"
            style={{ flex: '1 1 320px' }}
            value={syncSymbolsText}
            onChange={(e) => setSyncSymbolsText(e.target.value)}
            placeholder={CRYPTO_ENABLED ? '输入逗号分隔代码，如 000300.SH, 300308.SZ 或 NVDA.US, SPY.US 或 BTC_USDT.CRYPTO' : '输入逗号分隔代码，如 000300.SH, 300308.SZ 或 NVDA.US, SPY.US 或 00700.HK'}
          />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={forceFull} onChange={(e) => setForceFull(e.target.checked)} />
            强制全量重刷
          </label>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={submitting || isSyncRunning}
            onClick={() => triggerSync(syncSymbolsText, syncMarket, forceFull)}
          >
            {submitting || isSyncRunning ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
            同步上述标的
          </button>
          {isSyncRunning && activeSyncJob && (
            <button type="button" className="btn btn-sm" style={{ color: 'var(--crimson)' }} onClick={() => onCancelJob(activeSyncJob.id)}>
              <Square size={12} /> 停止同步
            </button>
          )}
        </div>

        {/* 同步实时进度条与日志 */}
        {activeSyncJob && activeSyncJob.kind !== 'quant_universe_sync' && (
          <div
            style={{
              marginTop: 10,
              padding: 10,
              borderRadius: 8,
              background: 'var(--bg-subtle)',
              border: '1px solid var(--border)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
              <span style={{ fontWeight: 600 }}>
                {incompleteManualSync || (
                  <>{activeSyncJob.status === 'queued'
                      ? '排队等待写锁：'
                      : activeSyncJob.status === 'running'
                      ? '正在同步：'
                      : activeSyncJob.status === 'completed'
                      ? '同步完成：'
                      : '同步状态：'}
                    {activeSyncJob.stage || activeSyncJob.title}</>
                )}
              </span>
              <span className="mono">{Math.round(activeSyncJob.pct || 0)}%</span>
            </div>
            <div style={{ height: 6, borderRadius: 4, background: 'var(--border)', overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.min(100, Math.max(4, activeSyncJob.pct || 0))}%`,
                  height: '100%',
                  background: activeSyncJob.status === 'failed' ? 'var(--crimson)' : incompleteManualSync ? 'var(--amber)' : 'var(--emerald)',
                  transition: 'width 0.25s ease',
                }}
              />
            </div>
            {activeSyncJob.logs && activeSyncJob.logs.length > 0 && (
              <div
                className="mono"
                style={{
                  marginTop: 8,
                  maxHeight: 96,
                  overflowY: 'auto',
                  fontSize: 11,
                  color: 'var(--text-secondary)',
                  lineHeight: 1.5,
                }}
              >
                {activeSyncJob.logs.slice(-8).map((l, idx) => (
                  <div key={idx} style={{ color: l.level === 'error' ? 'var(--crimson)' : l.level === 'warn' ? 'var(--amber)' : undefined }}>
                    [{l.level}] {l.msg}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 已入库历史序列清单（虚拟化滚动，5,500+ 标的常驻 <800 DOM 节点） */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontWeight: 700, fontSize: 13.5 }}>已入库本地 K 线序列 ({filteredItems.length})</div>
            <input
              className="input mono"
              style={{ width: 200, height: 26, fontSize: 11.5, padding: '2px 8px' }}
              placeholder="秒搜代码 / 名称 / 板块..."
              value={symbolQuery}
              onChange={(e) => setSymbolQuery(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 26, fontSize: 11 }}
              disabled={releasingFabric}
              title="手动释放常驻内存张量底座与 GPU 缓存"
              onClick={async () => {
                setReleasingFabric(true);
                try {
                  await api.releaseQuantFabric(true);
                  onToast('已释放常驻行情内存底座与 GPU 显存缓存');
                } catch (err: any) {
                  onToast(`释放缓存失败：${err?.message || err}`);
                } finally {
                  setReleasingFabric(false);
                }
              }}
            >
              {releasingFabric ? <Loader2 size={11} className="spin" /> : <Trash2 size={11} />}
              释放常驻内存
            </button>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            {MARKET_FILTERS.map((mk) => (
              <button
                key={mk}
                type="button"
                className={`btn btn-sm ${marketFilter === mk ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setMarketFilter(mk)}
              >
                {mk === 'ALL' ? '全部' : mk}
                {mk !== 'ALL' && summary?.marketsCount?.[mk] ? ` (${summary.marketsCount[mk]})` : ''}
              </button>
            ))}
          </div>
        </div>

        {filteredItems.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
            当前筛选下尚无已同步的历史序列，点击上方「基础包」按钮即可 10 秒免费下载入库。
          </div>
        ) : (
          <div ref={symbolTableScrollRef} style={{ overflowX: 'auto', maxHeight: 460, overflowY: 'auto' }}>
            <table className="data-table" style={{ width: '100%', fontSize: 12 }}>
              <thead style={{ position: 'sticky', top: 0, zIndex: 2, background: 'var(--bg-sidebar)' }}>
                <tr>
                  <th>标的代码</th>
                  <th>名称</th>
                  <th>市场/板块</th>
                  <th>周期</th>
                  <th>日期覆盖区间</th>
                  <th style={{ textAlign: 'right' }}>K线条数</th>
                  <th>来源</th>
                  <th>最小手数</th>
                  <th>更新时间</th>
                </tr>
              </thead>
              <tbody>
                <VirtualTableSpacerRow colSpan={9} height={symbolWin.topPadding} />
                {visibleSymbolItems.map((it) => (
                  <tr key={`${it.symbol}-${it.freq}`} style={{ height: 34 }}>
                    <td className="mono" style={{ fontWeight: 700 }}>{it.symbol}</td>
                    <td>{it.name}</td>
                    <td>
                      <span className="badge badge-navy" style={{ fontSize: 10.5 }}>
                        {it.market} · {it.boardType}
                      </span>
                    </td>
                    <td className="mono">{it.freq}</td>
                    <td className="mono">{it.minDate} → {it.maxDate}</td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>{it.rowCount.toLocaleString()}</td>
                    <td className="mono" style={{ color: 'var(--text-muted)' }}>{it.source}</td>
                    <td className="mono">{it.lotSize}</td>
                    <td className="mono" style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                      {it.updatedAt ? it.updatedAt.slice(0, 16).replace('T', ' ') : '-'}
                    </td>
                  </tr>
                ))}
                <VirtualTableSpacerRow colSpan={9} height={symbolWin.bottomPadding} />
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 离线 CSV / Parquet 通用导入器（兼容通达信/聚宽/券商导出） */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 4 }}>离线 CSV / Parquet 通用导入器</div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
          自动识别中文/英文表头（日期/Date、开盘/Open、最高/High、最低/Low、收盘/Close、成交量/Volume），通达信“手”导出可将成交量倍数设为 100。请导入未复权价格。日频也可单独导入公司行动 CSV。date 填生效日，split_ratio 填每股变更后的股数，cash_per_share 填每股现金分红并填写 pay_date 到账日，recovery_per_share 填退市实际每股回收额（确认零回收可填 0）。last_trade_date 可登记最后交易日，历史 ST 状态用 is_st（1 或 0）。
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8, marginBottom: 10 }}>
          <div>
            <label className="field-label">标的代码 *</label>
            <input className="input mono" value={csvSymbol} onChange={(e) => setCsvSymbol(e.target.value)} placeholder="如 300308.SZ" />
          </div>
          <div>
            <label className="field-label">市场</label>
            <select className="input" value={csvMarket} onChange={(e) => setCsvMarket(e.target.value)}>
              <option value="CN">CN</option>
              <option value="US">US</option>
              <option value="HK">HK</option>
              {CRYPTO_ENABLED && <option value="CRYPTO">CRYPTO</option>}
              <option value="FUT">FUT</option>
            </select>
          </div>
          <div>
            <label className="field-label">周期</label>
            <select className="input" value={csvFreq} onChange={(e) => setCsvFreq(e.target.value)}>
              <option value="1d">1d (日线)</option>
              <option value="60m">60m</option>
              <option value="15m">15m</option>
              <option value="5m">5m</option>
            </select>
          </div>
          <div>
            <label className="field-label">中文名称 (选填)</label>
            <input className="input" value={csvName} onChange={(e) => setCsvName(e.target.value)} placeholder="如 中际旭创" />
          </div>
          <div>
            <label className="field-label">成交量倍数</label>
            <input className="input mono" value={csvVolMult} onChange={(e) => setCsvVolMult(e.target.value)} placeholder="1 或 100" />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.txt"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleCsvFileUpload(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={importingCsv}
            onClick={() => fileInputRef.current?.click()}
          >
            {importingCsv ? <Loader2 size={13} className="spin" /> : <Upload size={13} />}
            上传 CSV 导入本地行情仓
          </button>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>或指定本机绝对路径（支持大文件 / Parquet）：</span>
          <input
            className="input mono"
            style={{ flex: '1 1 260px', fontSize: 12 }}
            value={csvFilePath}
            onChange={(e) => setCsvFilePath(e.target.value)}
            placeholder="D:\Data\300308.parquet"
          />
          <button type="button" className="btn btn-sm" disabled={importingCsv} onClick={handleLocalPathImport}>
            路径导入
          </button>
        </div>
        <details style={{ marginTop: 14 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 700 }}>导入历史指数成分 CSV</summary>
          <p className="field-label">
            使用完整历史名单，每行包含 symbol、valid_from、valid_to 三列。调入日生效，调出日排除，尚未调出的留空。
            导入后替换所选指数已有的成分区间。
          </p>
          <div style={{ display: 'flex', gap: 10, alignItems: 'end', flexWrap: 'wrap' }}>
            <label className="field-label">指数
              <select className="input" value={indexUniverse} onChange={(e) => setIndexUniverse(e.target.value)}>
                {[...CN_UNIVERSE_CARDS, ...US_UNIVERSE_CARDS, ...HK_UNIVERSE_CARDS].filter((card) =>
                  [
                    'cn_hs300', 'cn_zz500', 'cn_zz1000', 'cn_sh', 'cn_cyb', 'cn_kc50',
                    'us_sp500', 'us_ndx100', 'us_dji', 'us_sox', 'us_iwm',
                    'hk_hsi', 'hk_hstech', 'hk_hscei',
                  ].includes(card.id)
                ).map((card) => <option key={card.id} value={card.id}>{card.label}</option>)}
              </select>
            </label>
            <label className="field-label">来源或版本
              <input className="input" value={indexSource} onChange={(e) => setIndexSource(e.target.value)} placeholder="原始名单名称及日期" />
            </label>
            <label className="field-label">完整名单文件
              <input className="input" type="file" accept=".csv,text/csv" onChange={(e) => setIndexFile(e.target.files?.[0] || null)} />
            </label>
            <button type="button" className="btn btn-primary btn-sm"
              disabled={!indexFile || !indexSource.trim() || importingCsv || isSyncRunning} onClick={importIndexHistory}>
              <Upload size={13} /> 导入并替换成分区间
            </button>
          </div>
        </details>
      </div>
    </div>
  );
};
