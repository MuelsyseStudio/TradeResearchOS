import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRightCircle,
  Calculator,
  CheckCircle2,
  ClipboardCopy,
  Crosshair,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../api';
import { EXECUTION_BOUNDARY_NOTICE } from '../config/edition';
import type { TradeAnchorsResponse } from '../types';
import { ComplianceDisclaimerBanner } from './ComplianceDisclaimerBanner';

export type TradeExitMode = 'fixed_target' | 'trailing_trend';

export const DEFAULT_TRAILING_EXIT_RULE =
  '不设死上限，跌破 MA5 / 海龟 2N / 市场客观降温信号时分批或全仓离场';

export const DEFAULT_ABORT_RULE =
  '次日高开 > 3% 放弃追高；有效跌破防守位无条件离场';

const ABORT_RULE_PRESETS = [
  '次日高开 > 3% 放弃追高；有效跌破防守位无条件离场',
  '次日高开 > 4% 不追高，回踩分时均线企稳再观察；破防守位放弃',
  '竞价低开跌破关键防守位或板块前排核按钮扩散时无条件放弃',
];

const TRAILING_RULE_PRESETS = [
  '跌破 MA5 / 海龟 2N / 市场客观降温信号时分批或全仓离场',
  '沿 MA5 持股，有效收盘跌破 MA5 且反抽无力时离场',
  '按海龟 2N ATR 追踪止损上移防守，未破位不机械止盈',
  '跌破 MA10 或放量滞涨/情绪炸板扩散时兑现离场',
];

export interface TradePlanSeed {
  secid?: string;
  code?: string;
  name?: string;
  entryPrice?: number | string;
  stopLossPrice?: number | string;
  targetPrice?: number | string;
  exitMode?: TradeExitMode;
  trailingRule?: string;
  abortRule?: string;
  anchors?: TradeAnchorsResponse | null;
  accountCapital?: number;
  maxSinglePct?: number;
  commissionRate?: number;
  note?: string;
}

export interface ComputedTradePlan {
  valid: boolean;
  error?: string;
  boardLabel: string;
  exitMode: TradeExitMode;
  trailingRule: string;
  abortRule: string;
  riskBudget: number;
  riskPerShare: number;
  stopLossPct: number;
  sharesByRisk: number;
  sharesByPos: number;
  suggestedShares: number;
  suggestedLots: number;
  bindingConstraint: string;
  plannedAmount: number;
  positionPct: number;
  maxLossAmount: number;
  actualRiskPct: number;
  estCommission: number;
  rewardRiskRatio: number | null;
  targetGainPct: number | null;
  expectedProfit: number | null;
  copyText: string;
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

function round4(n: number) {
  return Math.round(n * 10000) / 10000;
}

export function inferAShareBoardLabel(code: string): string {
  const clean = String(code || '').replace(/[^\d]/g, '');
  if (clean.startsWith('688')) return '科创板 (±20%)';
  if (clean.startsWith('300') || clean.startsWith('301')) return '创业板 (±20%)';
  if (clean.startsWith('4') || clean.startsWith('8') || clean.startsWith('92')) return '北交所 (±30%)';
  return '沪深主板 (±10%)';
}

export function inferAShareMaxStopPct(code: string): number {
  const clean = String(code || '').replace(/[^\d]/g, '');
  if (clean.startsWith('688') || clean.startsWith('300') || clean.startsWith('301')) return 12;
  if (clean.startsWith('4') || clean.startsWith('8') || clean.startsWith('92')) return 12;
  return 8;
}

export function computeAShareTradePlan(params: {
  code: string;
  name: string;
  accountCapital: number;
  riskPct: number;
  maxSinglePct: number;
  entryPrice: number;
  stopLossPrice: number;
  targetPrice: number | null;
  exitMode?: TradeExitMode;
  trailingRule?: string;
  abortRule?: string;
  commissionRate: number;
  note: string;
}): ComputedTradePlan {
  const boardLabel = inferAShareBoardLabel(params.code);
  const exitMode: TradeExitMode = params.exitMode === 'trailing_trend' ? 'trailing_trend' : 'fixed_target';
  const trailingRule = (params.trailingRule || '').trim() || DEFAULT_TRAILING_EXIT_RULE;
  const abortRule = (params.abortRule || '').trim();
  const { accountCapital, riskPct, maxSinglePct, entryPrice, stopLossPrice, targetPrice, commissionRate } = params;
  const empty = (error: string): ComputedTradePlan => ({
    valid: false,
    error,
    boardLabel,
    exitMode,
    trailingRule,
    abortRule,
    riskBudget: 0,
    riskPerShare: 0,
    stopLossPct: 0,
    sharesByRisk: 0,
    sharesByPos: 0,
    suggestedShares: 0,
    suggestedLots: 0,
    bindingConstraint: '--',
    plannedAmount: 0,
    positionPct: 0,
    maxLossAmount: 0,
    actualRiskPct: 0,
    estCommission: 0,
    rewardRiskRatio: null,
    targetGainPct: null,
    expectedProfit: null,
    copyText: '',
  });

  if (!Number.isFinite(accountCapital) || accountCapital <= 0) return empty('请输入大于 0 的账户总资金');
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return empty('请输入大于 0 的计划买入价');
  if (!Number.isFinite(stopLossPrice) || stopLossPrice <= 0) return empty('请输入大于 0 的硬止损价');
  if (Math.abs(entryPrice * 10000 - Math.round(entryPrice * 10000)) > 1e-6 || Math.abs(stopLossPrice * 10000 - Math.round(stopLossPrice * 10000)) > 1e-6) {
    return empty('买入价与硬止损价最多支持 4 位小数精度');
  }
  if (stopLossPrice >= entryPrice) return empty('硬止损价必须严格低于计划买入价');
  const rawRiskPerShare = entryPrice - stopLossPrice;
  if (rawRiskPerShare < 0.0001) return empty('买入价与硬止损价价差过小（需 ≥ ¥0.0001）');
  if (!Number.isFinite(riskPct) || riskPct <= 0 || riskPct > 20) return empty('单笔最大风险比例需在 0% ~ 20% 之间');
  if (!Number.isFinite(maxSinglePct) || maxSinglePct <= 0 || maxSinglePct > 100) return empty('单票最大仓位上限需在 0% ~ 100% 之间');

  const rawRiskBudget = accountCapital * (riskPct / 100);
  if (!Number.isFinite(rawRiskBudget) || rawRiskBudget <= 0) return empty('单笔风险预算必须大于 0');
  const riskBudget = round2(rawRiskBudget);
  const riskPerShare = round4(rawRiskPerShare);
  const stopLossPct = round2((rawRiskPerShare / entryPrice) * 100);

  const sharesByRisk = Math.max(0, Math.floor(rawRiskBudget / rawRiskPerShare / 100) * 100);
  const maxCapitalByPos = round2(accountCapital * (maxSinglePct / 100));
  const sharesByPos = Math.max(0, Math.floor(maxCapitalByPos / entryPrice / 100) * 100);

  const suggestedShares = Math.min(sharesByRisk, sharesByPos);
  const suggestedLots = suggestedShares / 100;
  const bindingConstraint = sharesByRisk <= sharesByPos ? '单笔风险预算约束' : '单票仓位上限约束';

  const plannedAmount = round2(suggestedShares * entryPrice);
  const positionPct = round2((plannedAmount / accountCapital) * 100);
  const maxLossAmount = round2(suggestedShares * rawRiskPerShare);
  const actualRiskPct = round2((maxLossAmount / accountCapital) * 100);
  const estCommission = plannedAmount > 0 ? Math.max(5, round2(plannedAmount * Math.max(0, commissionRate))) : 0;

  let rewardRiskRatio: number | null = null;
  let targetGainPct: number | null = null;
  let expectedProfit: number | null = null;
  if (exitMode === 'fixed_target' && targetPrice != null && Number.isFinite(targetPrice) && targetPrice > entryPrice) {
    rewardRiskRatio = round2((targetPrice - entryPrice) / rawRiskPerShare);
    targetGainPct = round2(((targetPrice - entryPrice) / entryPrice) * 100);
    expectedProfit = round2(suggestedShares * (targetPrice - entryPrice));
  }

  const title = [params.code.trim().toUpperCase() || '待填代码', params.name.trim()].filter(Boolean).join(' ');
  const exitSummaryLines =
    exitMode === 'trailing_trend'
      ? [
          `出场/止盈模式：主升顺趋势移动止盈（不设死上限，让利润奔跑）`,
          `移动止盈纪律：${trailingRule}${
            targetPrice != null && Number.isFinite(targetPrice) && targetPrice > entryPrice
              ? ` | 阶段参考压力位：¥${targetPrice.toFixed(2)}（仅作观察，不机械清仓）`
              : ''
          }`,
        ]
      : [
          rewardRiskRatio != null && targetPrice != null
            ? `出场/止盈模式：固定目标价止盈 | 目标价 ¥${targetPrice.toFixed(2)}（+${targetGainPct?.toFixed(2)}% | 盈亏比 ${rewardRiskRatio.toFixed(2)} : 1 | 预期毛利 ¥${expectedProfit?.toLocaleString()}）`
            : '出场/止盈模式：固定目标价止盈 | 目标价未设（按趋势/分批止盈纪律跟踪）',
        ];
  const lines = [
    `【A股半自动交易计划卡】${title}（${boardLabel}）`,
    `方向：买入计划 | 计划买价：¥${entryPrice.toFixed(2)} | 硬止损价：¥${stopLossPrice.toFixed(2)}（止损幅度 -${stopLossPct.toFixed(2)}%）`,
    ...exitSummaryLines,
    `建议股数：${suggestedShares.toLocaleString()} 股（${suggestedLots} 手，100股整数倍） | 计划金额：¥${plannedAmount.toLocaleString()}（占总资金 ${positionPct.toFixed(2)}%）`,
    `最大止损亏损：¥${maxLossAmount.toLocaleString()}（占总资金 ${actualRiskPct.toFixed(2)}% / 预算 ${riskPct}%） | 主约束：${bindingConstraint} | 预估佣金：¥${estCommission.toFixed(2)}`,
    ...(abortRule ? [`盘口放弃红线：${abortRule}`] : []),
    ...(params.note.trim() ? [`执行逻辑与纪律：${params.note.trim()}`] : []),
    `边界说明：本计划卡仅作个人投研测算与人工核对复制，不构成投资建议；${EXECUTION_BOUNDARY_NOTICE}`,
  ];

  return {
    valid: true,
    boardLabel,
    exitMode,
    trailingRule,
    abortRule,
    riskBudget,
    riskPerShare,
    stopLossPct,
    sharesByRisk,
    sharesByPos,
    suggestedShares,
    suggestedLots,
    bindingConstraint,
    plannedAmount,
    positionPct,
    maxLossAmount,
    actualRiskPct,
    estCommission,
    rewardRiskRatio,
    targetGainPct,
    expectedProfit,
    copyText: lines.join('\n'),
  };
}

interface TradePlanCardModalProps {
  open: boolean;
  seed?: TradePlanSeed | null;
  onClose: () => void;
  onApplyToManualTrade?: (draft: {
    code: string;
    name: string;
    price: string;
    quantity: string;
    stopLossPrice: string;
    targetPrice: string;
    note: string;
  }) => void;
  onToast: (msg: string) => void;
}

export const TradePlanCardModal: React.FC<TradePlanCardModalProps> = ({
  open,
  seed,
  onClose,
  onApplyToManualTrade,
  onToast,
}) => {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [accountCapital, setAccountCapital] = useState('500000');
  const [riskPct, setRiskPct] = useState('1.5');
  const [maxSinglePct, setMaxSinglePct] = useState('25');
  const [entryPrice, setEntryPrice] = useState('');
  const [stopLossPrice, setStopLossPrice] = useState('');
  const [targetPrice, setTargetPrice] = useState('');
  const [exitMode, setExitMode] = useState<TradeExitMode>('fixed_target');
  const [trailingRule, setTrailingRule] = useState(DEFAULT_TRAILING_EXIT_RULE);
  const [abortRule, setAbortRule] = useState(DEFAULT_ABORT_RULE);
  const [commissionRate, setCommissionRate] = useState('0.00025');
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState(false);
  const [horizonDays, setHorizonDays] = useState(10);
  const [bootstrapLoading, setBootstrapLoading] = useState(false);
  const [bootstrapErr, setBootstrapErr] = useState('');
  const [bootstrapRes, setBootstrapRes] = useState<any>(null);

  // Direction 5: Structural anchors + ATR(14) dual guardrail state
  const [anchorsData, setAnchorsData] = useState<TradeAnchorsResponse | null>(null);
  const [anchorsLoading, setAnchorsLoading] = useState(false);
  const [anchorsErr, setAnchorsErr] = useState('');
  const [anchorClickTarget, setAnchorClickTarget] = useState<'stop' | 'entry' | 'target'>('stop');
  const anchorReqSeqRef = useRef(0);
  const bootstrapReqSeqRef = useRef(0);
  const userEditedAbortRef = useRef(false);

  const normalizeCodeKey = (raw?: string | null) => String(raw || '').replace(/[^\d]/g, '').slice(-6);

  const fetchAnchors = useCallback(async (queryStr: string) => {
    const q = String(queryStr || '').trim();
    if (!q) return;
    const seq = ++anchorReqSeqRef.current;
    setAnchorsLoading(true);
    setAnchorsErr('');
    try {
      const res = await api.getTradeAnchors(q);
      if (seq !== anchorReqSeqRef.current) return;
      if (res && res.ok === false) {
        setAnchorsData(null);
        setAnchorsErr(res.error || '结构关键位拉取失败');
      } else {
        setAnchorsData(res);
        if (res?.defaultAbortRule && !userEditedAbortRef.current) {
          setAbortRule(res.defaultAbortRule);
        }
      }
    } catch (err: any) {
      if (seq !== anchorReqSeqRef.current) return;
      setAnchorsData(null);
      setAnchorsErr(err?.message || '结构关键位拉取失败');
    } finally {
      if (seq === anchorReqSeqRef.current) {
        setAnchorsLoading(false);
      }
    }
  }, []);

  const initializedCode = useRef<string | null>(null);
  useEffect(() => {
    if (!open) { initializedCode.current = null; return; }
    const initialCode = seed?.code || '';
    if (initializedCode.current === initialCode) return;
    initializedCode.current = initialCode;
    anchorReqSeqRef.current += 1;
    bootstrapReqSeqRef.current += 1;
    setBootstrapLoading(false);
    setCopied(false);
    setBootstrapRes(null);
    setBootstrapErr('');
    setAnchorsErr('');
    setAnchorClickTarget('stop');
    setCode(seed?.code || '');
    setName(seed?.name || '');
    setAccountCapital(String(seed?.accountCapital || 500000));
    setMaxSinglePct(String(seed?.maxSinglePct || 25));
    setCommissionRate(String(seed?.commissionRate ?? 0.00025));
    setEntryPrice(seed?.entryPrice != null && seed.entryPrice !== '' ? String(seed.entryPrice) : '');
    setStopLossPrice(seed?.stopLossPrice != null && seed.stopLossPrice !== '' ? String(seed.stopLossPrice) : '');
    setTargetPrice(seed?.targetPrice != null && seed.targetPrice !== '' ? String(seed.targetPrice) : '');
    setExitMode(seed?.exitMode || 'fixed_target');
    setTrailingRule(seed?.trailingRule || DEFAULT_TRAILING_EXIT_RULE);
    const seedAbort = seed?.abortRule || seed?.anchors?.defaultAbortRule || DEFAULT_ABORT_RULE;
    setAbortRule(seedAbort);
    userEditedAbortRef.current = Boolean(seed?.abortRule);
    setNote(seed?.note || '');
    setAnchorsData(seed?.anchors || null);
  }, [open, seed]);

  // Invalidate stale Bootstrap simulation results whenever price/target/code inputs change
  useEffect(() => {
    bootstrapReqSeqRef.current += 1;
    setBootstrapLoading(false);
    setBootstrapRes(null);
    setBootstrapErr('');
  }, [code, entryPrice, stopLossPrice, targetPrice, exitMode, horizonDays]);

  // Close modal on Escape key
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  // Auto-fetch structural anchors when modal is open & code/secid is present without matching preloaded anchors
  useEffect(() => {
    if (!open) return;
    const rawQuery = (seed?.secid && normalizeCodeKey(seed.secid) === normalizeCodeKey(code) ? seed.secid : code).trim();
    const clean6 = normalizeCodeKey(rawQuery);
    if (clean6.length !== 6) {
      if (!rawQuery) {
        setAnchorsData(null);
        setAnchorsErr('');
      }
      return;
    }
    if (anchorsData && normalizeCodeKey(anchorsData.code || anchorsData.secid) === clean6) {
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchAnchors(rawQuery);
    }, 320);
    return () => window.clearTimeout(timer);
  }, [open, code, seed?.secid, anchorsData, fetchAnchors]);

  const plan = useMemo(
    () =>
      computeAShareTradePlan({
        code,
        name,
        accountCapital: Number(accountCapital),
        riskPct: Number(riskPct),
        maxSinglePct: Number(maxSinglePct),
        entryPrice: Number(entryPrice),
        stopLossPrice: Number(stopLossPrice),
        targetPrice: targetPrice.trim() ? Number(targetPrice) : null,
        exitMode,
        trailingRule,
        abortRule,
        commissionRate: Number(commissionRate),
        note,
      }),
    [code, name, accountCapital, riskPct, maxSinglePct, entryPrice, stopLossPrice, targetPrice, exitMode, trailingRule, abortRule, commissionRate, note]
  );

  // Real-time ATR(14) & board max-stop dual guardrail calculation
  const atrDualGuard = useMemo(() => {
    const ep = Number(entryPrice);
    const sp = Number(stopLossPrice);
    if (!Number.isFinite(ep) || !Number.isFinite(sp) || ep <= 0 || sp <= 0 || sp >= ep) {
      return null;
    }
    const stopDist = ep - sp;
    const stopPct = (stopDist / ep) * 100;
    const atr14 = anchorsData?.atr14 != null && Number.isFinite(Number(anchorsData.atr14)) ? Number(anchorsData.atr14) : null;
    const minAtrMultiple = anchorsData?.stopGuardrails?.minAtrMultiple ?? 0.8;
    const minNoiseDist =
      anchorsData?.stopGuardrails?.minNoiseDistance != null && Number.isFinite(Number(anchorsData.stopGuardrails.minNoiseDistance))
        ? Number(anchorsData.stopGuardrails.minNoiseDistance)
        : atr14 != null
        ? round4(atr14 * minAtrMultiple)
        : null;
    const maxStopPct =
      anchorsData?.stopGuardrails?.maxStopPct != null && Number.isFinite(Number(anchorsData.stopGuardrails.maxStopPct))
        ? Number(anchorsData.stopGuardrails.maxStopPct)
        : inferAShareMaxStopPct(code);
    const atrMultiple = atr14 != null && atr14 > 0 ? round2(stopDist / atr14) : null;
    const noiseTooTight = minNoiseDist != null && stopDist < minNoiseDist;
    const stopTooWide = stopPct > maxStopPct;
    return {
      stopDist: round2(stopDist),
      stopPct: round2(stopPct),
      atr14,
      atrMultiple,
      minAtrMultiple,
      minNoiseDist: minNoiseDist != null ? round2(minNoiseDist) : null,
      maxStopPct,
      noiseTooTight,
      stopTooWide,
      allPassed: !noiseTooTight && !stopTooWide,
    };
  }, [entryPrice, stopLossPrice, anchorsData, code]);

  const anchorChips = useMemo(() => {
    const a = anchorsData?.anchors;
    if (!a) return [];
    const refClose = anchorsData?.close ?? null;
    const mk = (key: string, label: string, price: number | null | undefined, hint?: string) => {
      const validPrice = price != null && Number.isFinite(Number(price)) && Number(price) > 0 ? Number(price) : null;
      const distPct =
        validPrice != null && refClose != null && refClose > 0
          ? round2(((validPrice - refClose) / refClose) * 100)
          : null;
      return { key, label, price: validPrice, distPct, hint };
    };
    return [
      mk('platformUpper', '平台上沿', a.platformUpper, '近15-40日密集成交箱体上沿'),
      mk('ma10', 'MA10', a.ma10, '10日均线短线防守'),
      mk('ma20', 'MA20', a.ma20, '20日生命线'),
      mk('ma60', 'MA60', a.ma60, '60日中期趋势线'),
      mk('surgeDayLow', '爆量低点', a.surgeDayLow, a.surgeDayDate ? `近20日爆量启动日(${a.surgeDayDate})最低价` : '近20日爆量启动阳线最低价'),
      mk('vwapCostEst', 'VWAP成本', a.vwapCostEst, '近20日成交额/量加权主力成本近似'),
      mk('high60', '60日前高', a.high60, '近60日前高（阶段参考压力位）'),
    ];
  }, [anchorsData]);

  const applyAnchorPrice = (price: number, key: string, label: string) => {
    const formatted = price.toFixed(2);
    if (anchorClickTarget === 'entry') {
      setEntryPrice(formatted);
      onToast(`已将「${label}」¥${formatted} 填入计划买入价`);
    } else if (anchorClickTarget === 'target' || (anchorClickTarget === 'stop' && key === 'high60' && Number(entryPrice) > 0 && price > Number(entryPrice))) {
      setTargetPrice(formatted);
      onToast(`已将「${label}」¥${formatted} 填入参考压力位/目标价`);
    } else {
      setStopLossPrice(formatted);
      onToast(`已将「${label}」¥${formatted} 填入硬止损价`);
    }
  };

  const applyRecommendedPullback = () => {
    if (!anchorsData) return;
    const recEntry = anchorsData.recommendedPullbackEntry ?? anchorsData.close;
    const recDefense = anchorsData.recommendedDefense;
    const high60 = anchorsData.anchors?.high60;
    if (recEntry != null && Number.isFinite(Number(recEntry)) && Number(recEntry) > 0) {
      setEntryPrice(Number(recEntry).toFixed(2));
    }
    if (recDefense != null && Number.isFinite(Number(recDefense)) && Number(recDefense) > 0) {
      setStopLossPrice(Number(recDefense).toFixed(2));
    }
    if (high60 != null && recEntry != null && Number(high60) > Number(recEntry)) {
      setTargetPrice(Number(high60).toFixed(2));
    }
    if (anchorsData.defaultAbortRule) {
      setAbortRule(anchorsData.defaultAbortRule);
    }
    onToast(
      `已套用推荐回踩低吸方案：买价 ¥${recEntry != null ? Number(recEntry).toFixed(2) : '--'} / 防守 ¥${
        recDefense != null ? Number(recDefense).toFixed(2) : '--'
      }`
    );
  };

  if (!open) return null;

  const handleCopy = async () => {
    if (!plan.valid || !plan.copyText) return;
    try {
      await navigator.clipboard.writeText(plan.copyText);
      setCopied(true);
      onToast('已复制 A 股半自动交易计划卡到剪贴板，可直接核对下单或贴入复盘台账');
      setTimeout(() => setCopied(false), 2500);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = plan.copyText;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setCopied(true);
        onToast('已复制 A 股半自动交易计划卡到剪贴板');
        setTimeout(() => setCopied(false), 2500);
      } catch {
        onToast('复制失败，请手动选中下方计划卡文本复制');
      }
    }
  };

  const applyStopPctShortcut = (pct: number) => {
    const ep = Number(entryPrice);
    if (!Number.isFinite(ep) || ep <= 0) return;
    setStopLossPrice(round2(ep * (1 - pct / 100)).toFixed(2));
  };

  const handleBootstrapCheck = async () => {
    if (!plan.valid) return;
    if (!code.trim()) {
      setBootstrapErr('请先填写 6 位 A 股代码（如 600519 或 000001.SZ）');
      return;
    }
    const seq = ++bootstrapReqSeqRef.current;
    setBootstrapLoading(true);
    setBootstrapErr('');
    try {
      const res = await api.bootstrapTradePlanCard({
        code: code.trim(),
        name: name.trim(),
        accountCapital: Number(accountCapital),
        riskPct: Number(riskPct),
        maxSinglePct: Number(maxSinglePct),
        entryPrice: Number(entryPrice),
        stopLossPrice: Number(stopLossPrice),
        targetPrice: exitMode === 'fixed_target' && targetPrice.trim() ? Number(targetPrice) : null,
        commissionRate: Number(commissionRate),
        horizonDays,
        paths: 3000,
      });
      if (seq !== bootstrapReqSeqRef.current) return;
      setBootstrapRes(res.bootstrap);
    } catch (e: any) {
      if (seq !== bootstrapReqSeqRef.current) return;
      setBootstrapErr(e?.message || 'Bootstrap 路径概率体检失败');
    } finally {
      if (seq === bootstrapReqSeqRef.current) {
        setBootstrapLoading(false);
      }
    }
  };

  return (
    <div className="modal-backdrop" style={{ zIndex: 1120 }} onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="trade-plan-card-modal-title"
        style={{ width: 'min(860px, 95vw)', maxHeight: '92vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: '13px 18px',
            borderBottom: '1px solid var(--border)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            background: 'linear-gradient(120deg, var(--bg-elev), var(--teal-soft))',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <Calculator size={18} color="var(--teal)" />
            <div>
              <div id="trade-plan-card-modal-title" style={{ fontSize: 15, fontWeight: 800 }}>
                A 股半自动交易计划卡（仓位 / 硬止损测算 &amp; 一键复制）
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                严格按 A 股 100 股/手整数倍 + 单笔风险预算与单票仓位双红线测算 · {plan.boardLabel}
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭交易计划卡">
            <X size={16} />
          </button>
        </div>

        <div style={{ padding: 16, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* 标的信息与资金风控参数 */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>A 股代码</span>
              <input
                className="input mono"
                placeholder="如 300308"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>标的简称</span>
              <input
                className="input"
                placeholder="如 中际旭创"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>账户总资金 (元)</span>
              <input
                type="number"
                className="input mono"
                value={accountCapital}
                onChange={(e) => setAccountCapital(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>单票仓位上限 (%)</span>
              <input
                type="number"
                step="1"
                className="input mono"
                value={maxSinglePct}
                onChange={(e) => setMaxSinglePct(e.target.value)}
              />
            </label>
          </div>

          {/* 出场 / 止盈模式切换 */}
          <div
            style={{
              padding: '9px 12px',
              borderRadius: 9,
              border: '1px solid var(--border)',
              background: exitMode === 'trailing_trend' ? 'color-mix(in srgb, var(--emerald-soft) 55%, var(--bg-soft))' : 'var(--bg-soft)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>出场 / 止盈模式</span>
              <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`btn btn-xs ${exitMode === 'fixed_target' ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setExitMode('fixed_target')}
                >
                  固定目标价止盈
                </button>
                <button
                  type="button"
                  className={`btn btn-xs ${exitMode === 'trailing_trend' ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setExitMode('trailing_trend')}
                >
                  主升顺趋势移动止盈（不设死上限）
                </button>
              </div>
            </div>
            {exitMode === 'trailing_trend' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                  主升段不设固定止盈死上限（可不填目标价），不因静态乖离/超买机械清仓；按趋势移动防守线持有，触发跌破 MA5 / 海龟 2N / 客观降温信号时离场。
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {TRAILING_RULE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`btn btn-xs ${trailingRule === preset ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ fontSize: 10.5, padding: '2px 7px' }}
                      onClick={() => setTrailingRule(preset)}
                    >
                      {preset.length > 22 ? `${preset.slice(0, 22)}…` : preset}
                    </button>
                  ))}
                </div>
                <input
                  className="input"
                  style={{ fontSize: 12 }}
                  placeholder="自定义移动止盈离场纪律（如：跌破 MA5 / 海龟 2N / 降温信号离场）"
                  value={trailingRule}
                  onChange={(e) => setTrailingRule(e.target.value)}
                />
              </div>
            )}
          </div>

          {/* Direction 5: 客观结构关键位一键芯片栏 + 推荐回踩低吸 */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 9,
              border: '1px solid var(--border)',
              background: 'color-mix(in srgb, var(--navy) 4%, var(--bg-soft))',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Crosshair size={13} color="var(--teal)" />
                  结构关键位锚点（7 项客观日K位）
                </span>
                {anchorsData?.close != null && (
                  <span className="mono badge badge-muted" style={{ fontSize: 10.5 }}>
                    收 ¥{Number(anchorsData.close).toFixed(2)}
                    {anchorsData.atr14 != null ? ` · ATR(14) ¥${Number(anchorsData.atr14).toFixed(2)}` : ''}
                    {anchorsData.atrPct != null ? ` (${Number(anchorsData.atrPct).toFixed(1)}%)` : ''}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11 }}>
                  <span style={{ color: 'var(--text-muted)' }}>点选填入:</span>
                  {(
                    [
                      { id: 'stop', label: '硬止损' },
                      { id: 'entry', label: '计划买价' },
                      { id: 'target', label: '参考压力位' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`btn btn-xs ${anchorClickTarget === m.id ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ fontSize: 10.5, padding: '1px 6px' }}
                      onClick={() => setAnchorClickTarget(m.id)}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                {anchorsData && (anchorsData.recommendedPullbackEntry != null || anchorsData.recommendedDefense != null) && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    style={{
                      background: 'var(--teal-soft)',
                      color: 'var(--teal)',
                      borderColor: 'color-mix(in srgb, var(--teal) 40%, var(--border))',
                      fontWeight: 700,
                    }}
                    onClick={applyRecommendedPullback}
                    title={anchorsData.recommendedPullbackReason || '按最近有效结构防守位 + 合理回踩区预填，绝不追高'}
                  >
                    <Sparkles size={11} /> 套用推荐回踩低吸
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={anchorsLoading || normalizeCodeKey(code).length !== 6}
                  onClick={() => void fetchAnchors(seed?.secid && normalizeCodeKey(seed.secid) === normalizeCodeKey(code) ? seed.secid : code)}
                  title="重新计算结构关键位与 ATR(14)"
                >
                  {anchorsLoading ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
                </button>
              </div>
            </div>

            {anchorsLoading && !anchorsData ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                <Loader2 size={12} className="spin" /> 正在基于 260 日前复权 K 线测算 7 个结构关键位与 ATR(14)...
              </div>
            ) : anchorsErr ? (
              <div style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                结构位暂不可用：{anchorsErr}（可继续手动填写价位）
              </div>
            ) : anchorChips.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {anchorChips.map((chip) => {
                  const isRecDef =
                    chip.price != null &&
                    anchorsData?.recommendedDefense != null &&
                    Math.abs(chip.price - Number(anchorsData.recommendedDefense)) < 0.015;
                  const matchesStop = chip.price != null && stopLossPrice && Math.abs(chip.price - Number(stopLossPrice)) < 0.015;
                  const matchesEntry = chip.price != null && entryPrice && Math.abs(chip.price - Number(entryPrice)) < 0.015;
                  const matchesTarget = chip.price != null && targetPrice && Math.abs(chip.price - Number(targetPrice)) < 0.015;
                  return (
                    <button
                      key={chip.key}
                      type="button"
                      disabled={chip.price == null}
                      onClick={() => chip.price != null && applyAnchorPrice(chip.price, chip.key, chip.label)}
                      title={`${chip.hint || chip.label}${isRecDef ? ' · 推荐有效防守位' : ''}${
                        chip.price != null ? `\n点击填入${anchorClickTarget === 'entry' ? '计划买价' : anchorClickTarget === 'target' ? '参考压力位' : '硬止损'}` : '（样本不足）'
                      }`}
                      style={{
                        cursor: chip.price != null ? 'pointer' : 'not-allowed',
                        opacity: chip.price != null ? 1 : 0.45,
                        padding: '4px 8px',
                        borderRadius: 6,
                        border: `1px solid ${
                          matchesStop
                            ? 'var(--crimson)'
                            : matchesEntry
                            ? 'var(--teal)'
                            : matchesTarget
                            ? 'var(--emerald)'
                            : isRecDef
                            ? 'color-mix(in srgb, var(--teal) 55%, var(--border))'
                            : 'var(--border)'
                        }`,
                        background: matchesStop
                          ? 'color-mix(in srgb, var(--crimson) 9%, var(--bg-elev))'
                          : matchesEntry
                          ? 'color-mix(in srgb, var(--teal) 10%, var(--bg-elev))'
                          : isRecDef
                          ? 'color-mix(in srgb, var(--teal) 6%, var(--bg-elev))'
                          : 'var(--bg-elev)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        fontSize: 11.5,
                        fontFamily: 'inherit',
                        color: 'var(--text)',
                      }}
                    >
                      <span style={{ fontWeight: 700 }}>{chip.label}</span>
                      <span className="mono" style={{ fontWeight: 700, color: 'var(--navy)' }}>
                        {chip.price != null ? `¥${chip.price.toFixed(2)}` : '--'}
                      </span>
                      {chip.distPct != null && (
                        <span
                          className="mono"
                          style={{
                            fontSize: 10,
                            color: chip.distPct > 0 ? 'var(--crimson)' : chip.distPct < 0 ? 'var(--teal)' : 'var(--text-muted)',
                          }}
                        >
                          {chip.distPct > 0 ? '+' : ''}
                          {chip.distPct.toFixed(1)}%
                        </span>
                      )}
                      {isRecDef && (
                        <span style={{ fontSize: 9.5, color: 'var(--teal)', fontWeight: 700 }}>荐防</span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                输入 6 位 A 股代码后将自动计算平台上沿 / MA10 / MA20 / MA60 / 爆量低点 / VWAP 成本 / 60 日前高与 ATR(14)。
              </div>
            )}
          </div>

          {/* 价格与风险预算 */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>计划买入价 (¥)</span>
              <input
                type="number"
                step="0.01"
                className="input mono"
                placeholder="如 142.50"
                value={entryPrice}
                onChange={(e) => setEntryPrice(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>硬止损价 (¥)</span>
                <span style={{ display: 'flex', gap: 4 }}>
                  {[3, 5, 8].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      className="btn btn-ghost btn-xs"
                      style={{ padding: '0 4px', fontSize: 10 }}
                      onClick={() => applyStopPctShortcut(pct)}
                    >
                      -{pct}%
                    </button>
                  ))}
                </span>
              </div>
              <input
                type="number"
                step="0.01"
                className="input mono"
                placeholder="必须低于买价"
                value={stopLossPrice}
                onChange={(e) => setStopLossPrice(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>
                {exitMode === 'trailing_trend' ? '参考压力位 (¥，可留空)' : '目标止盈价 (¥，可选)'}
              </span>
              <input
                type="number"
                step="0.01"
                className="input mono"
                placeholder={exitMode === 'trailing_trend' ? '移动止盈无需死目标价' : '测算盈亏比 R:R'}
                value={targetPrice}
                onChange={(e) => setTargetPrice(e.target.value)}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>单笔最大风险 (%)</span>
                <span style={{ display: 'flex', gap: 3 }}>
                  {['0.5', '1', '1.5', '2'].map((v) => (
                    <button
                      key={v}
                      type="button"
                      className={`btn btn-xs ${riskPct === v ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ padding: '0 4px', fontSize: 10 }}
                      onClick={() => setRiskPct(v)}
                    >
                      {v}%
                    </button>
                  ))}
                </span>
              </div>
              <input
                type="number"
                step="0.1"
                className="input mono"
                value={riskPct}
                onChange={(e) => setRiskPct(e.target.value)}
              />
            </label>
          </div>

          {/* 实时 ATR(14) 噪音防洗盘 + 板块止损上限双校验警示条 */}
          {atrDualGuard && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {atrDualGuard.noiseTooTight && (
                <div
                  role="alert"
                  style={{
                    padding: '8px 11px',
                    borderRadius: 8,
                    background: 'color-mix(in srgb, var(--crimson) 8%, var(--bg-soft))',
                    border: '1px solid color-mix(in srgb, var(--crimson) 42%, var(--border))',
                    color: 'var(--crimson)',
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                  }}
                >
                  <ShieldAlert size={15} style={{ flexShrink: 0 }} />
                  <span>
                    <strong>止损过紧风险（防洗盘校验）：</strong>
                    当前止损空间 ¥{atrDualGuard.stopDist.toFixed(2)}（{atrDualGuard.atrMultiple ?? '--'}×ATR）小于{' '}
                    {atrDualGuard.minAtrMultiple}×ATR(14)（¥{atrDualGuard.minNoiseDist?.toFixed(2)}），在当前波动率下极易被正常洗盘扫损。
                  </span>
                </div>
              )}
              {atrDualGuard.stopTooWide && (
                <div
                  role="alert"
                  style={{
                    padding: '8px 11px',
                    borderRadius: 8,
                    background: 'var(--amber-soft)',
                    border: '1px solid color-mix(in srgb, var(--amber) 45%, var(--border))',
                    color: 'var(--amber)',
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                  }}
                >
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>
                    <strong>止损空间偏宽（板块上限校验）：</strong>
                    当前止损幅度 -{atrDualGuard.stopPct.toFixed(2)}% 超出{plan.boardLabel}建议上限（-{atrDualGuard.maxStopPct}%），建议改等更近回踩位或进一步下调仓位。
                  </span>
                </div>
              )}
              {atrDualGuard.allPassed && atrDualGuard.atr14 != null && (
                <div
                  style={{
                    padding: '6px 11px',
                    borderRadius: 8,
                    background: 'var(--emerald-soft)',
                    border: '1px solid color-mix(in srgb, var(--emerald) 35%, var(--border))',
                    color: 'var(--emerald)',
                    fontSize: 11.5,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                  <span>
                    ATR(14) 防洗盘 &amp; 板块风控双校验通过：止损空间 ¥{atrDualGuard.stopDist.toFixed(2)}（{atrDualGuard.atrMultiple}×ATR ≥ {atrDualGuard.minAtrMultiple}×），止损幅度 -{atrDualGuard.stopPct.toFixed(2)}%（≤ -{atrDualGuard.maxStopPct}%）。
                  </span>
                </div>
              )}
            </div>
          )}

          {/* 盘口放弃红线（可编辑，自动写入计划卡与交易草稿） */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--crimson)', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <ShieldAlert size={12} /> 盘口放弃红线（次日高开/破位无条件放弃纪律）
              </span>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {ABORT_RULE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`btn btn-xs ${abortRule === preset ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ fontSize: 10, padding: '1px 6px' }}
                    onClick={() => {
                      userEditedAbortRef.current = true;
                      setAbortRule(preset);
                    }}
                  >
                    {preset.slice(0, 14)}…
                  </button>
                ))}
              </div>
            </div>
            <input
              className="input"
              style={{ fontSize: 12 }}
              placeholder={DEFAULT_ABORT_RULE}
              value={abortRule}
              onChange={(e) => {
                userEditedAbortRef.current = true;
                setAbortRule(e.target.value);
              }}
            />
          </div>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
            <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>执行逻辑 / 触发条件备注（可选）</span>
            <input
              className="input"
              placeholder="如：回踩 MA5 且板块前排未核按钮时分两笔低吸，有效跌破硬止损价无条件离场"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>

          {/* 实时测算卡片 */}
          {plan.valid ? (
            <>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                  gap: 10,
                  padding: 12,
                  borderRadius: 10,
                  background: 'var(--bg-soft)',
                  border: '1px solid var(--border)',
                }}
              >
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>建议买入股数（100股/手）</div>
                  <div className="mono" style={{ fontSize: 18, fontWeight: 800, color: 'var(--teal)' }}>
                    {plan.suggestedShares.toLocaleString()} 股
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {plan.suggestedLots} 手 · {plan.bindingConstraint}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>计划买入金额 / 仓位</div>
                  <div className="mono" style={{ fontSize: 18, fontWeight: 800 }}>
                    ¥{plan.plannedAmount.toLocaleString()}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    占总资金 {plan.positionPct.toFixed(2)}%（上限 {maxSinglePct}%）
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>触及硬止损最大亏损</div>
                  <div className="mono" style={{ fontSize: 18, fontWeight: 800, color: 'var(--crimson)' }}>
                    -¥{plan.maxLossAmount.toLocaleString()}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    止损幅度 -{plan.stopLossPct.toFixed(2)}% · 占资金 {plan.actualRiskPct.toFixed(2)}%
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {plan.exitMode === 'trailing_trend' ? '出场模式 / 预估佣金' : '风险收益比 / 预估佣金'}
                  </div>
                  <div className="mono" style={{ fontSize: 18, fontWeight: 800, color: 'var(--emerald)' }}>
                    {plan.exitMode === 'trailing_trend'
                      ? '顺势移动止盈'
                      : plan.rewardRiskRatio != null
                      ? `${plan.rewardRiskRatio.toFixed(2)} : 1`
                      : '未设目标价'}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {plan.exitMode === 'trailing_trend' ? '不设死上限 · ' : ''}
                    佣金约 ¥{plan.estCommission.toFixed(2)}
                    {plan.expectedProfit != null ? ` · 预期毛利 +¥${plan.expectedProfit.toLocaleString()}` : ''}
                  </div>
                </div>
              </div>

              {/* 开仓前路径概率体检（Bootstrap 3,000 条路径 · A股 T+1 + 跳空穿损 + 实盘费率） */}
              <div style={{ padding: 11, borderRadius: 9, border: '1px solid var(--border)', background: 'var(--bg-subtle)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700 }}>
                    <Activity size={14} color="var(--teal)" />
                    开仓前路径概率体检（Bootstrap 重采样）
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--text-muted)' }}>
                      持有观察
                      <select
                        className="input mono"
                        style={{ height: 24, padding: '0 6px', fontSize: 11.5 }}
                        value={horizonDays}
                        onChange={(e) => setHorizonDays(Number(e.target.value) || 10)}
                      >
                        <option value={5}>5 日</option>
                        <option value={10}>10 日</option>
                        <option value={20}>20 日</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={bootstrapLoading || !code.trim()}
                      onClick={handleBootstrapCheck}
                      title="基于该标的近90个交易日历史波动分布重采样3000条路径，估算先触止盈/止损概率与跳空穿损率"
                    >
                      {bootstrapLoading ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                      {bootstrapLoading ? '模拟中...' : '运行 3,000 路径体检'}
                    </button>
                  </div>
                </div>
                {bootstrapErr && <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--crimson)' }}>{bootstrapErr}</div>}
                {bootstrapRes && (
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                      <span
                        className={`badge ${
                          bootstrapRes.verdict === 'favorable'
                            ? 'badge-emerald'
                            : bootstrapRes.verdict === 'unfavorable'
                            ? 'badge-rose'
                            : 'badge-amber'
                        }`}
                      >
                        {bootstrapRes.verdictLabel}
                      </span>
                      <span className="mono" style={{ fontWeight: 700 }}>
                        净期望 {bootstrapRes.expectedR >= 0 ? '+' : ''}{bootstrapRes.expectedR}R
                      </span>
                      <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        先触止盈 {bootstrapRes.pTargetPct}% · 先触止损 {bootstrapRes.pStopPct}%（跳空穿损 {bootstrapRes.gapThroughStopRatePct}%）· 未触发 {bootstrapRes.pNeitherPct}%
                      </span>
                    </div>
                    <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: 'var(--border)' }}>
                      <div style={{ width: `${bootstrapRes.pTargetPct}%`, background: 'var(--emerald)' }} title={`先触止盈 ${bootstrapRes.pTargetPct}%`} />
                      <div style={{ width: `${bootstrapRes.pNeitherPct}%`, background: 'var(--amber)' }} title={`到期未触发 ${bootstrapRes.pNeitherPct}%`} />
                      <div style={{ width: `${bootstrapRes.pStopPct}%`, background: 'var(--crimson)' }} title={`先触止损 ${bootstrapRes.pStopPct}%`} />
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      样本 {bootstrapRes.sampleBarsCount} 根日K（{bootstrapRes.sampleDateRange?.[0]}~{bootstrapRes.sampleDateRange?.[1]}）· 期末价格 5%/中位/95%：¥{bootstrapRes.p05EndPrice} / ¥{bootstrapRes.medianEndPrice} / ¥{bootstrapRes.p95EndPrice}
                      {bootstrapRes.breakevenWinRatePct != null && bootstrapRes.conditionalWinRatePct != null
                        ? ` · 条件胜率 ${bootstrapRes.conditionalWinRatePct}%（盈亏平衡 ${bootstrapRes.breakevenWinRatePct}%）`
                        : ''}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{bootstrapRes.verdictDetail}</div>
                  </div>
                )}
              </div>

              {/* 标准化文本预览 */}
              <div style={{ border: '1px solid var(--border)', borderRadius: 9, overflow: 'hidden' }}>
                <div
                  style={{
                    padding: '7px 12px',
                    background: 'var(--bg-subtle)',
                    borderBottom: '1px solid var(--border)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    fontSize: 12,
                    fontWeight: 700,
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <ShieldCheck size={14} color="var(--teal)" /> 标准化交易计划卡（可直接一键复制）
                  </span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {onApplyToManualTrade && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          onApplyToManualTrade({
                            code: code.trim().toUpperCase(),
                            name: name.trim(),
                            price: entryPrice,
                            quantity: String(plan.suggestedShares),
                            stopLossPrice,
                            targetPrice: exitMode === 'trailing_trend' ? '' : targetPrice,
                            note: [
                              note.trim() || `按交易计划卡测算（仓位 ${plan.positionPct}% / 止损 -${plan.stopLossPct}%）`,
                              plan.abortRule ? `放弃红线：${plan.abortRule}` : '',
                              exitMode === 'trailing_trend' ? `移动止盈：${plan.trailingRule}` : '',
                            ]
                              .filter(Boolean)
                              .join(' | '),
                          });
                          onClose();
                        }}
                      >
                        <ArrowRightCircle size={13} /> 一键带入手动记一笔
                      </button>
                    )}
                    <button type="button" className="btn btn-primary btn-sm" onClick={handleCopy}>
                      {copied ? <CheckCircle2 size={13} /> : <ClipboardCopy size={13} />}
                      {copied ? '已复制计划卡' : '一键复制计划卡'}
                    </button>
                  </div>
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 12,
                    fontSize: 11.5,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    background: 'var(--bg-elev)',
                    color: 'var(--text)',
                  }}
                >
                  {plan.copyText}
                </pre>
              </div>
            </>
          ) : (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 9,
                background: 'var(--amber-soft)',
                border: '1px solid color-mix(in srgb, var(--amber) 35%, transparent)',
                fontSize: 12.5,
                color: 'var(--text)',
              }}
            >
              请完善测算参数：{plan.error}
            </div>
          )}

          <ComplianceDisclaimerBanner variant="footer" showExecutionBoundary />
        </div>
      </div>
    </div>
  );
};
