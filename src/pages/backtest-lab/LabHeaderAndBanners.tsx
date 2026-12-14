import React from 'react';
import {
  BarChart3,
  Code2,
  Database,
  Download,
  Filter,
  GitCompare,
  Grid3x3,
  HelpCircle,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Wrench,
  Zap,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import type {
  BackgroundJobDetail,
  BacktestResultFull,
  QuantDataSummary,
  QuantEnvStatus,
} from '../../types';
import type { SubTab } from './backtestHelpers';

export interface LabHeaderAndBannersProps {
  loadingInit: boolean;
  env: QuantEnvStatus | null;
  summary: QuantDataSummary | null;
  strategiesCount: number;
  pitRunsCount: number;
  publishedStrategiesCount: number;
  subTab: SubTab;
  setSubTab: (tab: SubTab) => void;
  activeRun: BacktestResultFull | null;
  isActiveRunVisible: boolean;
  isReplaying: boolean;
  asOfDate: string | null;
  holdoutBlocked: boolean;
  liveScreening: boolean;
  launchingBt: boolean;
  btJob: BackgroundJobDetail | null;
  btJobActive: boolean;
  runningBtLabel: string;
  syncJob?: BackgroundJobDetail | null;
  syncJobActive?: boolean;
  setupJob: BackgroundJobDetail | null;
  setupJobActive: boolean;
  showGuide: boolean;
  setShowGuide: React.Dispatch<React.SetStateAction<boolean>>;
  customPythonDraft: string;
  setCustomPythonDraft: (v: string) => void;
  sanitizeUiJobText: (raw: string | null | undefined) => string;
  onRunLiveScreener: () => void;
  onRunBacktest: () => void;
  onCancelJob: (jobId: string) => void;
  onRefresh: () => void;
  onStartSetup: () => void;
  onSaveCustomPython: () => void;
}

export const LabHeaderAndBanners: React.FC<LabHeaderAndBannersProps> = ({
  loadingInit,
  env,
  summary,
  strategiesCount,
  pitRunsCount,
  publishedStrategiesCount,
  subTab,
  setSubTab,
  activeRun,
  isActiveRunVisible,
  isReplaying,
  asOfDate,
  holdoutBlocked,
  liveScreening,
  launchingBt,
  btJob,
  btJobActive,
  runningBtLabel,
  syncJob = null,
  syncJobActive = false,
  setupJob,
  setupJobActive,
  showGuide,
  setShowGuide,
  customPythonDraft,
  setCustomPythonDraft,
  sanitizeUiJobText,
  onRunLiveScreener,
  onRunBacktest,
  onCancelJob,
  onRefresh,
  onStartSetup,
  onSaveCustomPython,
}) => {
  const { t } = useI18n();
  const replayLabel = asOfDate || t('回溯中', 'Replaying');

  return (
    <>
      <header className="cockpit-header">
        <div className="cockpit-header-main">
          <div className="cockpit-title-row">
            <h1 className="cockpit-title">{t('量化回测实验室', 'Quant Backtest Lab')}</h1>
            <div className="cockpit-meta-strip">
              {loadingInit ? (
                <span className="cockpit-status cockpit-status-navy">
                  <Loader2 size={11} className="spin" /> {t('探测量化内核...', 'Probing Engine...')}
                </span>
              ) : env?.available ? (
                <>
                  <span className="cockpit-status cockpit-status-emerald mono" title={env.pythonExecutable}>
                    <span className="cockpit-dot cockpit-dot-emerald" />
                    Python {env.pythonVersion} / {t('本地行情仓', 'Local Store')} {env.dependencies?.duckdb?.version || 'OK'}
                  </span>
                  {env.hardware && (
                    <button
                      type="button"
                      className={`cockpit-status mono ${env.config?.accelMode === 'off' ? 'cockpit-status-amber' : 'cockpit-status-navy'}`}
                      style={{ cursor: 'pointer', border: 'none' }}
                      title={`${env.hardware.autoRoutingSummary || t('点击配置硬件加速', 'Configure hardware acceleration')} (${t('点击前往设置', 'Click to configure')})`}
                      onClick={() => setSubTab('data')}
                    >
                      <Zap size={11} />
                      {env.config?.accelMode === 'off'
                        ? t('加速关闭', 'Accel Off')
                        : env.config?.accelMode === 'cpu'
                        ? t(
                            `CPU ${env.hardware.activeConfig?.resolvedWorkers ?? env.hardware.recommendedWorkers ?? ''}核${env.hardware.effectiveCpuNumba ? '+JIT' : ''}`,
                            `CPU ${env.hardware.activeConfig?.resolvedWorkers ?? env.hardware.recommendedWorkers ?? ''}C${env.hardware.effectiveCpuNumba ? '+JIT' : ''}`
                          )
                        : env.hardware.gpu?.available
                        ? `${env.config?.accelMode === 'gpu' ? t('GPU优先', 'GPU First') : t('自动加速', 'Auto Accel')} · CPU${env.hardware.activeConfig?.resolvedWorkers ?? ''}${t('核', 'C')} / ${env.hardware.gpu.deviceName?.replace(/^NVIDIA\s+GeForce\s+/i, '') || 'CUDA'}`
                        : `${t('自动加速', 'Auto Accel')} · CPU${env.hardware.activeConfig?.resolvedWorkers ?? ''}${t('核', 'C')}${env.hardware.effectiveCpuNumba ? '+JIT' : ''}`}
                    </button>
                  )}
                </>
              ) : (
                <span className="cockpit-status cockpit-status-amber">
                  <span className="cockpit-dot cockpit-dot-amber" />
                  {t('Python 环境待初始化', 'Python Setup Needed')}
                </span>
              )}

              <span className="cockpit-meta-sep" aria-hidden="true" />

              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                {t('本地仓', 'Store')}{' '}
                {summary?.writeLocked && (summary?.totalSeries ?? 0) === 0
                  ? t('同步写入中…', 'Syncing...')
                  : `${summary?.totalSeries ?? 0} ${t('序列', 'series')}`}
                {' / '}
                {t('策略', 'Strategies')} {strategiesCount}
                {' / '}
                {t('归档', 'Runs')} {pitRunsCount}
                {publishedStrategiesCount > 0
                  ? ` / ${t('盯盘指标', 'Live B/S')} ${publishedStrategiesCount}`
                  : ''}
              </span>
            </div>
          </div>
        </div>

        <div className="cockpit-actions">
          {subTab === 'screener' ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={liveScreening}
              onClick={onRunLiveScreener}
            >
              {liveScreening ? <Loader2 size={13} className="spin" /> : <Search size={13} />}
              {liveScreening
                ? t('扫描中...', 'Scanning...')
                : isReplaying
                ? t(`历史时点选股 (${asOfDate})`, `PIT Screen (${asOfDate})`)
                : t('立即扫描全市场', 'Scan Market')}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={holdoutBlocked || isReplaying || launchingBt || btJobActive || !env?.available}
              title={
                isReplaying
                  ? t(`历史回溯态（${replayLabel}）下禁止启动本地回测任务`, `Backtests are disabled in Replay Mode (${replayLabel})`)
                  : undefined
              }
              onClick={onRunBacktest}
            >
              {launchingBt || btJobActive ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
              {btJobActive ? runningBtLabel : t('启动本地回测', 'Run Backtest')}
            </button>
          )}

          {btJobActive && btJob && (
            <button
              type="button"
              className="cockpit-util-btn"
              style={{ color: 'var(--crimson)' }}
              disabled={isReplaying}
              title={
                isReplaying
                  ? t(`历史回溯态（${replayLabel}）下禁止取消实时回测任务`, `Cancelling live jobs is disabled in Replay Mode (${replayLabel})`)
                  : undefined
              }
              onClick={() => onCancelJob(btJob.id)}
            >
              <Square size={12} /> {t('取消', 'Cancel')}
            </button>
          )}

          <button type="button" className="cockpit-util-btn" onClick={() => setShowGuide((v) => !v)}>
            <HelpCircle size={13} /> {showGuide ? t('收起向导', 'Hide Guide') : t('4步向导', '4-Step Guide')}
          </button>
          <button type="button" className="cockpit-util-btn" onClick={onRefresh}>
            <RefreshCw size={13} /> {t('刷新', 'Refresh')}
          </button>
        </div>
      </header>

      <div
        className="seg-tabs"
        style={{
          width: '100%',
          marginTop: -10,
          overflowX: 'auto',
        }}
      >
        <button
          type="button"
          className={`seg-tab ${subTab === 'workspace' ? 'active' : ''}`}
          onClick={() => setSubTab('workspace')}
        >
          <Code2 size={13} /> {t('策略工作区 & 私募动态调仓', 'Strategy & Private-Fund Quant')}
        </button>
        <button
          type="button"
          className={`seg-tab ${subTab === 'sweep' ? 'active' : ''}`}
          onClick={() => setSubTab('sweep')}
        >
          <Grid3x3 size={13} /> {t('百组参数扫参 & 批量队列', 'Param Grid Sweep')}
        </button>
        <button
          type="button"
          className={`seg-tab ${subTab === 'screener' ? 'active' : ''}`}
          onClick={() => setSubTab('screener')}
        >
          <Filter size={13} /> {t('全市场多因子选股器', 'Full-Market Multi-Factor Screener')}
        </button>
        <button
          type="button"
          className={`seg-tab ${subTab === 'report' ? 'active' : ''}`}
          onClick={() => setSubTab('report')}
        >
          <BarChart3 size={13} /> {t('回测绩效报告', 'Performance Report')}
          {activeRun && isActiveRunVisible ? (
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              ({activeRun.meta.market})
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className={`seg-tab ${subTab === 'compare' ? 'active' : ''}`}
          onClick={() => setSubTab('compare')}
        >
          <GitCompare size={13} /> {t('历史回测对比', 'Compare Runs')}
          <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            ({pitRunsCount})
          </span>
        </button>
        <button
          type="button"
          className={`seg-tab ${subTab === 'data' ? 'active' : ''}`}
          onClick={() => setSubTab('data')}
        >
          <Database size={13} /> {t('本地数据仓管理', 'Local Market Store')}
          <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            ({summary?.writeLocked && (summary?.totalSeries ?? 0) === 0 ? t('同步中', 'Sync') : summary?.totalSeries ?? 0})
          </span>
        </button>
      </div>

      {!isReplaying && syncJobActive && syncJob && (
        <section
          className="cockpit-sheet"
          style={{
            borderColor: 'color-mix(in srgb, var(--amber) 45%, var(--border))',
            padding: '10px 14px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <Loader2 size={14} className="spin" style={{ color: 'var(--amber)', flexShrink: 0 }} />
              <strong>{sanitizeUiJobText(syncJob.title)}</strong>
              {syncJob.stage && (
                <span className="mono" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                  · {sanitizeUiJobText(syncJob.stage)}
                </span>
              )}
              <span className="mono num" style={{ fontWeight: 700, color: 'var(--amber)' }}>
                {Math.round(syncJob.pct || 0)}%
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {subTab !== 'data' && (
                <button type="button" className="btn btn-sm" onClick={() => setSubTab('data')}>
                  <Database size={12} /> {t('查看同步日志', 'View Sync Logs')}
                </button>
              )}
              <button
                type="button"
                className="cockpit-util-btn"
                style={{ color: 'var(--crimson)' }}
                onClick={() => onCancelJob(syncJob.id)}
                title={t('安全终止当前同步并保留已落盘断点进度，释放数据仓写锁', 'Stop sync safely, preserving saved checkpoints and releasing write lock')}
              >
                <Square size={12} /> {t('终止同步', 'Stop Sync')}
              </button>
            </div>
          </div>
          <div style={{ marginTop: 7, height: 5, borderRadius: 4, background: 'var(--border)', overflow: 'hidden' }}>
            <div
              style={{
                width: `${Math.min(100, Math.max(3, syncJob.pct || 0))}%`,
                height: '100%',
                background: 'var(--amber)',
                transition: 'width 0.25s ease',
              }}
            />
          </div>
        </section>
      )}

      {!loadingInit && env && !env.available && (
        <section
          className="cockpit-sheet"
          style={{ borderColor: 'color-mix(in srgb, var(--amber) 50%, var(--border))' }}
        >
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title" style={{ color: 'var(--amber)' }}>
                <Wrench size={14} /> {t('量化回测引擎环境诊断', 'Quant Engine Environment Diagnostics')}
              </h2>
              <span className="cockpit-sheet-meta">
                {t('不影响工作台其他投研/短线页面正常使用', 'Other workbench modules remain unaffected')}
              </span>
            </div>
            {env.canAutoSetup && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isReplaying || setupJobActive}
                title={
                  isReplaying
                    ? t(`历史回溯态（${replayLabel}）下禁止初始化本地量化环境`, `Environment setup is disabled in Replay Mode (${replayLabel})`)
                    : undefined
                }
                onClick={onStartSetup}
              >
                {setupJobActive ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                {t('初始化量化环境', 'Initialize Quant Environment')}
              </button>
            )}
          </div>

          <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 12.5, color: 'var(--text)' }}>{sanitizeUiJobText(env.reason)}</div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {t(
                '首次初始化会为工作台准备独立的 Python 环境并下载所需依赖，进度显示在下方。',
                'First-time setup prepares an isolated Python environment and installs required packages. Progress appears below.'
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                {t('自定义 Python 路径（选填）：', 'Custom Python Path (Optional):')}
              </span>
              <input
                className="input mono"
                style={{ flex: '1 1 280px', fontSize: 12 }}
                value={customPythonDraft}
                disabled={isReplaying}
                title={
                  isReplaying
                    ? t(`历史回溯态（${replayLabel}）下禁止修改 Python 配置`, `Editing Python config is disabled in Replay Mode (${replayLabel})`)
                    : undefined
                }
                onChange={(e) => setCustomPythonDraft(e.target.value)}
                placeholder={t('留空自动探测 .venv 或系统 Python 3.10+', 'Leave blank to auto-detect .venv or system Python 3.10+')}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={isReplaying}
                title={
                  isReplaying
                    ? t(`历史回溯态（${replayLabel}）下禁止保存或探测量化配置`, `Saving Python config is disabled in Replay Mode (${replayLabel})`)
                    : undefined
                }
                onClick={onSaveCustomPython}
              >
                {t('保存并重新探测', 'Save & Re-Probe')}
              </button>
            </div>
          </div>

          {setupJob && (
            <div
              style={{
                borderTop: '1px solid var(--border)',
                padding: '10px 16px',
                background: 'var(--bg-soft)',
                fontSize: 12,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>{sanitizeUiJobText(setupJob.stage || setupJob.title)}</span>
                <span className="mono num">{Math.round(setupJob.pct || 0)}%</span>
              </div>
              {setupJob.logs && setupJob.logs.length > 0 && (
                <div
                  className="mono"
                  style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6, maxHeight: 72, overflowY: 'auto' }}
                >
                  {setupJob.logs.slice(-5).map((l, i) => (
                    <div key={i}>{sanitizeUiJobText(l.msg)}</div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {showGuide && (
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">{t('4 步开启本地多市场量化回测', '4 Steps to Local Multi-Market Backtesting')}</h2>
            </div>
            <button type="button" className="cockpit-link-btn" onClick={() => setShowGuide(false)}>
              {t('收起', 'Hide')}
            </button>
          </div>
          <div className="cockpit-grid-4 cockpit-hairline-grid">
            <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div className="cockpit-quickstart-title">
                <span className="cockpit-quickstart-num">01</span>
                <span>{t('本地量化回测环境', 'Local Quant Runtime')}</span>
              </div>
              <div className="cockpit-quickstart-desc">
                {env?.available
                  ? t(`已就绪 (Python ${env.pythonVersion}, 隔离 .venv)`, `Ready (Python ${env.pythonVersion}, isolated .venv)`)
                  : t('点击上方一键初始化 .venv', 'Click above to auto-setup .venv')}
              </div>
            </div>
            <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div className="cockpit-quickstart-title">
                <span className="cockpit-quickstart-num">02</span>
                <span>{t('本地行情仓存储路径', 'Local Market Store Path')}</span>
              </div>
              <div className="cockpit-quickstart-desc mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                {env?.dataDir || 'quant_data/'}
                {t('（可在「数据仓管理」修改）', ' (editable in Local Market Store)')}
              </div>
            </div>
            <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="cockpit-quickstart-title">
                <span className="cockpit-quickstart-num">03</span>
                <span>{t('下载历史 K 线数据包', 'Download Historical K-Line Data')}</span>
              </div>
              <div className="cockpit-quickstart-desc">
                {summary?.writeLocked && (summary?.totalSeries ?? 0) === 0
                  ? t('后台正在写入历史行情序列（写锁占用中，完成后自动刷新统计）。', 'Background sync is writing historical series (stats refresh on completion).')
                  : t(`当前已入库 ${summary?.totalSeries ?? 0} 条序列。`, `${summary?.totalSeries ?? 0} series stored locally.`)}
              </div>
              <div>
                <button type="button" className="btn btn-sm" onClick={() => setSubTab('data')}>
                  <Download size={11} /> {t('去数据仓同步', 'Go to Market Store')}
                </button>
              </div>
            </div>
            <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="cockpit-quickstart-title">
                <span className="cockpit-quickstart-num">04</span>
                <span>{t('一键运行内置模板策略', 'Run Built-In Template Strategy')}</span>
              </div>
              <div className="cockpit-quickstart-desc">
                {t('零未来函数次日开盘撮合，跑完直出净值与 K 线 B/S 复盘。', 'Next-open matching with no lookahead, producing equity curves & K-line B/S reviews.')}
              </div>
              <div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={holdoutBlocked || isReplaying || !env?.available || launchingBt}
                  title={
                    isReplaying
                      ? t(`历史回溯态（${replayLabel}）下禁止启动本地回测任务`, `Backtests are disabled in Replay Mode (${replayLabel})`)
                      : undefined
                  }
                  onClick={onRunBacktest}
                >
                  <Play size={11} /> {t('立即试跑双均线', 'Try Dual-MA Now')}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
    </>
  );
};
