import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calculator,
  Calendar,
  Camera,
  Crosshair,
  FileSpreadsheet,
  Loader2,
  Plus,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { ModuleHelp } from '../components/ModuleHelp';
import type {
  AiProvider,
  AiSafeConfig,
  EntityRef,
  ExecutionSlotStateResponse,
  TradeLedgerAnalytics,
  TradeRecord,
  WorkspaceData,
} from '../types';
import { AiProviderPicker, isAiProviderReady } from '../components/AiProviderPicker';
import { TradePlanCardModal } from '../components/TradePlanCardModal';
import { ExecutionSlotModal } from '../components/ExecutionSlotModal';

interface TradeLedgerPageProps {
  workspace: WorkspaceData;
  aiConfig: AiSafeConfig | null;
  onOpenEntity: (ref: EntityRef) => void;
  onOpenTechnical: (secidOrQuery: string, accountType?: 'real' | 'sim') => void;
  onOpenAiSettings: () => void;
  onToast: (msg: string) => void;
}

function getLocalIsoDate(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function fmtMoney(v: number | null | undefined, currency = 'CNY') {
  if (v == null) return '--';
  const sym = currency === 'USD' ? '$' : currency === 'HKD' ? 'HK$' : '¥';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}${sym}${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function projectTradeAnalyticsAsOf(
  raw: TradeLedgerAnalytics | null,
  asOfDate: string | null
): TradeLedgerAnalytics | null {
  if (!raw || !asOfDate) return raw;
  const truncatedTrades = (raw.trades || [])
    .filter((tr) => String(tr.date || '') <= asOfDate)
    .map((tr) => ({
      ...tr,
      // 严禁在历史回溯态透出截面日之后的行情极值与卖后 T+5/T+20 未来涨跌
      exitAudit: null,
      observedMfePct: null,
      observedMaePct: null,
    }));

  const truncatedCalendar = (raw.pnlCalendar || []).filter((c) => String(c.date || '') <= asOfDate);
  const truncatedUnmatched = (raw.unmatchedSells || []).filter((u) => String(u.date || '') <= asOfDate);

  // 按时间正序以 FIFO 重建截至 asOfDate 的历史持仓（仅展示历史成本与股数，静默实时现价防未来泄露）
  const chrono = [...truncatedTrades].sort((a, b) => {
    const da = `${a.date || ''} ${a.time || ''}`;
    const db = `${b.date || ''} ${b.time || ''}`;
    return da.localeCompare(db);
  });
  type Lot = { qty: number; price: number; stopLossPrice?: number | null; themes: string[]; date: string };
  const buckets = new Map<
    string,
    {
      accountType: 'real' | 'sim';
      marketKind: 'CN' | 'US' | 'HK';
      code: string;
      name: string;
      currency: string;
      secid?: string;
      lots: Lot[];
      themes: Set<string>;
      lastStopLoss: number | null;
    }
  >();

  for (const tr of chrono) {
    const acct = tr.accountType === 'sim' ? 'sim' : 'real';
    const mk = tr.marketKind || 'CN';
    const key = `${acct}::${mk}::${tr.code}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        accountType: acct,
        marketKind: mk,
        code: tr.code,
        name: tr.name,
        currency: tr.currency || (mk === 'US' ? 'USD' : mk === 'HK' ? 'HKD' : 'CNY'),
        secid: (tr as any).secid,
        lots: [],
        themes: new Set<string>(),
        lastStopLoss: null,
      };
      buckets.set(key, b);
    }
    if (tr.name) b.name = tr.name;
    for (const th of tr.themes || []) b.themes.add(th);
    if (tr.stopLossPrice != null) b.lastStopLoss = tr.stopLossPrice;

    if (tr.side === 'BUY') {
      b.lots.push({
        qty: Number(tr.quantity) || 0,
        price: Number(tr.price) || 0,
        stopLossPrice: tr.stopLossPrice,
        themes: tr.themes || [],
        date: tr.date,
      });
    } else if (tr.side === 'SELL') {
      let rem = Number(tr.quantity) || 0;
      while (rem > 0 && b.lots.length > 0) {
        const head = b.lots[0];
        if (head.qty <= rem) {
          rem -= head.qty;
          b.lots.shift();
        } else {
          head.qty -= rem;
          rem = 0;
        }
      }
    }
  }

  const replayHoldings: TradeLedgerAnalytics['holdings'] = [];
  for (const [key, b] of buckets.entries()) {
    const qty = b.lots.reduce((acc, l) => acc + l.qty, 0);
    if (qty <= 0) continue;
    const costSum = b.lots.reduce((acc, l) => acc + l.qty * l.price, 0);
    const avgCost = qty > 0 ? Number((costSum / qty).toFixed(3)) : 0;
    replayHoldings.push({
      positionKey: key,
      accountType: b.accountType,
      marketKind: b.marketKind,
      code: b.code,
      name: b.name,
      secid: b.secid || b.code,
      currency: b.currency,
      quantity: qty,
      avgCost,
      currentPrice: null,
      marketValue: null,
      weightPct: null,
      exceedsSingleCap: false,
      unrealizedPnl: null,
      unrealizedPct: null,
      stopLossPrice: b.lastStopLoss,
      stopDistPct: null,
      hitStop: false,
      stopCheckStatus: 'unverified',
      themes: Array.from(b.themes),
    } as any);
  }

  // 从截断后的平仓卖出记录重算历史已实现绩效与归因
  const closedSells = truncatedTrades.filter(
    (tr) => tr.side === 'SELL' && tr.reconciliationStatus !== 'unmatched' && tr.realizedPnl != null
  );
  const currencies = new Set<string>([
    ...replayHoldings.map((h) => h.currency || 'CNY'),
    ...closedSells.map((s) => s.currency || 'CNY'),
  ]);
  const hasMixedCurrencies = currencies.size > 1;
  const singleCurrency = currencies.size === 1 ? Array.from(currencies)[0] : raw.singleCurrency || raw.baseCurrency || 'CNY';

  const wins = closedSells.filter((s) => (s.realizedPnl || 0) > 0);
  const losses = closedSells.filter((s) => (s.realizedPnl || 0) < 0);
  const winRatePct = closedSells.length > 0 ? Number(((wins.length / closedSells.length) * 100).toFixed(1)) : null;
  const sumWin = wins.reduce((acc, s) => acc + (s.realizedPnl || 0), 0);
  const sumLossAbs = Math.abs(losses.reduce((acc, s) => acc + (s.realizedPnl || 0), 0));
  const profitFactor =
    !hasMixedCurrencies && sumLossAbs > 0 ? Number((sumWin / sumLossAbs).toFixed(2)) : null;
  const totalRealizedPnl = !hasMixedCurrencies
    ? Number(closedSells.reduce((acc, s) => acc + (s.realizedPnl || 0), 0).toFixed(2))
    : null;
  const dayTSells = closedSells.filter((s) => s.isDayT);
  const dayTPnl = !hasMixedCurrencies
    ? Number(dayTSells.reduce((acc, s) => acc + (s.realizedPnl || 0), 0).toFixed(2))
    : null;
  const rVals = closedSells.map((s) => s.rMultiple).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const avgR = rVals.length > 0 ? Number((rVals.reduce((a, b) => a + b, 0) / rVals.length).toFixed(2)) : null;
  const planScores = truncatedTrades
    .map((tr) => tr.planScore)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const avgPlanScore =
    planScores.length > 0 ? Number((planScores.reduce((a, b) => a + b, 0) / planScores.length).toFixed(1)) : 0;
  const mistakeLosses = closedSells.filter((s) => s.emotionTag !== '按计划执行' && (s.realizedPnl || 0) < 0);
  const totalMistakeCost = !hasMixedCurrencies
    ? Number(Math.abs(mistakeLosses.reduce((acc, s) => acc + (s.realizedPnl || 0), 0)).toFixed(2))
    : null;

  // 重算卡片归因与行为标签归因（仅 <= asOfDate）
  const cardMap = new Map<
    string,
    { cardId: string; cardTitle: string; count: number; wins: number; rSum: number; rN: number; byCcy: Record<string, number> }
  >();
  const origCardTitles = new Map((raw.cardAttribution || []).map((c) => [c.cardId, c.cardTitle]));
  for (const s of closedSells) {
    const cids = s.cardIds && s.cardIds.length > 0 ? s.cardIds : ['未标卡'];
    const ccy = s.currency || 'CNY';
    for (const cid of cids) {
      let row = cardMap.get(cid);
      if (!row) {
        row = { cardId: cid, cardTitle: origCardTitles.get(cid) || cid, count: 0, wins: 0, rSum: 0, rN: 0, byCcy: {} };
        cardMap.set(cid, row);
      }
      row.count += 1;
      if ((s.realizedPnl || 0) > 0) row.wins += 1;
      if (typeof s.rMultiple === 'number' && Number.isFinite(s.rMultiple)) {
        row.rSum += s.rMultiple;
        row.rN += 1;
      }
      row.byCcy[ccy] = Number(((row.byCcy[ccy] || 0) + (s.realizedPnl || 0)).toFixed(2));
    }
  }
  const replayCardAttr: TradeLedgerAnalytics['cardAttribution'] = Array.from(cardMap.values()).map((r) => {
    const ccys = Object.keys(r.byCcy);
    const mixed = ccys.length > 1;
    return {
      cardId: r.cardId,
      cardTitle: r.cardTitle,
      count: r.count,
      winRatePct: r.count > 0 ? Number(((r.wins / r.count) * 100).toFixed(1)) : 0,
      avgR: r.rN > 0 ? Number((r.rSum / r.rN).toFixed(2)) : null,
      totalPnl: mixed ? null : r.byCcy[ccys[0]] ?? 0,
      currency: mixed ? undefined : ccys[0],
      mixedCurrency: mixed,
      byCurrency: r.byCcy,
    } as any;
  });

  const tagMap = new Map<
    string,
    { tag: string; count: number; wins: number; byCcy: Record<string, number>; lossByCcy: Record<string, number> }
  >();
  for (const s of closedSells) {
    const tag = s.emotionTag || '未标注';
    const ccy = s.currency || 'CNY';
    let row = tagMap.get(tag);
    if (!row) {
      row = { tag, count: 0, wins: 0, byCcy: {}, lossByCcy: {} };
      tagMap.set(tag, row);
    }
    row.count += 1;
    if ((s.realizedPnl || 0) > 0) row.wins += 1;
    row.byCcy[ccy] = Number(((row.byCcy[ccy] || 0) + (s.realizedPnl || 0)).toFixed(2));
    if ((s.realizedPnl || 0) < 0) {
      row.lossByCcy[ccy] = Number(((row.lossByCcy[ccy] || 0) + Math.abs(s.realizedPnl || 0)).toFixed(2));
    }
  }
  const replayMistakeAttr: TradeLedgerAnalytics['mistakeAttribution'] = Array.from(tagMap.values()).map((r) => {
    const ccys = Object.keys(r.byCcy);
    const mixed = ccys.length > 1;
    return {
      tag: r.tag,
      isDiscipline: r.tag === '按计划执行',
      count: r.count,
      winRatePct: r.count > 0 ? Number(((r.wins / r.count) * 100).toFixed(1)) : 0,
      totalPnl: mixed ? null : r.byCcy[ccys[0]] ?? 0,
      lossCost: mixed ? null : r.lossByCcy[ccys[0]] ?? 0,
      currency: mixed ? undefined : ccys[0],
      mixedCurrency: mixed,
      byCurrency: r.byCcy,
      lossByCurrency: r.lossByCcy,
    } as any;
  });

  const ccyExpMap = new Map<string, { currency: string; holdingsCount: number; closedCount: number; realizedPnl: number }>();
  for (const h of replayHoldings) {
    const ccy = h.currency || 'CNY';
    const row = ccyExpMap.get(ccy) || { currency: ccy, holdingsCount: 0, closedCount: 0, realizedPnl: 0 };
    row.holdingsCount += 1;
    ccyExpMap.set(ccy, row);
  }
  for (const s of closedSells) {
    const ccy = s.currency || 'CNY';
    const row = ccyExpMap.get(ccy) || { currency: ccy, holdingsCount: 0, closedCount: 0, realizedPnl: 0 };
    row.closedCount += 1;
    row.realizedPnl = Number((row.realizedPnl + (s.realizedPnl || 0)).toFixed(2));
    ccyExpMap.set(ccy, row);
  }
  const replayCurrencyExposure = Array.from(ccyExpMap.values()).map((r) => ({
    currency: r.currency,
    marketValue: null,
    realizedPnl: r.realizedPnl,
    unrealizedPnl: null,
    knownUnrealizedPnl: 0,
    holdingsCount: r.holdingsCount,
    valuedHoldingsCount: 0,
    closedCount: r.closedCount,
  })) as any;

  return {
    ...raw,
    hasMixedCurrencies,
    singleCurrency,
    trades: truncatedTrades,
    holdings: replayHoldings,
    pnlCalendar: truncatedCalendar,
    unmatchedSells: truncatedUnmatched,
    holdingStopAlerts: [],
    holdingStopUnverified: [],
    themeExposure: [],
    currencyExposure: replayCurrencyExposure,
    cardAttribution: replayCardAttr,
    mistakeAttribution: replayMistakeAttr,
    stopLossCoverage: {
      trackedStopCount: replayHoldings.filter((h) => h.stopLossPrice != null).length,
      verifiedCount: 0,
    } as any,
    kpi: {
      ...raw.kpi,
      totalPnl: totalRealizedPnl,
      totalRealizedPnl,
      knownUnrealizedPnl: 0,
      openHoldingsCount: replayHoldings.length,
      valuedHoldingsCount: 0,
      totalMarketValue: null,
      positionRatioPct: null,
      closedCount: closedSells.length,
      winRatePct,
      profitFactor,
      avgR,
      avgPlanScore,
      dayTCount: dayTSells.length,
      dayTPnl,
      totalMistakeCost,
    },
  };
}

export const TradeLedgerPage: React.FC<TradeLedgerPageProps> = ({
  workspace,
  aiConfig,
  onOpenEntity,
  onOpenTechnical,
  onOpenAiSettings,
  onToast,
}) => {
  const { lang, t, pctColor, upColor, downColor } = useI18n();
  const { isReplaying, asOfDate } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const pnlColor = pctColor;
  const [data, setData] = useState<TradeLedgerAnalytics | null>(null);
  const [accountFilter, setAccountFilter] = useState<'real' | 'sim' | 'all'>('real');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // 录单/导入模式弹窗
  const [modalMode, setModalMode] = useState<'none' | 'manual' | 'csv' | 'ai' | 'settings'>('none');
  const [showPlanCard, setShowPlanCard] = useState(false);
  const [showExecSlot, setShowExecSlot] = useState(false);
  const [execSlotState, setExecSlotState] = useState<ExecutionSlotStateResponse | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<AiProvider>(aiConfig?.provider || 'codex_cli');
  const imgInputRef = useRef<HTMLInputElement>(null);

  // 手动快录表单
  const [form, setForm] = useState({
    accountType: 'real' as 'real' | 'sim' | '',
    date: getLocalIsoDate(),
    time: '10:05',
    code: '',
    name: '',
    marketKind: 'CN' as 'CN' | 'US' | 'HK',
    side: 'BUY' as 'BUY' | 'SELL',
    price: '',
    quantity: '',
    stopLossPrice: '',
    targetPrice: '',
    cardIds: '',
    themes: '',
    emotionTag: '按计划执行',
    planScore: '8',
    note: '',
  });
  const [saving, setSaving] = useState(false);

  // CSV 导入 & AI 截图导入状态
  const [csvText, setCsvText] = useState('');
  const [csvAccount, setCsvAccount] = useState<'real' | 'sim' | ''>('real');
  const [csvBrokerAccount, setCsvBrokerAccount] = useState('');
  const [aiRawText, setAiRawText] = useState('');
  const [aiImageDataUrl, setAiImageDataUrl] = useState('');
  const [aiImageMime, setAiImageMime] = useState('image/png');
  const [parsingImport, setParsingImport] = useState(false);
  const [stagedTrades, setStagedTrades] = useState<TradeRecord[]>([]);
  const [csvErrors, setCsvErrors] = useState<string[]>([]);
  const workspaceRoot = workspace.paths.projectRoot;

  // 账户设置表单
  const [settingsForm, setSettingsForm] = useState({
    accountCapital: '500000',
    commissionRate: '0.00025',
    maxSinglePct: '25',
    maxThemePct: '45',
  });

  // 月份日历筛选（默认本地当前年月）
  const [calMonth, setCalMonth] = useState(() => getLocalIsoDate().slice(0, 7));

  // 历史回溯态下自动关闭写弹窗并对齐截断日期
  useEffect(() => {
    if (isReplaying && asOfDate) {
      setModalMode('none');
      setPendingDeleteTradeId(null);
      setShowPlanCard(false);
      setShowExecSlot(false);
      setCalMonth(asOfDate.slice(0, 7));
      setSelectedDay((prev) => (prev && prev > asOfDate ? null : prev));
    }
  }, [isReplaying, asOfDate]);

  const blockIfReplaying = useCallback(() => {
    if (!isReplayingRef.current) return false;
    onToast(
      t(
        '历史回溯态下交易账本为只读快照，禁止新增、导入、修改或删除记录，请先退出回溯模式。',
        'Trade Ledger is read-only during historical replay. Exit replay mode before modifying records.'
      )
    );
    return true;
  }, [onToast, t]);

  const displayData = useMemo(
    () => (isReplaying && asOfDate ? projectTradeAnalyticsAsOf(data, asOfDate) : data),
    [data, isReplaying, asOfDate]
  );

  useEffect(() => {
    if (aiConfig?.provider) setSelectedProvider(aiConfig.provider);
  }, [aiConfig?.provider]);

  useEffect(() => {
    api
      .getExecutionSlot()
      .then((res) => setExecSlotState(res))
      .catch(() => null);
  }, []);

  const analyticsSeqRef = useRef(0);
  const accountFilterRef = useRef<'real' | 'sim' | 'all'>(accountFilter);
  accountFilterRef.current = accountFilter;

  const handleAccountFilterChange = useCallback((nextAccount: 'real' | 'sim' | 'all') => {
    if (nextAccount === accountFilterRef.current) return;
    accountFilterRef.current = nextAccount;
    analyticsSeqRef.current += 1;
    setAccountFilter(nextAccount);
  }, []);

  const loadAnalytics = useCallback(
    async (force = false, excursionTradeId?: string) => {
      const seq = ++analyticsSeqRef.current;
      const targetAccount = accountFilterRef.current;
      if (force) setRefreshing(true);
      else setLoading(true);
      try {
        const res = await api.getTradeAnalytics(force, targetAccount, excursionTradeId, workspaceRoot);
        // 严格竞态守卫：仅提交最新序号且与当前实时选中账户（accountFilterRef）一致的响应，防止旧保存/删除回调污染新账户视图
        if (seq !== analyticsSeqRef.current) return;
        if (targetAccount !== accountFilterRef.current) return;
        if (res.accountFilter && res.accountFilter !== accountFilterRef.current) return;
        setData(res);
        setSettingsForm({
          accountCapital: String(res.settings.accountCapital),
          commissionRate: String(res.settings.commissionRate),
          maxSinglePct: String(res.settings.maxSinglePct),
          maxThemePct: String(res.settings.maxThemePct),
        });
      } catch (err: any) {
        if (seq !== analyticsSeqRef.current) return;
        onToast(t(`加载交易账本失败：${err.message}`, `Failed to load trade ledger: ${err.message}`));
      } finally {
        if (seq === analyticsSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [onToast, t, workspaceRoot]
  );

  useEffect(() => {
    accountFilterRef.current = accountFilter;
    analyticsSeqRef.current += 1;
    loadAnalytics(false);
  }, [accountFilter, loadAnalytics]);

  const selectedPostingAccount = accountFilter === 'all' ? '' : accountFilter;

  const handleManualSubmit = async () => {
    if (blockIfReplaying()) return;
    if (!form.accountType) return;
    if (!form.code.trim() || !Number(form.price) || !Number(form.quantity)) {
      onToast(t('请完整填写标的代码、成交价格和数量', 'Please fill ticker code, fill price, and quantity'));
      return;
    }
    setSaving(true);
    try {
      await api.addTrades([
        {
          accountType: form.accountType,
          date: form.date,
          time: form.time,
          code: form.code.trim(),
          name: form.name.trim() || form.code.trim(),
          marketKind: form.marketKind,
          side: form.side,
          price: Number(form.price),
          quantity: Number(form.quantity),
          stopLossPrice: form.stopLossPrice ? Number(form.stopLossPrice) : null,
          targetPrice: form.targetPrice ? Number(form.targetPrice) : null,
          cardIds: form.cardIds
            .split(/[,，/\s]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          themes: form.themes
            .split(/[,，/\s]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          emotionTag: form.emotionTag,
          planScore: Number(form.planScore) || 8,
          note: form.note,
        },
      ], workspaceRoot);
      onToast(
        t(
          `已录入 ${form.side === 'BUY' ? '买入' : '卖出'} ${form.name || form.code}，已自动重算 FIFO 盈亏、B/S 图表点位与归因矩阵！`,
          `Logged ${form.side} ${form.name || form.code}. FIFO P&L, B/S markers, and attribution updated.`
        )
      );
      setModalMode('none');
      setForm((p) => ({ ...p, code: '', name: '', price: '', quantity: '', stopLossPrice: '', targetPrice: '', note: '' }));
      await loadAnalytics(false);
    } catch (err: any) {
      onToast(t(`录入失败：${err.message}`, `Failed to log trade: ${err.message}`));
    } finally {
      setSaving(false);
    }
  };

  const handleParseCsv = async () => {
    if (blockIfReplaying() || !csvAccount) return;
    setParsingImport(true);
    setStagedTrades([]);
    setCsvErrors([]);
    try {
      const res = await api.parseBrokerCsv(csvText, csvAccount, csvBrokerAccount, workspaceRoot);
      setStagedTrades(res.trades || []);
      setCsvErrors(res.errors || []);
      onToast(
        t(
          `成功解析 ${res.trades.length} 条成交记录${res.errors.length ? `（跳过 ${res.errors.length} 行）` : ''}，请确认后批量入账`,
          `Parsed ${res.trades.length} fills${res.errors.length ? ` (${res.errors.length} rows skipped)` : ''}. Confirm below to import.`
        )
      );
    } catch (err: any) {
      setCsvErrors([err.message]);
      onToast(t(`CSV 解析失败：${err.message}`, `CSV parse failed: ${err.message}`));
    } finally {
      setParsingImport(false);
    }
  };

  const handlePickImage = (file: File | undefined) => {
    if (!file) return;
    setAiImageMime(file.type || 'image/png');
    const reader = new FileReader();
    reader.onload = () => setAiImageDataUrl(String(reader.result || ''));
    reader.readAsDataURL(file);
  };

  const handleParseAi = async () => {
    if (blockIfReplaying()) return;
    if (!csvAccount) return;
    if (!isAiProviderReady(aiConfig, selectedProvider)) {
      onToast(t('所选 AI 引擎尚未就绪，请先配置。', 'Selected AI provider is not ready. Please configure it first.'));
      onOpenAiSettings();
      return;
    }
    setParsingImport(true);
    try {
      const res = await api.parseTradesWithAi({
        text: aiRawText,
        imageBase64: aiImageDataUrl,
        imageMimeType: aiImageMime,
        provider: selectedProvider,
      }, workspaceRoot);
      setStagedTrades((res.trades || []).map((trade) => ({ ...trade, accountType: csvAccount })));
      onToast(
        t(
          `AI（${res.model}）成功提取 ${res.trades.length} 条成交记录，请核对后入账！`,
          `AI (${res.model}) extracted ${res.trades.length} fills. Review and confirm import.`
        )
      );
    } catch (err: any) {
      onToast(t(`AI 识别交割单失败：${err.message}`, `AI fill parse failed: ${err.message}`));
    } finally {
      setParsingImport(false);
    }
  };

  const handleCommitStaged = async () => {
    if (blockIfReplaying()) return;
    if (!csvAccount || !stagedTrades.length) return;
    setSaving(true);
    try {
      const res = await api.addTrades(stagedTrades, workspaceRoot);
      const status = t(`入账 ${res.added.length} 笔，跳过重复 ${res.duplicates} 笔、未确认分笔 ${res.unconfirmed} 笔。`, `Imported ${res.added.length}, skipped ${res.duplicates} duplicates and ${res.unconfirmed} unconfirmed fills.`);
      onToast(
        res.auditRecorded === false
          ? t(
              `${status} 审计日志写入失败：${res.auditError || '磁盘写入受阻'}`,
              `${status} Audit log write failed: ${res.auditError || 'disk blocked'}`
            )
          : status
      );
      setStagedTrades([]);
      setCsvText('');
      setCsvErrors([]);
      setAiRawText('');
      setAiImageDataUrl('');
      setModalMode('none');
      await loadAnalytics(false);
    } catch (err: any) {
      onToast(`${t('入账失败：', 'Import failed: ')}${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const [pendingDeleteTradeId, setPendingDeleteTradeId] = useState<string | null>(null);

  const handleDeleteTrade = (id: string) => {
    if (blockIfReplaying()) return;
    setPendingDeleteTradeId(id);
  };

  const executeDeleteTrade = async () => {
    if (blockIfReplaying()) return;
    if (!pendingDeleteTradeId) return;
    const id = pendingDeleteTradeId;
    setPendingDeleteTradeId(null);
    try {
      const res = await api.deleteTrade(id, workspaceRoot);
      if (res.auditRecorded === false) {
        onToast(t(`已删除交易记录，但审计日志写入失败：${res.auditError || '磁盘受阻'}`, `Trade deleted, but audit log write failed: ${res.auditError || 'disk error'}`));
      } else {
        onToast(t('已删除交易记录并重算持仓与归因', 'Trade deleted and portfolio recalculated'));
      }
      await loadAnalytics(false);
    } catch (err: any) {
      onToast(`${t('删除失败：', 'Delete failed: ')}${err.message}`);
    }
  };

  const handleSaveSettings = async () => {
    if (blockIfReplaying()) return;
    setSaving(true);
    try {
      const res = await api.updateTradeSettings({
        accountCapital: Number(settingsForm.accountCapital) || 500000,
        commissionRate: Number(settingsForm.commissionRate) || 0.00025,
        maxSinglePct: Number(settingsForm.maxSinglePct) || 25,
        maxThemePct: Number(settingsForm.maxThemePct) || 45,
      }, workspaceRoot);
      if (res.auditRecorded === false) {
        onToast(t(`已更新账户配置，但审计日志写入失败：${res.auditError || '磁盘受阻'}`, `Settings saved, but audit log write failed: ${res.auditError || 'disk error'}`));
      } else {
        onToast(t('已更新账户资金基准与风控集中度红线', 'Account risk settings updated'));
      }
      setModalMode('none');
      await loadAnalytics(false);
    } catch (err: any) {
      onToast(`${t('保存设置失败：', 'Failed to save settings: ')}${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  // 构建月度 PnL 日历网格
  const calendarCells = useMemo(() => {
    const [yStr, mStr] = calMonth.split('-');
    const year = Number(yStr);
    const monthIdx = Number(mStr) - 1;
    if (!year || monthIdx < 0) return [];
    const firstDay = new Date(year, monthIdx, 1);
    const startPad = firstDay.getDay(); // 0=Sun
    const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
    const pnlByDate = new Map((displayData?.pnlCalendar || []).map((c) => [c.date, c]));
    const cells: { day: number | null; dateStr?: string; rec?: TradeLedgerAnalytics['pnlCalendar'][number] }[] = [];
    for (let i = 0; i < startPad; i++) cells.push({ day: null });
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const rec = isReplaying && asOfDate && ds > asOfDate ? undefined : pnlByDate.get(ds);
      cells.push({ day: d, dateStr: ds, rec });
    }
    return cells;
  }, [calMonth, displayData?.pnlCalendar, isReplaying, asOfDate]);

  const filteredTrades = useMemo(() => {
    const list = displayData?.trades || [];
    if (!selectedDay) return list;
    return list.filter((rec) => rec.date === selectedDay);
  }, [displayData?.trades, selectedDay]);

  if (loading && !displayData) {
    return (
      <div className="scroll-page" style={{ textAlign: 'center', padding: 60, color: 'var(--text-muted)' }}>
        <Loader2 size={22} className="spin" /> {t('正在加载交易账本、FIFO 持仓与方法论归因矩阵...', 'Loading trade ledger, FIFO positions & attribution...')}
      </div>
    );
  }

  const viewData = displayData;
  const kpi = viewData?.kpi;
  const stopAlertCount = (viewData?.holdingStopAlerts || []).length;
  const stopUnverifiedCount = (viewData?.holdingStopUnverified || []).length;
  const nativeCurrencyLabel = viewData?.hasMixedCurrencies
    ? t('多币分账', 'Multi-CCY')
    : viewData?.singleCurrency || viewData?.baseCurrency || 'CNY';

  return (
    <div className="scroll-page">
      <div className="cockpit-canvas">
        {/* 1. 顶部命令栏（平铺 1px 底线，单主 CTA + 统一分段次操作，零渐变背景与彩色按钮群） */}
        <header className="cockpit-header">
          <div className="cockpit-header-main">
            <div className="cockpit-title-row">
              <h1 className="cockpit-title">
                {t('交易账本与交割归因', 'Trade Ledger & Attribution')}
              </h1>
              <div className="cockpit-meta-strip">
                {isReplaying && asOfDate ? (
                  <span className="cockpit-status cockpit-status-amber">
                    <span className="cockpit-dot cockpit-dot-amber" />
                    {t(`历史截断 ${asOfDate}`, `As-Of ${asOfDate}`)}
                  </span>
                ) : stopAlertCount > 0 ? (
                  <span className="cockpit-status cockpit-status-crimson">
                    <span className="cockpit-dot cockpit-dot-crimson" />
                    {t(`止损触破 ${stopAlertCount}`, `${stopAlertCount} Stop Hit`)}
                  </span>
                ) : stopUnverifiedCount > 0 ? (
                  <span className="cockpit-status cockpit-status-amber">
                    <span className="cockpit-dot cockpit-dot-amber" />
                    {t(`止损待核 ${stopUnverifiedCount}`, `${stopUnverifiedCount} Unverified`)}
                  </span>
                ) : (
                  <span className="cockpit-status cockpit-status-emerald">
                    <span className="cockpit-dot cockpit-dot-emerald" />
                    {t('止损红线正常', 'Stops Clear')}
                  </span>
                )}

                <span className="cockpit-meta-sep" aria-hidden="true" />

                <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {t(`持仓 ${kpi?.openHoldingsCount ?? 0}`, `Open ${kpi?.openHoldingsCount ?? 0}`)}
                  {' / '}
                  {t(`流水 ${viewData?.trades.length ?? 0}`, `Fills ${viewData?.trades.length ?? 0}`)}
                  {' / '}
                  {nativeCurrencyLabel}
                </span>

                <span className="cockpit-meta-sep" aria-hidden="true" />

                <button
                  type="button"
                  className="cockpit-meta-item mono"
                  disabled={isReplaying}
                  onClick={() => !blockIfReplaying() && setShowExecSlot(true)}
                  title={
                    isReplaying
                      ? t('历史回溯态下不可修改执行插件配置', 'Execution slot is locked during historical replay')
                      : t('可选用户自购券商官方 MiniQMT 本地合规插件槽位（默认关闭）', 'Optional local broker MiniQMT slot (disabled by default)')
                  }
                >
                  <span
                    className={`cockpit-dot ${
                      execSlotState?.slot.miniqmt.enabled ? 'cockpit-dot-emerald' : 'cockpit-dot-muted'
                    }`}
                  />
                  <Sliders size={11} />
                  MiniQMT {execSlotState?.slot.miniqmt.enabled ? t('已开启', 'ON') : t('关闭', 'OFF')}
                </button>
              </div>
            </div>
          </div>

          <div className="cockpit-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isReplaying}
              title={isReplaying ? t('历史回溯态下禁止新增记录', 'Disabled in replay mode') : undefined}
              onClick={() => {
                if (blockIfReplaying()) return;
                setForm((previous) => ({ ...previous, accountType: selectedPostingAccount }));
                setModalMode('manual');
              }}
            >
              <Plus size={14} /> {t('手动记一笔', 'Log Trade')}
            </button>

            <div className="cockpit-action-group" role="group" aria-label={t('计划与导入工具', 'Plan and import tools')}>
              <button
                type="button"
                className="cockpit-seg-btn"
                disabled={isReplaying}
                onClick={() => !blockIfReplaying() && setShowPlanCard(true)}
              >
                <Calculator size={13} /> {t('交易计划卡', 'Plan Card')}
              </button>
              <button
                type="button"
                className="cockpit-seg-btn"
                disabled={isReplaying}
                onClick={() => {
                  if (blockIfReplaying()) return;
                  setStagedTrades([]);
                  setCsvAccount(selectedPostingAccount);
                  setModalMode('csv');
                }}
              >
                <FileSpreadsheet size={13} /> {t('CSV 导入', 'Import CSV')}
              </button>
              <button
                type="button"
                className="cockpit-seg-btn"
                disabled={isReplaying}
                onClick={() => {
                  if (blockIfReplaying()) return;
                  setStagedTrades([]);
                  setCsvAccount(selectedPostingAccount);
                  setModalMode('ai');
                }}
              >
                <Camera size={13} /> {t('AI 识别入账', 'AI Parse')}
              </button>
            </div>

            <button
              type="button"
              className="cockpit-util-btn"
              disabled={isReplaying}
              onClick={() => !blockIfReplaying() && setModalMode('settings')}
            >
              <Settings2 size={13} /> {t('红线设置', 'Risk')}
            </button>
            <button
              type="button"
              className="cockpit-util-btn"
              disabled={refreshing || isReplaying}
              title={isReplaying ? t('历史回溯态已静默实时行情刷新', 'Live quote refresh muted during replay') : undefined}
              onClick={() => !blockIfReplaying() && loadAnalytics(true)}
            >
              <RefreshCw size={13} className={refreshing ? 'spin' : ''} /> {t('刷新实盘价', 'Refresh')}
            </button>
          </div>
        </header>

        {isReplaying && asOfDate && (
          <ReplayMuteNotice
            moduleName={t('交易账本与交割归因', 'Trade Ledger & Attribution')}
            reason={t(
              `历史回溯态已锁定截面日 ${asOfDate}：已按截面日截断所有未来成交流水、日历与卖后择时，历史持仓仅展示截至该日的 FIFO 成本与股数（静默实时现价与止损红警），并禁止录单/导入/删除/改配置。`,
              `Historical replay locked to ${asOfDate}: future fills, calendar entries, and post-exit audits are truncated; holdings show FIFO cost basis only with live prices/stop alerts muted; mutations are disabled.`
            )}
          />
        )}

        {/* 账户严格隔离切换条（实盘 / 模拟 / 全部分账） */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            borderBottom: '1px solid var(--border)',
            marginTop: -10,
          }}
        >
          <div className="seg-tabs" style={{ borderBottom: 'none' }}>
            {(
              [
                { id: 'real', label: t('实盘账户', 'Real Account') },
                { id: 'sim', label: t('模拟账户', 'Sim Account') },
                { id: 'all', label: t('全部(分账)', 'All (Isolated)') },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`seg-tab ${accountFilter === opt.id ? 'active' : ''}`}
                onClick={() => handleAccountFilterChange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)', paddingBottom: 6 }}>
            {t('单股上限', 'Single Cap')} {viewData?.settings.maxSinglePct}%
            {' / '}
            {t('同主题上限', 'Theme Cap')} {viewData?.settings.maxThemePct}%
            {viewData?.stopLossCoverage
              ? ` / ${t('止损核验', 'Stops')} ${viewData.stopLossCoverage.verifiedCount}/${viewData.stopLossCoverage.trackedStopCount}`
              : ''}
          </div>
        </div>

        {/* 持仓止损触发红警清单（扁平 1px 发丝线，零圆角浮盒） */}
        {stopAlertCount > 0 && (
          <section
            className="cockpit-sheet"
            style={{ borderColor: 'color-mix(in srgb, var(--crimson) 45%, var(--border))' }}
          >
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <span className="cockpit-status cockpit-status-crimson">
                  <AlertTriangle size={13} />
                  {t('持仓触破入场硬止损红线预警', 'Hard Stop-Loss Triggered Alerts')}
                </span>
                <span className="mono num" style={{ fontSize: 11.5, color: 'var(--crimson)' }}>
                  {stopAlertCount} {t('项', 'items')}
                </span>
              </div>
            </div>
            <div className="cockpit-ledger-list">
              {viewData!.holdingStopAlerts.map((sa, idx) => (
                <div
                  key={`${sa.accountType || 'real'}-${sa.code}-${idx}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '8px 16px',
                    borderBottom: idx < stopAlertCount - 1 ? '1px solid var(--border)' : 'none',
                    fontSize: 12.5,
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="cockpit-dot cockpit-dot-crimson" />
                  <strong style={{ color: 'var(--text)' }}>{sa.name}</strong>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {sa.code}
                  </span>
                  <span style={{ color: 'var(--text-secondary)' }}>{sa.detail}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 琥珀色待核验止损警示清单（行情过期/降级时明确披露原因与刷新入口） */}
        {stopUnverifiedCount > 0 && (
          <section
            className="cockpit-sheet"
            style={{ borderColor: 'color-mix(in srgb, var(--amber) 45%, var(--border))' }}
          >
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <span className="cockpit-status cockpit-status-amber">
                  <ShieldAlert size={13} />
                  {t(
                    `待核验止损警报（${stopUnverifiedCount}/${viewData?.stopLossCoverage?.trackedStopCount ?? stopUnverifiedCount} 只未完成实时核验）`,
                    `Unverified Stop-Loss Checks (${stopUnverifiedCount}/${viewData?.stopLossCoverage?.trackedStopCount ?? stopUnverifiedCount})`
                  )}
                </span>
              </div>
              <button
                type="button"
                className="cockpit-link-btn"
                onClick={() => loadAnalytics(true)}
                disabled={refreshing || isReplaying}
              >
                <RefreshCw size={12} className={refreshing ? 'spin' : ''} /> {t('重拉实盘价核验', 'Re-verify Quotes')}
              </button>
            </div>
            <div className="cockpit-ledger-list">
              {viewData!.holdingStopUnverified!.map((su, idx) => (
                <div
                  key={`uv-${su.accountType || 'real'}-${su.code}-${idx}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '8px 16px',
                    borderBottom: idx < stopUnverifiedCount - 1 ? '1px solid var(--border)' : 'none',
                    fontSize: 12.5,
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="cockpit-dot cockpit-dot-amber" />
                  <strong style={{ color: 'var(--text)' }}>{su.name}</strong>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {su.code}
                  </span>
                  <span style={{ color: 'var(--text-secondary)' }}>{su.detail}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 多币种独立敞口拆解台账（零左色条、零嵌套小卡片，按原币种独立核算） */}
        {viewData?.hasMixedCurrencies && (viewData.currencyExposure || []).length > 0 && (
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <span className="cockpit-dot cockpit-dot-navy" />
                  {t('多币种分账敞口', 'Multi-Currency Exposure')}
                </h2>
                <span className="cockpit-sheet-meta">
                  {t('按原币种独立核算，不跨币种直接相加', 'Isolated by native currency — no cross-currency summation')}
                </span>
              </div>
              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('估值覆盖', 'Valued')} {viewData.kpi.valuedHoldingsCount ?? 0}/{viewData.kpi.openHoldingsCount}
                {' / '}
                {t('止损核验', 'Stops')} {viewData.stopLossCoverage?.verifiedCount ?? 0}/{viewData.stopLossCoverage?.trackedStopCount ?? 0}
              </span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table className="cockpit-table">
                <thead>
                  <tr>
                    <th>{t('币种', 'Currency')}</th>
                    <th className="num-col">{t('已估值市值', 'Market Value')}</th>
                    <th className="num-col">{t('已实现盈亏', 'Realized P&L')}</th>
                    <th className="num-col">{t('持仓浮盈', 'Unrealized P&L')}</th>
                    <th className="num-col">{t('核价覆盖', 'Valued Coverage')}</th>
                  </tr>
                </thead>
                <tbody>
                  {viewData.currencyExposure!.map((ce) => (
                    <tr key={ce.currency}>
                      <td className="mono" style={{ fontWeight: 700, color: 'var(--navy)' }}>
                        {ce.currency}
                      </td>
                      <td className="num-col mono">
                        {fmtMoney(ce.marketValue, ce.currency).replace(/^\+/, '')}
                      </td>
                      <td className="num-col mono" style={{ fontWeight: 700, color: pnlColor(ce.realizedPnl) }}>
                        {fmtMoney(ce.realizedPnl ?? 0, ce.currency)}
                      </td>
                      <td className="num-col mono" style={{ fontWeight: 700, color: pnlColor(ce.unrealizedPnl) }}>
                        {fmtMoney(ce.unrealizedPnl, ce.currency)}
                        {ce.unrealizedPnl == null && !isReplaying && (
                          <small> · {t('已核小计', 'Valued sub')} {fmtMoney(ce.knownUnrealizedPnl, ce.currency)}</small>
                        )}
                      </td>
                      <td className="num-col mono" style={{ color: 'var(--text-muted)' }}>
                        {ce.valuedHoldingsCount ?? 0}/{ce.holdingsCount} {t('只', 'pos')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* 未配平 / 部分配平卖出对账队列（发丝线行列表，零药丸徽章） */}
        {(viewData?.unmatchedSells || []).length > 0 && (
          <section
            className="cockpit-sheet"
            style={{ borderColor: 'color-mix(in srgb, var(--amber) 45%, var(--border))' }}
          >
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <span className="cockpit-status cockpit-status-amber">
                  <span className="cockpit-dot cockpit-dot-amber" />
                  {t(
                    `待对账卖出队列（${viewData!.unmatchedSells!.length} 笔缺对应买入批次，未配平部分留空盈亏防失真）`,
                    `Unmatched Sell Reconciliation Queue (${viewData!.unmatchedSells!.length} sells missing buy lots)`
                  )}
                </span>
              </div>
            </div>
            <div className="cockpit-ledger-list">
              {viewData!.unmatchedSells!.slice(0, 6).map((u, idx, arr) => (
                <div
                  key={u.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '7.5px 16px',
                    borderBottom: idx < arr.length - 1 ? '1px solid var(--border)' : 'none',
                    fontSize: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <span className="cockpit-dot cockpit-dot-amber" />
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                      {u.accountType === 'sim' ? t('模拟', 'SIM') : t('实盘', 'REAL')}
                    </span>
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                      {u.date}
                    </span>
                    <strong style={{ color: 'var(--text)' }}>{u.name}</strong>
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                      {u.code}
                    </span>
                  </div>
                  <span className="mono num" style={{ color: 'var(--amber)', fontWeight: 600, fontSize: 11.5 }}>
                    {t('已配', 'Matched')} {u.matchedQty} / {t('未配', 'Unmatched')} {u.unmatchedQty}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 2. 6 列统一扁平 1px 发丝线 KPI 台账带（tabular-nums，零独立浮盒阴影） */}
        {kpi && (() => {
          const nativeCcy = viewData?.singleCurrency || viewData?.baseCurrency || 'CNY';
          const fmtCcyAbs = (val: number | null | undefined, ccy = nativeCcy) => {
            if (val == null) return '--';
            return fmtMoney(Math.abs(val), ccy).replace(/^\+/, '');
          };
          const kpiCells: Array<{
            key: string;
            dot?: string;
            dotColor?: string;
            label: string;
            value: string;
            color: string;
            sub: string;
          }> = [
            {
              key: 'totalPnl',
              dotColor: viewData?.hasMixedCurrencies ? 'var(--amber)' : pnlColor(kpi.totalPnl),
              label: isReplaying
                ? viewData?.hasMixedCurrencies
                  ? t('截至截面已实现 (多币)', 'As-Of Realized (Multi)')
                  : t('截至截面已实现盈亏', 'As-Of Realized P&L')
                : viewData?.hasMixedCurrencies
                ? t('总盈亏 (多币)', 'Total P&L (Multi)')
                : t('总盈亏 (已实现+浮盈)', 'Total P&L'),
              value: viewData?.hasMixedCurrencies
                ? t('多币分账', 'Multi-CCY')
                : kpi.totalPnl == null
                ? t('持仓估值待核', 'Incomplete valuation')
                : fmtMoney(kpi.totalPnl, nativeCcy),
              color: viewData?.hasMixedCurrencies ? 'var(--amber)' : pnlColor(kpi.totalPnl),
              sub: viewData?.hasMixedCurrencies
                ? (viewData.currencyExposure || []).map((c) => `${c.currency}:${c.holdingsCount}${t('持', 'O')}/${c.closedCount ?? 0}${t('平', 'C')}`).join(' / ')
                : isReplaying
                ? t(`历史已实现 ${fmtMoney(kpi.totalRealizedPnl, nativeCcy)} · 实时浮盈已静默`, `Realized ${fmtMoney(kpi.totalRealizedPnl, nativeCcy)} · live unrealized muted`)
                : t(
                    `已实现 ${fmtMoney(kpi.totalRealizedPnl, nativeCcy)} / 已核浮盈小计 ${fmtMoney(kpi.knownUnrealizedPnl, nativeCcy)} · 覆盖 ${kpi.valuedHoldingsCount ?? 0}/${kpi.openHoldingsCount}`,
                    `Realized ${fmtMoney(kpi.totalRealizedPnl, nativeCcy)} / Unreal ${fmtMoney(kpi.knownUnrealizedPnl, nativeCcy)} · Cov ${kpi.valuedHoldingsCount ?? 0}/${kpi.openHoldingsCount}`
                  ),
            },
            {
              key: 'winRate',
              dot: 'cockpit-dot-navy',
              label: t('胜率 / 盈亏比 (PF)', 'Win Rate / PF'),
              value: `${kpi.winRatePct != null ? `${kpi.winRatePct}%` : '--'} / ${viewData?.hasMixedCurrencies ? t('分币', 'CCY') : kpi.profitFactor ?? '--'}`,
              color: 'var(--text)',
              sub: `${t('已平仓', 'Closed')} ${kpi.closedCount} ${t('笔', 'fills')} / ${t('均值', 'Avg')} R=${kpi.avgR ?? '--'}`,
            },
            {
              key: 'edgeScore',
              dot: 'cockpit-dot-teal',
              label: t('综合优势分 (Edge)', 'Edge Score'),
              value: `${kpi.edgeScore} / 100`,
              color: 'var(--navy)',
              sub: `${t('计划执行均分', 'Plan Exec')} ${kpi.avgPlanScore} / 10`,
            },
            {
              key: 'position',
              dot: kpi.positionRatioPct == null ? 'cockpit-dot-amber' : 'cockpit-dot-navy',
              label: t('当前仓位 / 估值市值', 'Exposure / MV'),
              value: isReplaying
                ? t('回溯静默', 'Replay Muted')
                : kpi.positionRatioPct != null
                ? `${kpi.positionRatioPct}%`
                : (kpi.valuedHoldingsCount ?? 0) < kpi.openHoldingsCount
                ? t('估值待核', 'Quotes missing')
                : t('缺汇率暂停', 'FX Needed'),
              color: kpi.positionRatioPct == null ? 'var(--amber)' : 'var(--text)',
              sub: `${t('持仓', 'Open')} ${kpi.openHoldingsCount} (${t('核价', 'Val')} ${kpi.valuedHoldingsCount ?? kpi.openHoldingsCount})${
                kpi.totalMarketValue != null ? ` / ${fmtCcyAbs(kpi.totalMarketValue, nativeCcy)}` : ''
              }`,
            },
            {
              key: 'dayT',
              dotColor: viewData?.hasMixedCurrencies ? 'var(--amber)' : pnlColor(kpi.dayTPnl),
              label: t('日内做T净战绩', 'Intraday T P&L'),
              value: viewData?.hasMixedCurrencies ? t('多币分账', 'Multi-CCY') : fmtMoney(kpi.dayTPnl, nativeCcy),
              color: viewData?.hasMixedCurrencies ? 'var(--amber)' : pnlColor(kpi.dayTPnl),
              sub: `${t('同日回转配对', 'Intraday pairs')} ${kpi.dayTCount} ${t('笔', '')}`,
            },
            {
              key: 'mistakeCost',
              dotColor: viewData?.hasMixedCurrencies
                ? 'var(--amber)'
                : (kpi.totalMistakeCost || 0) > 0
                ? downColor
                : upColor,
              label: t('违纪坏习惯成本', 'Mistake Cost'),
              value: viewData?.hasMixedCurrencies
                ? t('多币分账', 'Multi-CCY')
                : (kpi.totalMistakeCost || 0) > 0
                ? `-${fmtCcyAbs(kpi.totalMistakeCost, nativeCcy)}`
                : fmtCcyAbs(0, nativeCcy),
              color: viewData?.hasMixedCurrencies
                ? 'var(--amber)'
                : (kpi.totalMistakeCost || 0) > 0
                ? downColor
                : upColor,
              sub: 'Edgewonk Mistake Cost',
            },
          ];

          return (
            <section
              className="cockpit-sheet"
              aria-label={t('交易账本核心绩效指标', 'Trade Ledger Core KPIs')}
            >
              <div className="cockpit-grid-6 cockpit-hairline-grid">
                {kpiCells.map((cell) => (
                  <div
                    key={cell.key}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                      padding: '13px 15px',
                      minWidth: 0,
                    }}
                  >
                    <div className="cockpit-kpi-head">
                      <span className="cockpit-kpi-label" style={{ fontSize: 11.5 }}>
                        <span
                          className={`cockpit-dot ${cell.dot || ''}`}
                          style={cell.dotColor ? { background: cell.dotColor } : undefined}
                        />
                        {cell.label}
                      </span>
                    </div>
                    <div
                      className="cockpit-kpi-value mono num"
                      style={{ fontSize: 19, color: cell.color, letterSpacing: '-0.02em', overflowWrap: 'anywhere' }}
                      title={cell.value}
                    >
                      {cell.value}
                    </div>
                    <div className="cockpit-kpi-sub" title={cell.sub}>
                      {cell.sub}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          );
        })()}

        {/* 3. 中部双栏统一分析带：月度盈亏热力日历 + 在途持仓与同方向集中度红线 */}
        <section className="cockpit-split-2">
          {/* 左栏：月度盈亏热力日历 */}
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">{t('月度盈亏热力日历', 'Monthly PnL Calendar')}</h2>
                {selectedDay && (
                  <button
                    type="button"
                    className="cockpit-link-btn"
                    style={{ color: 'var(--navy)' }}
                    onClick={() => setSelectedDay(null)}
                  >
                    {t(`清除筛选 (${selectedDay})`, `Clear (${selectedDay})`)}
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Calendar size={13} style={{ color: 'var(--text-muted)' }} />
                <input
                  type="month"
                  className="input mono"
                  style={{ width: 130, padding: '3px 7px', fontSize: 12 }}
                  max={isReplaying && asOfDate ? asOfDate.slice(0, 7) : undefined}
                  value={calMonth}
                  onChange={(e) => {
                    const nextMonth = e.target.value;
                    if (isReplaying && asOfDate && nextMonth > asOfDate.slice(0, 7)) {
                      setCalMonth(asOfDate.slice(0, 7));
                      return;
                    }
                    setCalMonth(nextMonth);
                  }}
                />
              </div>
            </div>

            <div className="cockpit-pane-body">
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
                  gap: 4,
                  fontSize: 11,
                  fontWeight: 600,
                  textAlign: 'center',
                  marginBottom: 6,
                  color: 'var(--text-muted)',
                }}
              >
                {(lang === 'en' ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : ['日', '一', '二', '三', '四', '五', '六']).map((d) => (
                  <div key={d}>{d}</div>
                ))}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 4 }}>
                {calendarCells.map((c, idx) => {
                  if (!c.day) return <div key={`pad-${idx}`} />;
                  const hasRec = Boolean(c.rec);
                  const isMixedDay = Boolean(c.rec?.mixedCurrency);
                  const isPos = hasRec && !isMixedDay && c.rec!.pnl != null && c.rec!.pnl > 0;
                  const isNeg = hasRec && !isMixedDay && c.rec!.pnl != null && c.rec!.pnl < 0;
                  const isSelected = selectedDay === c.dateStr;
                  return (
                    <div
                      key={c.dateStr}
                      onClick={() => hasRec && setSelectedDay(isSelected ? null : c.dateStr!)}
                      title={
                        hasRec && c.rec?.byCurrency
                          ? Object.entries(c.rec.byCurrency)
                              .map(([ccy, val]) => `${ccy}: ${fmtMoney(val, ccy)}`)
                              .join(' | ')
                          : undefined
                      }
                      style={{
                        minHeight: 50,
                        minWidth: 0,
                        padding: '4px 5px',
                        borderRadius: 'var(--radius-xs)',
                        cursor: hasRec ? 'pointer' : 'default',
                        background: isMixedDay
                          ? 'var(--amber-soft)'
                          : isPos
                          ? `color-mix(in srgb, ${upColor} 11%, transparent)`
                          : isNeg
                          ? `color-mix(in srgb, ${downColor} 11%, transparent)`
                          : 'var(--bg-soft)',
                        border: isSelected
                          ? '1.5px solid var(--navy)'
                          : `1px solid ${
                              isPos
                                ? `color-mix(in srgb, ${upColor} 32%, var(--border))`
                                : isNeg
                                ? `color-mix(in srgb, ${downColor} 32%, var(--border))`
                                : 'var(--border)'
                            }`,
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div
                        className="mono num"
                        style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--text-muted)' }}
                      >
                        <span>{c.day}</span>
                        {hasRec && <span>{c.rec!.count}{t('笔', 'x')}</span>}
                      </div>
                      {hasRec && (
                        <div
                          className="mono num"
                          style={{
                            fontSize: 10.5,
                            fontWeight: 700,
                            color: isMixedDay ? 'var(--amber)' : pnlColor(c.rec!.pnl),
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {isMixedDay
                            ? t('多币', 'Multi')
                            : c.rec!.pnl != null
                            ? `${c.rec!.pnl >= 0 ? '+' : '-'}${
                                c.rec!.currency === 'USD' ? '$' : c.rec!.currency === 'HKD' ? 'HK$' : '¥'
                              }${Math.round(Math.abs(c.rec!.pnl))}`
                            : '--'}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 右栏：在途持仓 & 同方向多标签集中度红线 */}
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <h2 className="cockpit-sheet-title">
                {isReplaying && asOfDate
                  ? t(`截至 ${asOfDate} 历史持仓（仅成本）`, `Historical Holdings As-Of ${asOfDate} (Cost Only)`)
                  : t('在途持仓与集中度红线', 'Open Holdings & Concentration')}
              </h2>
              <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {t('单股', 'Single')} ≤ {viewData?.settings.maxSinglePct}% / {t('主题', 'Theme')} ≤ {viewData?.settings.maxThemePct}%
              </span>
            </div>

            {(viewData?.holdings || []).length === 0 ? (
              <div className="cockpit-calm-line" style={{ color: 'var(--text-muted)', padding: '24px 16px' }}>
                {isReplaying && asOfDate
                  ? t(`截至 ${asOfDate} 无在途持仓记录。`, `No open holdings as of ${asOfDate}.`)
                  : t(
                      '当前无在途持仓，可通过顶部「手动记一笔」「CSV 导入」或「AI 识别入账」建立持仓并自动映射 K 线止损位。',
                      'No open holdings. Log a trade or import broker CSV/fills to track cost basis and stop-loss lines.'
                    )}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="cockpit-table">
                  <thead>
                    <tr>
                      <th>{t('标的 / 主题', 'Symbol / Theme')}</th>
                      <th className="num-col">{t('股数 / 仓位', 'Qty / Wt')}</th>
                      <th className="num-col">{t('成本 → 现价', 'Cost → Last')}</th>
                      <th className="num-col">{t('浮盈', 'Unreal P&L')}</th>
                      <th className="num-col">{t('止损距离', 'Stop Dist')}</th>
                      <th style={{ width: 42 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {viewData!.holdings.map((h) => (
                      <tr key={h.positionKey || `${h.accountType || 'real'}::${h.marketKind}::${h.code}`}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span
                              className={`cockpit-dot ${
                                h.accountType === 'sim' ? 'cockpit-dot-amber' : 'cockpit-dot-navy'
                              }`}
                              title={h.accountType === 'sim' ? t('模拟账户', 'Sim') : t('实盘账户', 'Real')}
                            />
                            <strong style={{ color: 'var(--text)' }}>{h.name}</strong>
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                              {h.accountType === 'sim' ? t('模拟', 'SIM') : t('实盘', 'REAL')} / {h.currency}
                            </span>
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 1 }}>
                            {h.code}
                            {h.themes.length ? ` · ${h.themes.join('/')}` : ''}
                          </div>
                        </td>
                        <td className="num-col mono">
                          <div>{h.quantity}</div>
                          {h.weightPct != null ? (
                            <div
                              style={{
                                fontSize: 11,
                                color: h.exceedsSingleCap ? 'var(--crimson)' : 'var(--text-muted)',
                                fontWeight: h.exceedsSingleCap ? 700 : 500,
                              }}
                            >
                              {h.weightPct}%{h.exceedsSingleCap ? ` ${t('超限', 'CAP!')}` : ''}
                            </div>
                          ) : (
                            <div
                              style={{ fontSize: 10.5, color: 'var(--amber)' }}
                              title={
                                isReplaying
                                  ? t('历史回溯态已静默实时现价估值', 'Live valuation muted in replay mode')
                                  : t('持仓币种与本位币本金不一致，缺汇率时暂停单股占比红线', 'Position currency differs from base capital; weight cap paused without FX')
                              }
                            >
                              {isReplaying ? t('回溯静默', 'Muted') : t('缺汇率', 'No FX')}
                            </div>
                          )}
                        </td>
                        <td className="num-col mono" style={{ fontSize: 12 }}>
                          <span style={{ color: 'var(--text-secondary)' }}>{h.avgCost.toLocaleString(undefined, { maximumFractionDigits: 6 })}</span>
                          {' → '}
                          {h.currentPrice != null ? (
                            <strong style={{ color: 'var(--text)' }}>{h.currentPrice}</strong>
                          ) : (
                            <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                              <span className="cockpit-dot cockpit-dot-amber" />
                              {isReplaying ? t('静默', 'Muted') : t('待核', 'N/A')}
                            </span>
                          )}
                        </td>
                        <td
                          className="num-col mono"
                          style={{
                            color: h.unrealizedPnl != null ? pnlColor(h.unrealizedPnl) : 'var(--text-muted)',
                            fontWeight: 700,
                          }}
                        >
                          {h.unrealizedPnl != null && h.unrealizedPct != null ? (
                            <>
                              <div>
                                {h.unrealizedPct >= 0 ? '+' : ''}
                                {h.unrealizedPct}%
                              </div>
                              <div style={{ fontSize: 11, fontWeight: 600 }}>
                                {fmtMoney(h.unrealizedPnl, h.currency)}
                              </div>
                            </>
                          ) : (
                            <span>—</span>
                          )}
                        </td>
                        <td className="num-col mono" style={{ fontSize: 11.5 }}>
                          {h.stopLossPrice ? (
                            h.stopCheckStatus === 'unverified' ? (
                              <span style={{ color: 'var(--amber)', fontWeight: 600 }}>
                                {h.stopLossPrice} ({isReplaying ? t('静默', 'Muted') : t('待核', 'Unver')})
                              </span>
                            ) : (
                              <span
                                style={{
                                  color: h.hitStop ? 'var(--crimson)' : 'var(--text-secondary)',
                                  fontWeight: h.hitStop ? 700 : 500,
                                }}
                              >
                                {h.stopLossPrice} ({h.stopDistPct != null ? `${h.stopDistPct}%` : '-'})
                              </span>
                            )
                          ) : (
                            <span style={{ color: 'var(--amber)' }}>{t('未设止损', 'No Stop')}</span>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="cockpit-util-btn"
                            style={{ padding: '4px 6px' }}
                            onClick={() => onOpenTechnical(h.secid || h.code, h.accountType === 'sim' ? 'sim' : 'real')}
                            title={t(
                              `在技术实验室 K 线图上查看 [${h.accountType === 'sim' ? '模拟' : '实盘'}] B/S 点位与支撑压力`,
                              `View [${h.accountType === 'sim' ? 'SIM' : 'REAL'}] B/S markers & levels on K-line`
                            )}
                          >
                            <Crosshair size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* 同方向多标签集中度暴露条（发丝线隔断） */}
            {(viewData?.themeExposure || []).length > 0 && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  borderTop: '1px solid var(--border)',
                  padding: '12px 16px 14px',
                }}
              >
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)' }}>
                  {t('同方向 / 同主题集中度暴露（多标签叠加，防隐性单因子押注）', 'Theme / Factor Concentration Exposure')}
                </div>
                {viewData!.themeExposure.map((te) => (
                  <div key={te.theme} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, minWidth: 0 }}>
                    <span
                      style={{
                        width: 92,
                        flexShrink: 0,
                        fontWeight: 600,
                        color: 'var(--text)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {te.theme}
                    </span>
                    <div className="cockpit-cred-track" style={{ flex: 1 }}>
                      <div
                        className="cockpit-cred-fill"
                        style={{
                          width: `${te.weightPct != null ? Math.min(100, te.weightPct) : 0}%`,
                          background: te.exceedsThemeCap ? 'var(--crimson)' : 'var(--navy)',
                        }}
                      />
                    </div>
                    <span
                      className="mono num"
                      style={{
                        minWidth: 96,
                        textAlign: 'right',
                        color: te.exceedsThemeCap
                          ? 'var(--crimson)'
                          : te.weightPct == null
                          ? 'var(--amber)'
                          : 'var(--text)',
                        fontWeight: 700,
                        fontSize: 11.5,
                      }}
                    >
                      {te.weightPct != null
                        ? `${te.weightPct}%${te.exceedsThemeCap ? ` ${t('超限', 'CAP')}` : ''}`
                        : Object.entries(te.byCurrency || {})
                            .map(([ccy, val]) => `${ccy} ${Math.round(val).toLocaleString()}`)
                            .join(' / ') || t('缺汇率', 'No FX')}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* 4. 归因双栏带：Playbook 方法论卡片实盘胜率矩阵 + Edgewonk 行为错因成本榜 */}
        <section className="cockpit-split-2">
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">{t('Playbook 方法论卡片实战归因', 'Methodology Card Attribution')}</h2>
                <ModuleHelp topic="tradeAttribution" />
              </div>
              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {(viewData?.cardAttribution || []).length} {t('项', 'cards')}
              </span>
            </div>
            {(viewData?.cardAttribution || []).length === 0 ? (
              <div className="cockpit-calm-line" style={{ color: 'var(--text-muted)', padding: '20px 16px' }}>
                {t('暂无已平仓交易归因数据（录单时标注卡号如 067/159/190 即可自动统计）', 'No closed trade card attribution yet.')}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="cockpit-table">
                  <thead>
                    <tr>
                      <th>{t('方法论卡片', 'Rule Card')}</th>
                      <th className="num-col">{t('平仓笔数', 'Closed')}</th>
                      <th className="num-col">{t('胜率', 'Win Rate')}</th>
                      <th className="num-col">{t('平均 R', 'Avg R')}</th>
                      <th className="num-col">{t('累计盈亏', 'Total P&L')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {viewData!.cardAttribution.map((c) => (
                      <tr key={c.cardId}>
                        <td>
                          {c.cardId !== '未标卡' ? (
                            <button
                              type="button"
                              className="ref-chip ref-chip-method"
                              onClick={() => onOpenEntity({ kind: 'methodology', id: c.cardId })}
                            >
                              {t(`卡${c.cardId}`, `M:${c.cardId}`)} · {c.cardTitle.slice(0, 18)}
                            </button>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                              {c.cardTitle === '未标卡' ? t('未标卡', 'Untagged') : c.cardTitle}
                            </span>
                          )}
                        </td>
                        <td className="num-col mono">{c.count}</td>
                        <td className="num-col mono" style={{ fontWeight: 700 }}>
                          {c.winRatePct}%
                        </td>
                        <td className="num-col mono">{c.avgR != null ? `${c.avgR}R` : '--'}</td>
                        <td
                          className="num-col mono"
                          style={{
                            color: c.mixedCurrency ? 'var(--amber)' : pnlColor(c.totalPnl),
                            fontWeight: 700,
                            fontSize: 12,
                          }}
                        >
                          {c.mixedCurrency && c.byCurrency
                            ? Object.entries(c.byCurrency)
                                .map(([ccy, val]) => fmtMoney(val, ccy))
                                .join(' / ')
                            : fmtMoney(c.totalPnl, c.currency || viewData?.singleCurrency || 'CNY')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <h2 className="cockpit-sheet-title">{t('行为错因成本榜', 'Behavior & Mistake Cost')}</h2>
              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                Edgewonk
              </span>
            </div>
            {(viewData?.mistakeAttribution || []).length === 0 ? (
              <div className="cockpit-calm-line" style={{ color: 'var(--text-muted)', padding: '20px 16px' }}>
                {t('暂无平仓交易行为标签归因', 'No closed trade behavior attribution yet.')}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="cockpit-table">
                  <thead>
                    <tr>
                      <th>{t('交易行为 / 情绪标签', 'Behavior Tag')}</th>
                      <th className="num-col">{t('笔数', 'Count')}</th>
                      <th className="num-col">{t('胜率', 'Win Rate')}</th>
                      <th className="num-col">{t('累计净盈亏', 'Net P&L')}</th>
                      <th className="num-col">{t('纯亏损成本', 'Loss Cost')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {viewData!.mistakeAttribution.map((m) => (
                      <tr key={m.tag}>
                        <td>
                          <span
                            className={`cockpit-status ${
                              m.isDiscipline ? 'cockpit-status-emerald' : 'cockpit-status-crimson'
                            }`}
                          >
                            <span
                              className={`cockpit-dot ${
                                m.isDiscipline ? 'cockpit-dot-emerald' : 'cockpit-dot-crimson'
                              }`}
                            />
                            {m.tag}
                          </span>
                        </td>
                        <td className="num-col mono">{m.count}</td>
                        <td className="num-col mono">{m.winRatePct}%</td>
                        <td
                          className="num-col mono"
                          style={{
                            color: m.mixedCurrency ? 'var(--amber)' : pnlColor(m.totalPnl),
                            fontWeight: 700,
                            fontSize: 12,
                          }}
                        >
                          {m.mixedCurrency && m.byCurrency
                            ? Object.entries(m.byCurrency)
                                .map(([ccy, val]) => fmtMoney(val, ccy))
                                .join(' / ')
                            : fmtMoney(m.totalPnl, m.currency || viewData?.singleCurrency || 'CNY')}
                        </td>
                        <td
                          className="num-col mono"
                          style={{
                            color: m.mixedCurrency
                              ? 'var(--amber)'
                              : (m.lossCost || 0) > 0
                              ? downColor
                              : 'var(--text-muted)',
                            fontSize: 12,
                          }}
                        >
                          {m.mixedCurrency && m.lossByCurrency
                            ? Object.entries(m.lossByCurrency)
                                .map(([ccy, val]) => `-${fmtMoney(val, ccy).replace(/^\+/, '')}`)
                                .join(' / ') || '0'
                            : (m.lossCost || 0) > 0
                            ? `-${fmtMoney(m.lossCost, m.currency || viewData?.singleCurrency || 'CNY').replace(/^\+/, '')}`
                            : fmtMoney(0, m.currency || viewData?.singleCurrency || 'CNY')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        {/* 5. 全量交易流水与卖后择时审计台账 */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                {t('交易执行流水与卖后择时审计', 'Execution Ledger & Post-Exit Audit')}
              </h2>
              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {filteredTrades.length} {t('条', 'fills')}
                {selectedDay ? ` / ${selectedDay}` : ''}
              </span>
            </div>
            {selectedDay && (
              <button type="button" className="cockpit-link-btn" onClick={() => setSelectedDay(null)}>
                {t('显示全部日期', 'Show All Dates')}
              </button>
            )}
          </div>

          {filteredTrades.length === 0 ? (
            <div className="cockpit-calm-line" style={{ color: 'var(--text-muted)', padding: '24px 16px' }}>
              {t(
                '尚无交易记录。点击顶部「手动记一笔」「CSV 导入」或「AI 识别入账」建立实盘/模拟账本。',
                'No trade fills yet. Use Log Trade, Import CSV, or AI Parse above.'
              )}
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="cockpit-table">
                <thead>
                  <tr>
                    <th>{t('日期 / 方向', 'Time / Side')}</th>
                    <th>{t('标的', 'Symbol')}</th>
                    <th className="num-col">{t('成交价 × 数量 (费)', 'Price × Qty (Fee)')}</th>
                    <th className="num-col">{t('FIFO 盈亏 / R倍数', 'FIFO P&L / R')}</th>
                    <th className="num-col">{t('MFE / MAE', 'MFE / MAE')}</th>
                    <th>{t('卖后 T+5 / T+20 审计', 'Post-Exit Audit')}</th>
                    <th>{t('卡片 & 行为标签', 'Cards & Behavior')}</th>
                    <th style={{ width: 68 }} />
                  </tr>
                </thead>
                <tbody>
                  {filteredTrades.map((tr) => (
                    <tr key={tr.id}>
                      <td>
                        <div className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {tr.date} {tr.time}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 }}>
                          <span
                            className={`cockpit-status ${tr.side === 'BUY' ? 'cockpit-status-crimson' : ''}`}
                            style={{
                              fontSize: 11.5,
                              color: tr.side === 'SELL' ? 'var(--teal)' : undefined,
                            }}
                          >
                            <span
                              className={`cockpit-dot ${
                                tr.side === 'BUY' ? 'cockpit-dot-crimson' : 'cockpit-dot-teal'
                              }`}
                            />
                            {tr.side === 'BUY' ? t('买入 B', 'BUY') : t('卖出 S', 'SELL')}
                          </span>
                          {tr.isDayT && (
                            <span className="mono" style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--violet)' }}>
                              {t('做T', 'DayT')}
                            </span>
                          )}
                          {tr.accountType === 'sim' && (
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                              {t('模拟', 'SIM')}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <strong style={{ color: 'var(--text)' }}>{tr.name}</strong>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 1 }}>
                          {tr.code}
                          {tr.themes.length ? ` · ${tr.themes.join('/')}` : ''}
                        </div>
                      </td>
                      <td className="num-col mono" style={{ fontSize: 12 }}>
                        <div>
                          {tr.price} × {tr.quantity}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {t('费', 'Fee')} {tr.fee}
                        </div>
                      </td>
                      <td className="num-col mono">
                        {tr.side === 'SELL' ? (
                          tr.reconciliationStatus === 'unmatched' || tr.realizedPnl == null ? (
                            <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                              <span className="cockpit-dot cockpit-dot-amber" />
                              {t('未配平 (缺买批)', 'Unmatched')}
                            </span>
                          ) : (
                            <>
                              <div style={{ color: pnlColor(tr.realizedPnl), fontWeight: 700 }}>
                                {fmtMoney(tr.realizedPnl, tr.currency)} (
                                {tr.returnPct != null ? `${tr.returnPct >= 0 ? '+' : ''}${tr.returnPct}%` : '--'})
                              </div>
                                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                  {tr.holdingDays ?? '-'}
                                  {t('天', 'd')}
                                  {tr.rMultiple != null
                                    ? ` · ${tr.rMultiple}R`
                                    : t(` · 总 R 待核（止损覆盖 ${tr.riskCoveragePct ?? 0}%）`, ` · R pending (stop cov ${tr.riskCoveragePct ?? 0}%)`)}
                                  {tr.rMultiple == null &&
                                    tr.coveredRMultiple != null &&
                                    t(` · 已覆盖部分 ${tr.coveredRMultiple}R`, ` · Covered ${tr.coveredRMultiple}R`)}
                                  {tr.reconciliationStatus === 'partial_unmatched' && (
                                    <span style={{ color: 'var(--amber)', marginLeft: 4 }}>
                                      ({t('部分配平', 'Partial')} {tr.matchedQty}/{tr.quantity})
                                    </span>
                                  )}
                                </div>
                              </>
                            )
                          ) : (
                            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {tr.stopLossPrice ? `${t('止损', 'Stop')} ${tr.stopLossPrice}` : t('建仓', 'Open')}
                            </span>
                          )}
                        </td>
                        <td className="num-col mono" style={{ fontSize: 11.5 }}>
                          {tr.observedMfePct != null ? (
                            <>
                              <span style={{ color: upColor }}>≥ +{tr.observedMfePct}%</span>
                              {' / '}
                              <span style={{ color: downColor }}>≤ {tr.observedMaePct}%</span>
                              <small style={{ display: 'block' }}>
                                {tr.excursionBasis === 'minute'
                                  ? t('含可核分钟，成交分钟除外', 'Verified mins excl. fill min')
                                  : tr.excursionBasis === 'daily'
                                  ? t('仅完整持有日和成交价', 'Full hold days & fill price only')
                                  : t('仅成交价', 'Fill price only')}{' '}
                                · {t('按批次成本加权，全程极值待核', 'Lot-weighted; full extremes pending')}
                              </small>
                              <button
                                className="btn btn-ghost btn-sm"
                                onClick={() => !blockIfReplaying() && void loadAnalytics(true, tr.id)}
                                disabled={refreshing || isReplaying}
                              >
                                {t('核对区间行情', 'Verify Range')}
                              </button>
                            </>
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>--</span>
                          )}
                        </td>
                      <td style={{ fontSize: 11.5 }}>
                        {tr.exitAudit ? (
                          <div>
                            <span
                              className={`cockpit-status ${
                                tr.exitAudit.verdict === '神级逃顶' || tr.exitAudit.verdict === '有效止盈/避险'
                                  ? 'cockpit-status-emerald'
                                  : tr.exitAudit.verdict === '严重卖飞'
                                  ? 'cockpit-status-crimson'
                                  : 'cockpit-status-amber'
                              }`}
                              style={{ fontSize: 11.5 }}
                            >
                              <span
                                className={`cockpit-dot ${
                                  tr.exitAudit.verdict === '神级逃顶' || tr.exitAudit.verdict === '有效止盈/避险'
                                    ? 'cockpit-dot-emerald'
                                    : tr.exitAudit.verdict === '严重卖飞'
                                    ? 'cockpit-dot-crimson'
                                    : 'cockpit-dot-amber'
                                }`}
                              />
                              {tr.exitAudit.verdict}
                            </span>
                            <div className="mono num" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                              T+5 {tr.exitAudit.afterT5Pct != null ? `${tr.exitAudit.afterT5Pct}%` : '-'}
                              {' / '}
                              T+20 {tr.exitAudit.afterT20Pct != null ? `${tr.exitAudit.afterT20Pct}%` : '-'}
                            </div>
                          </div>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>--</span>
                        )}
                      </td>
                      <td style={{ fontSize: 11.5 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: tr.note ? 2 : 0 }}>
                          <span
                            className={`cockpit-status ${
                              tr.emotionTag === '按计划执行' ? 'cockpit-status-emerald' : 'cockpit-status-amber'
                            }`}
                            style={{ fontSize: 11.5 }}
                          >
                            <span
                              className={`cockpit-dot ${
                                tr.emotionTag === '按计划执行' ? 'cockpit-dot-emerald' : 'cockpit-dot-amber'
                              }`}
                            />
                            {tr.emotionTag}
                          </span>
                          {tr.cardIds.map((cid) => (
                            <button
                              key={cid}
                              type="button"
                              className="ref-chip ref-chip-method"
                              onClick={() => onOpenEntity({ kind: 'methodology', id: cid })}
                            >
                              {t(`卡${cid}`, `M:${cid}`)}
                            </button>
                          ))}
                        </div>
                        {tr.note && <div style={{ color: 'var(--text-muted)', fontSize: 11 }}>{tr.note}</div>}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 2 }}>
                          <button
                            type="button"
                            className="cockpit-util-btn"
                            style={{ padding: '4px 6px' }}
                            onClick={() => onOpenTechnical(tr.code, tr.accountType === 'sim' ? 'sim' : 'real')}
                            title={t(
                              `在 K 线图查看 [${tr.accountType === 'sim' ? '模拟' : '实盘'}] B/S 点位`,
                              `View [${tr.accountType === 'sim' ? 'SIM' : 'REAL'}] B/S markers on K-line`
                            )}
                          >
                            <Crosshair size={13} />
                          </button>
                          <button
                            type="button"
                            className="cockpit-util-btn"
                            style={{ padding: '4px 6px' }}
                            disabled={isReplaying}
                            onClick={() => handleDeleteTrade(tr.id)}
                            title={isReplaying ? t('历史回溯态下禁止删除', 'Disabled in replay mode') : t('删除', 'Delete')}
                          >
                            <Trash2 size={13} color="var(--crimson)" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* ================================================================= */}
      {/* 弹窗：手动录单 / CSV 导入 / AI 截图识别导入 / 账户设置              */}
      {/* ================================================================= */}
      {modalMode !== 'none' && !isReplaying && (
        <div className="modal-backdrop" onClick={() => setModalMode('none')}>
          <div className="modal-box" style={{ maxWidth: 740 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong>
                {modalMode === 'manual'
                  ? t('手动记录一笔实盘 / 模拟交易', 'Log Real / Sim Trade Fill')
                  : modalMode === 'csv'
                  ? t('券商交割单 CSV / Excel 制表符批量导入', 'Batch Import Broker CSV / TSV')
                  : modalMode === 'ai'
                  ? t('AI 识别券商交割单截图 / 成交短信一键入账', 'AI Parse Fill Screenshot / SMS')
                  : t('账户资金基准与风控红线设置', 'Account Capital & Risk Caps')}
              </strong>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setModalMode('none')}>
                <X size={16} />
              </button>
            </div>

            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {modalMode === 'manual' && (
                <>
                  <div className="cockpit-grid-4" style={{ gap: 8 }}>
                    <div>
                      <label className="field-label">{t('方向', 'Side')}</label>
                      <select className="select" value={form.side} onChange={(e) => setForm((p) => ({ ...p, side: e.target.value as any }))}>
                        <option value="BUY">{t('买入 (BUY)', 'BUY')}</option>
                        <option value="SELL">{t('卖出 (SELL)', 'SELL')}</option>
                      </select>
                    </div>
                    <div>
                      <label className="field-label">{t('账户性质', 'Account')}</label>
                      <select required aria-label={t('账户性质', 'Account')} className="select" value={form.accountType} onChange={(e) => setForm((p) => ({ ...p, accountType: e.target.value as any }))}>
                        <option value="" disabled>{t('请选择入账账户', 'Choose posting account')}</option>
                        <option value="real">{t('实盘账户', 'Real Account')}</option>
                        <option value="sim">{t('模拟演练', 'Sim Account')}</option>
                      </select>
                    </div>
                    <div>
                      <label className="field-label">{t('成交日期', 'Trade Date')}</label>
                      <input type="date" className="input mono" value={form.date} onChange={(e) => setForm((p) => ({ ...p, date: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('成交时间', 'Trade Time')}</label>
                      <input className="input mono" value={form.time} onChange={(e) => setForm((p) => ({ ...p, time: e.target.value }))} />
                    </div>
                  </div>

                  <div className="cockpit-grid-4" style={{ gap: 8 }}>
                    <div>
                      <label className="field-label">{t('代码 *', 'Code *')}</label>
                      <input className="input mono" placeholder="300308 / NVDA" value={form.code} onChange={(e) => setForm((p) => ({ ...p, code: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('标的简称', 'Symbol Name')}</label>
                      <input className="input" placeholder={t('中际旭创', 'Symbol Name')} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('成交均价 *', 'Fill Price *')}</label>
                      <input type="number" step="any" className="input mono" value={form.price} onChange={(e) => setForm((p) => ({ ...p, price: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('成交股数 *', 'Quantity *')}</label>
                      <input type="number" className="input mono" value={form.quantity} onChange={(e) => setForm((p) => ({ ...p, quantity: e.target.value }))} />
                    </div>
                  </div>

                  <div className="cockpit-grid-4" style={{ gap: 8 }}>
                    <div>
                      <label className="field-label">{t('入场预设硬止损价 (算R倍数)', 'Initial Hard Stop (for R)')}</label>
                      <input type="number" step="0.01" className="input mono" placeholder={t('如 112.50', 'e.g. 112.50')} value={form.stopLossPrice} onChange={(e) => setForm((p) => ({ ...p, stopLossPrice: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('目标止盈价', 'Target Price')}</label>
                      <input type="number" step="0.01" className="input mono" value={form.targetPrice} onChange={(e) => setForm((p) => ({ ...p, targetPrice: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('关联方法论卡号', 'Rule Card IDs')}</label>
                      <input className="input mono" placeholder={t('如 061/159/190', 'e.g. 061/159/190')} value={form.cardIds} onChange={(e) => setForm((p) => ({ ...p, cardIds: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('所属主题 (算集中度)', 'Themes (Concentration)')}</label>
                      <input className="input" placeholder={t('如 光模块/AI算力', 'e.g. Optics/AI Compute')} value={form.themes} onChange={(e) => setForm((p) => ({ ...p, themes: e.target.value }))} />
                    </div>
                  </div>

                  <div className="cockpit-grid-3" style={{ gap: 8 }}>
                    <div>
                      <label className="field-label">{t('行为与情绪标签', 'Behavior / Emotion Tag')}</label>
                      <select className="select" value={form.emotionTag} onChange={(e) => setForm((p) => ({ ...p, emotionTag: e.target.value }))}>
                        {(viewData?.emotionTagOptions || ['按计划执行', 'FOMO追高', '扛单不止损']).map((opt) => (
                          <option key={opt} value={opt}>{opt}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="field-label">{t('计划执行打分(1-10)', 'Plan Execution Score (1-10)')}</label>
                      <input type="number" min={1} max={10} className="input mono" value={form.planScore} onChange={(e) => setForm((p) => ({ ...p, planScore: e.target.value }))} />
                    </div>
                    <div>
                      <label className="field-label">{t('复盘备注', 'Review Note')}</label>
                      <input className="input" placeholder={t('简记买/卖逻辑触发器...', 'Brief entry/exit trigger note...')} value={form.note} onChange={(e) => setForm((p) => ({ ...p, note: e.target.value }))} />
                    </div>
                  </div>
                </>
              )}

              {(modalMode === 'csv' || modalMode === 'ai') && (
                <label>{t('入账账户', 'Target Account')}
                      <select className="select" value={csvAccount} disabled={parsingImport} onChange={(e) => { setCsvAccount(e.target.value as 'sim' | 'real'); setStagedTrades([]); }}>
                        <option value="" disabled>{t('请选择入账账户', 'Choose posting account')}</option>
                        <option value="real">{t('实盘', 'Real')}</option><option value="sim">{t('模拟盘', 'Sim')}</option>
                      </select>
                    </label>
              )}
              {modalMode === 'csv' && (
                <>
                  <div className="cockpit-grid-2">

                    <label>{t('券商账户别名（文件缺账户列时可填）', 'Broker Account Alias (optional)')}
                      <input className="input" value={csvBrokerAccount} disabled={parsingImport} onChange={(e) => { setCsvBrokerAccount(e.target.value); setStagedTrades([]); }} />
                    </label>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {t(
                      '粘贴含表头的券商交割单，同一账户请沿用相同别名。保留成交编号可识别同价同量的不同成交。',
                      'Paste broker CSV/TSV with headers. Reuse the same account alias; include fill IDs to disambiguate identical-price fills.'
                    )}
                  </div>
                  <textarea
                    className="textarea textarea-mono"
                    style={{ minHeight: 160 }}
                    placeholder={t(
                      '成交日期,证券代码,证券名称,买卖标志,成交均价,成交数量,手续费\n2026-11-18,300308,中际旭创,买入,135.20,500,16.90\n2026-11-24,300308,中际旭创,卖出,149.80,500,56.18',
                      'date,code,name,side,price,quantity,fee\n2026-11-18,300308,Innolight,BUY,135.20,500,16.90\n2026-11-24,300308,Innolight,SELL,149.80,500,56.18'
                    )}
                    value={csvText}
                    disabled={parsingImport}
                    onChange={(e) => { setCsvText(e.target.value); setStagedTrades([]); setCsvErrors([]); }}
                  />
                  <div>
                    <button type="button" className="btn btn-sm" disabled={parsingImport || !csvAccount || !csvText.trim()} onClick={handleParseCsv}>
                      {parsingImport ? <Loader2 size={13} className="spin" /> : <FileSpreadsheet size={13} />} {t('解析预检交割单', 'Parse & Preflight CSV')}
                    </button>
                  </div>
                  {csvErrors.length > 0 && (
                    <div role="status" style={{ color: 'var(--crimson)', maxHeight: 150, overflow: 'auto' }}>
                      {csvErrors.map((error, idx) => <div key={idx}>{error}</div>)}
                    </div>
                  )}
                </>
              )}

              {modalMode === 'ai' && (
                <>
                  <div
                    style={{
                      padding: '9px 12px',
                      borderRadius: 'var(--radius-xs)',
                      border: '1px solid color-mix(in srgb, var(--amber) 38%, var(--border))',
                      background: 'color-mix(in srgb, var(--amber) 8%, transparent)',
                      fontSize: 12,
                      lineHeight: 1.5,
                      color: 'var(--text-secondary)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <strong style={{ color: 'var(--amber)' }}>
                        {t('数据流向告知：', 'Outbound AI Data Notice: ')}
                      </strong>
                      {t(
                        `点击下方识别按钮后，本次上传的交割单截图或粘贴文本将直接发送至你所选的 AI 服务商（当前：${selectedProvider}）用于结构化提取，建议自行遮挡资金账号等敏感信息；若需 100% 离线零外发，请改用本地 CSV 解析。`,
                        `Clicking extract sends the uploaded image or pasted trade text directly to your selected AI provider (${selectedProvider}). Mask sensitive account IDs first, or switch to 100% offline local CSV parsing.`
                      )}
                    </div>
                    <button type="button" className="btn btn-sm" onClick={() => { setStagedTrades([]); setModalMode('csv'); }}>
                      <FileSpreadsheet size={12} /> {t('切至本地 CSV 零外发解析', 'Use Offline CSV Parser')}
                    </button>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {t(
                        '上传券商成交截图（支持 Codex CLI / Gemini / GPT 视觉）或直接粘贴成交短信文本：',
                        'Upload broker fill screenshot or paste execution SMS text:'
                      )}
                    </span>
                    <AiProviderPicker value={selectedProvider} config={aiConfig} onChange={setSelectedProvider} onOpenSettings={onOpenAiSettings} />
                  </div>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                    <input ref={imgInputRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => handlePickImage(e.target.files?.[0])} />
                    <button type="button" className="btn btn-sm" onClick={() => imgInputRef.current?.click()}>
                      <Camera size={13} /> {t('选择交割单 / 成交截图', 'Choose Fill Screenshot')}
                    </button>
                    {aiImageDataUrl && (
                      <span className="cockpit-status cockpit-status-emerald mono" style={{ fontSize: 11.5 }}>
                        <span className="cockpit-dot cockpit-dot-emerald" />
                        {t('已载入图片', 'Image Loaded')} ({Math.round(aiImageDataUrl.length / 1024)} KB)
                      </span>
                    )}
                  </div>
                  <textarea
                    className="textarea"
                    style={{ minHeight: 90 }}
                    placeholder={t(
                      '（可选）或直接粘贴券商成交提醒短信，例如：2026-11-24 10:15 买入 300308 中际旭创 500股 成交价 142.5元...',
                      '(Optional) Paste broker fill SMS, e.g. 2026-11-24 10:15 BUY 300308 500 shares @ 142.5...'
                    )}
                    value={aiRawText}
                    onChange={(e) => setAiRawText(e.target.value)}
                  />
                  <div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={parsingImport || !csvAccount || (!aiImageDataUrl && !aiRawText.trim())}
                      onClick={handleParseAi}
                    >
                      {parsingImport ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                      {parsingImport ? t('AI 正在识别成交明细...', 'AI parsing fills...') : t('AI 智能识别提取成交记录', 'Extract Fills with AI')}
                    </button>
                  </div>
                </>
              )}

              {stagedTrades.length > 0 && (modalMode === 'csv' || modalMode === 'ai') && (
                <div className="cockpit-sheet">
                  <div className="cockpit-sheet-head" style={{ padding: '8px 12px' }}>
                    <span style={{ fontWeight: 700, fontSize: 12 }}>
                      {t(
                        `已解析待入账记录（共 ${stagedTrades.length} 笔，核对无误后点击底部入账）`,
                        `Staged Fills (${stagedTrades.length} rows — verify then confirm import below)`
                      )}
                    </span>
                  </div>
                  <div style={{ maxHeight: 160, overflowY: 'auto', overflowX: 'auto' }}>
                    <table className="cockpit-table">
                      <thead>
                        <tr>
                          <th>{t('日期', 'Date')}</th>
                          <th>{t('方向', 'Side')}</th>
                          <th>{t('标的', 'Symbol')}</th>
                          <th className="num-col">{t('价格 × 数量', 'Price × Qty')}</th>
                          <th className="num-col">{t('费用', 'Fee')}</th>
                          {modalMode === 'csv' && <th>{t('预检结果', 'Preflight')}</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {stagedTrades.map((st, idx) => (
                          <tr key={idx}>
                            <td className="mono">{st.date} {st.csvImportKey && st.time}</td>
                            <td>{st.side === 'BUY' ? t('买入', 'BUY') : t('卖出', 'SELL')}</td>
                            <td>
                              {st.name} ({st.code})
                            </td>
                            <td className="num-col mono">
                              {st.price} × {st.quantity}
                            </td>
                            <td className="num-col mono">{st.fee}</td>
                            {modalMode === 'csv' && (
                              <td>
                                {st.importStatus === 'duplicate' ? (
                                  t('已重复，将跳过', 'Duplicate (skip)')
                                ) : st.importStatus === 'suspect' ? (
                                  <label>
                                    <input
                                      type="checkbox"
                                      checked={Boolean(st.confirmSeparateFill)}
                                      onChange={(e) => {
                                        const confirmed = e.target.checked;
                                        setStagedTrades((rows) => rows.map((r, i) => (i === idx ? { ...r, confirmSeparateFill: confirmed } : r)));
                                      }}
                                    />{' '}
                                    {t('疑似重复，确认为另一笔成交', 'Possible duplicate — confirm separate fill')}
                                  </label>
                                ) : (
                                  t('新增', 'New')
                                )}
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {modalMode === 'settings' && (
                <div className="cockpit-grid-2" style={{ gap: 10 }}>
                  <div>
                    <label className="field-label">{t('账户总资产基准（元）', 'Account Capital Base (CNY)')}</label>
                    <input type="number" className="input mono" value={settingsForm.accountCapital} onChange={(e) => setSettingsForm((p) => ({ ...p, accountCapital: e.target.value }))} />
                  </div>
                  <div>
                    <label className="field-label">{t('默认佣金费率（如 0.00025 = 万2.5）', 'Default Commission Rate (e.g. 0.00025)')}</label>
                    <input type="number" step="0.00005" className="input mono" value={settingsForm.commissionRate} onChange={(e) => setSettingsForm((p) => ({ ...p, commissionRate: e.target.value }))} />
                  </div>
                  <div>
                    <label className="field-label">{t('单只股票仓位红线上限 (%)', 'Max Single-Stock Weight (%)')}</label>
                    <input type="number" className="input mono" value={settingsForm.maxSinglePct} onChange={(e) => setSettingsForm((p) => ({ ...p, maxSinglePct: e.target.value }))} />
                  </div>
                  <div>
                    <label className="field-label">{t('同方向 / 同主题暴露红线上限 (%)', 'Max Theme / Factor Exposure (%)')}</label>
                    <input type="number" className="input mono" value={settingsForm.maxThemePct} onChange={(e) => setSettingsForm((p) => ({ ...p, maxThemePct: e.target.value }))} />
                  </div>
                </div>
              )}
            </div>

            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setModalMode('none')}>{t('取消', 'Cancel')}</button>
              {modalMode === 'manual' && (
                <button type="button" className="btn btn-primary" disabled={saving || !form.accountType} onClick={handleManualSubmit}>
                  {saving ? t('保存中...', 'Saving...') : t('确认入账并重算归因', 'Save & Recalculate')}
                </button>
              )}
              {(modalMode === 'csv' || modalMode === 'ai') && (
                <button type="button" className="btn btn-primary" disabled={saving || !csvAccount || stagedTrades.length === 0} onClick={handleCommitStaged}>
                  {saving ? t('入账中...', 'Importing...') : t('确认预检结果并入账', 'Confirm & Import')}
                </button>
              )}
              {modalMode === 'settings' && (
                <button type="button" className="btn btn-primary" disabled={saving} onClick={handleSaveSettings}>
                  {t('保存账户与红线设置', 'Save Risk Settings')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      <TradePlanCardModal
        open={showPlanCard && !isReplaying}
        seed={{
          accountCapital: Number(settingsForm.accountCapital) || 500000,
          maxSinglePct: Number(settingsForm.maxSinglePct) || 25,
          commissionRate: Number(settingsForm.commissionRate) || 0.00025,
        }}
        onClose={() => setShowPlanCard(false)}
        onApplyToManualTrade={(draft) => {
          if (blockIfReplaying()) return;
          setForm((prev) => ({
            ...prev,
            accountType: selectedPostingAccount,
            marketKind: 'CN',
            side: 'BUY',
            code: draft.code,
            name: draft.name,
            price: draft.price,
            quantity: draft.quantity,
            stopLossPrice: draft.stopLossPrice,
            targetPrice: draft.targetPrice,
            note: draft.note,
          }));
          setModalMode('manual');
        }}
        onToast={onToast}
      />

      <ExecutionSlotModal
        open={showExecSlot && !isReplaying}
        onClose={() => setShowExecSlot(false)}
        onUpdated={(st) => setExecSlotState(st)}
        onToast={onToast}
      />

      {pendingDeleteTradeId && !isReplaying && (
        <div className="modal-backdrop" onClick={() => setPendingDeleteTradeId(null)}>
          <div className="modal-box" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong style={{ fontSize: 14.5 }}>{t('确认删除交易记录', 'Confirm Delete Trade')}</strong>
            </div>
            <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
              {t(
                '确认删除该条成交记录吗？删除后将自动重新核算当前持仓成本、收益曲线与方法论归因统计。',
                'Delete this fill? Holdings cost basis, PnL curve, and attribution will be recalculated.'
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-sm" onClick={() => setPendingDeleteTradeId(null)}>
                {t('取消', 'Cancel')}
              </button>
              <button type="button" className="btn btn-danger btn-sm" onClick={executeDeleteTrade}>
                {t('确认删除', 'Delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
