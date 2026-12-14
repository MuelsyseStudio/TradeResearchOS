import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  BarChart3,
  Flame,
  Info,
  Layers,
  Maximize2,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useReplay, ReplayMuteNotice } from '../contexts/ReplayContext';
import { ModuleHelp } from '../components/ModuleHelp';
import { useI18n } from '../i18n';

interface EtfFlowPageProps {
  isActive?: boolean;
  onOpenFullscreenStock: (secidOrQuery: string) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

type SubView = 'intraday' | 'all_etfs' | 'themes';
type CategoryFilter = 'all' | 'broad' | 'sector' | 'cross_border' | 'commodity' | 'bond';
type SortKey = 'amountYi' | 'mainNetYi' | 'iopvPremiumBp' | 'officialNetFlowYi' | 'flow5dYi' | 'volRatio' | 'pct';

function useContainerWidth(ref: React.RefObject<HTMLDivElement | null>, fallback = 640): number {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth <= 0) return;
      const next = Math.max(260, Math.round(el.clientWidth) - 32);
      setWidth(Math.min(1800, next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

const InlineSparkBars: React.FC<{ bars?: number[]; color?: string }> = ({ bars = [], color = 'var(--navy)' }) => {
  if (!bars || bars.length === 0) {
    return <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>—</span>;
  }
  const maxV = Math.max(0.001, ...bars);
  const w = 88;
  const h = 20;
  const bw = Math.max(1.5, w / bars.length - 0.8);
  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={{ width: w, height: h, display: 'block' }}>
      {bars.map((v, i) => {
        const bh = Math.max(1, (v / maxV) * (h - 2));
        return (
          <rect
            key={i}
            x={i * (w / bars.length)}
            y={h - bh}
            width={bw}
            height={bh}
            fill={color}
            opacity={0.78}
            rx={0.5}
          />
        );
      })}
    </svg>
  );
};

const MinuteDualChart: React.FC<{
  title: string;
  subtitle?: string;
  points: { time: string; minuteAmtYi: number; shPrice?: number | null; synthIndex?: number | null }[];
  lineKey: 'shPrice' | 'synthIndex';
  lineLabel: string;
  refLine?: number | null;
}> = ({ title, subtitle, points, lineKey, lineLabel, refLine }) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 680);
  const h = 205;
  const padL = 44;
  const padR = 52;
  const padT = 16;
  const padB = 22;
  const plotW = Math.max(200, w - padL - padR);
  const plotH = h - padT - padB;

  if (!points || points.length < 2) {
    return (
      <div className="cockpit-pane" ref={wrapRef}>
        <div className="cockpit-sheet-head">
          <h3 className="cockpit-sheet-title">{title}</h3>
        </div>
        <div className="cockpit-pane-body" style={{ height: 175, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
          暂无分钟分时数据（非交易时段或上游分时接口暂不可用）
        </div>
      </div>
    );
  }

  const maxBar = Math.max(0.1, ...points.map((p) => p.minuteAmtYi || 0));
  const lineVals = points.map((p) => (p as any)[lineKey]).filter((v): v is number => v != null && Number.isFinite(v));
  const minLine = lineVals.length ? Math.min(...lineVals, ...(refLine ? [refLine] : [])) : 0;
  const maxLine = lineVals.length ? Math.max(...lineVals, ...(refLine ? [refLine] : [])) : 1;
  const lineSpan = Math.max(0.001, maxLine - minLine);

  // 遇到 null 断点时分段断开 SVG 折线（绝不跨缺口连线制造平滑假象）
  const dSegments: string[] = [];
  let curSeg: string[] = [];
  points.forEach((p, idx) => {
    const val = (p as any)[lineKey];
    if (val == null || !Number.isFinite(val)) {
      if (curSeg.length >= 2) dSegments.push(curSeg.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt}`).join(' '));
      curSeg = [];
      return;
    }
    const x = padL + (idx / Math.max(1, points.length - 1)) * plotW;
    const y = padT + (1 - (val - minLine) / lineSpan) * plotH;
    curSeg.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (curSeg.length >= 2) dSegments.push(curSeg.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt}`).join(' '));
  const dStr = dSegments.join(' ');
  const refY = refLine != null && Number.isFinite(refLine) ? padT + (1 - (refLine - minLine) / lineSpan) * plotH : null;
  const barW = Math.max(1.2, plotW / points.length - 0.6);

  return (
    <div className="cockpit-pane" ref={wrapRef}>
      <div className="cockpit-sheet-head">
        <div style={{ minWidth: 0 }}>
          <h3 className="cockpit-sheet-title">{title}</h3>
          {subtitle && (
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
              {subtitle}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 10, fontSize: 11, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
          <span style={{ color: 'var(--navy)', fontWeight: 700 }}>■ 分钟成交额(亿)</span>
          <span style={{ color: 'var(--amber)', fontWeight: 700 }}>● {lineLabel}</span>
        </div>
      </div>
      <div className="cockpit-pane-body" style={{ width: '100%' }}>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block' }}>
          {[0.25, 0.5, 0.75].map((r) => (
            <line key={r} x1={padL} y1={padT + plotH * r} x2={w - padR} y2={padT + plotH * r} stroke="var(--border)" strokeDasharray="3 3" strokeWidth={0.7} />
          ))}
          {points.map((p, idx) => {
            const x = padL + (idx / Math.max(1, points.length - 1)) * plotW;
            const bh = ((p.minuteAmtYi || 0) / maxBar) * plotH;
            return <rect key={idx} x={x} y={padT + plotH - bh} width={barW} height={Math.max(0.8, bh)} fill="var(--navy)" opacity={0.45} />;
          })}
          {refY != null && (
            <line x1={padL} y1={refY} x2={w - padR} y2={refY} stroke="var(--text-muted)" strokeDasharray="4 3" strokeWidth={1} opacity={0.75} />
          )}
          {dStr && <path d={dStr} fill="none" stroke="var(--amber)" strokeWidth={1.8} />}
          <text x={2} y={padT + 8} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{maxBar.toFixed(1)}亿</text>
          <text x={2} y={padT + plotH} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">0</text>
          <text x={w - padR + 5} y={padT + 8} fontSize={10} fontFamily="var(--font-mono)" fill="var(--amber)">{maxLine.toFixed(1)}</text>
          <text x={w - padR + 5} y={padT + plotH} fontSize={10} fontFamily="var(--font-mono)" fill="var(--amber)">{minLine.toFixed(1)}</text>
          <text x={padL} y={h - 4} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{points[0]?.time}</text>
          <text x={padL + plotW / 2 - 14} y={h - 4} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{points[Math.floor(points.length / 2)]?.time}</text>
          <text x={w - padR - 30} y={h - 4} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{points[points.length - 1]?.time}</text>
        </svg>
      </div>
    </div>
  );
};

const PacingCompareChart: React.FC<{
  title: string;
  points: { time: string; cumAmtYi: number | null; pacingCumAmtYi?: number | null; normalAvgCumYi?: number | null; surgeAvgCumYi?: number | null }[];
  pacingRatio?: number | null;
  benchmarkDays?: number | null;
  benchmarkMatchedCount?: number | null;
}> = ({ title, points, pacingRatio, benchmarkDays, benchmarkMatchedCount }) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 680);
  const h = 205;
  const padL = 46;
  const padR = 18;
  const padT = 16;
  const padB = 22;
  const plotW = Math.max(200, w - padL - padR);
  const plotH = h - padT - padB;

  if (!points || points.length < 2) {
    return (
      <div className="cockpit-pane" ref={wrapRef}>
        <div className="cockpit-sheet-head">
          <h3 className="cockpit-sheet-title">{title}</h3>
        </div>
        <div className="cockpit-pane-body" style={{ height: 175, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
          暂无累计节奏数据
        </div>
      </div>
    );
  }

  // 与同刻量比严格采用同一交集成员的累计成交额曲线（pacingCumAmtYi），确保图线与量比口径 100% 同构
  const getTodayCum = (p: any) => (p.pacingCumAmtYi != null ? p.pacingCumAmtYi : p.cumAmtYi);
  const allVals = points.flatMap((p) => [getTodayCum(p), p.normalAvgCumYi, p.surgeAvgCumYi]).filter((v): v is number => v != null && Number.isFinite(v));
  const maxV = Math.max(1, ...allVals);

  const buildPath = (getter: (p: any) => number | null | undefined) => {
    const pts = points
      .map((p, idx) => {
        const v = getter(p);
        if (v == null || !Number.isFinite(v)) return null;
        const x = padL + (idx / Math.max(1, points.length - 1)) * plotW;
        const y = padT + (1 - v / maxV) * plotH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .filter(Boolean);
    return pts.length >= 2 ? pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt}`).join(' ') : '';
  };

  const todayD = buildPath(getTodayCum);
  const normalD = buildPath((p) => p.normalAvgCumYi);
  const surgeD = buildPath((p) => p.surgeAvgCumYi);
  const last = points[points.length - 1];
  const lastTodayCum = last ? getTodayCum(last) : null;
  const hasPacingIntersect = points.some((p) => p.pacingCumAmtYi != null);

  return (
    <div className="cockpit-pane" ref={wrapRef}>
      <div className="cockpit-sheet-head">
        <div className="cockpit-sheet-title-group">
          <h3 className="cockpit-sheet-title">{title}</h3>
          {pacingRatio != null ? (
            <span
              className={`cockpit-status mono ${
                pacingRatio >= 1.35 ? 'cockpit-status-crimson' : pacingRatio >= 1.05 ? 'cockpit-status-amber' : 'cockpit-status-muted'
              }`}
              style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums' }}
            >
              <span
                className={`cockpit-dot ${
                  pacingRatio >= 1.35 ? 'cockpit-dot-crimson' : pacingRatio >= 1.05 ? 'cockpit-dot-amber' : 'cockpit-dot-muted'
                }`}
              />
              同刻量比 {pacingRatio}x{benchmarkDays ? ` (${benchmarkDays}日模型基准)` : ''}
            </span>
          ) : (
            <span className="cockpit-status cockpit-status-muted" style={{ fontSize: 11 }}>
              <span className="cockpit-dot cockpit-dot-muted" />
              基准覆盖不足·暂停量比
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 10, fontSize: 11, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' }}>
          <span style={{ color: 'var(--navy)', fontWeight: 700 }}>
            ━ {hasPacingIntersect ? '今日交集累计' : '今日全篮子累计(基准不足)'} ({lastTodayCum ?? '-'}亿)
          </span>
          {normalD && (
            <span style={{ color: 'var(--text-muted)' }}>
              ┄ 常态{benchmarkDays ?? 20}日均量·模型曲线{benchmarkMatchedCount ? `(${benchmarkMatchedCount}只)` : ''}
            </span>
          )}
          {surgeD && <span style={{ color: 'var(--crimson)' }}>┄ 放量日基准(1.5x)</span>}
        </div>
      </div>
      <div className="cockpit-pane-body" style={{ width: '100%' }}>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block' }}>
          {[0.25, 0.5, 0.75].map((r) => (
            <line key={r} x1={padL} y1={padT + plotH * r} x2={w - padR} y2={padT + plotH * r} stroke="var(--border)" strokeDasharray="3 3" strokeWidth={0.7} />
          ))}
          {surgeD && <path d={surgeD} fill="none" stroke="var(--crimson)" strokeWidth={1.3} strokeDasharray="5 3" opacity={0.8} />}
          {normalD && <path d={normalD} fill="none" stroke="var(--text-muted)" strokeWidth={1.3} strokeDasharray="4 3" opacity={0.85} />}
          {todayD && <path d={todayD} fill="none" stroke="var(--navy)" strokeWidth={2.2} />}
          <text x={2} y={padT + 8} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{maxV.toFixed(0)}亿</text>
          <text x={2} y={padT + plotH / 2} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{(maxV / 2).toFixed(0)}亿</text>
          <text x={2} y={padT + plotH} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">0</text>
          <text x={padL} y={h - 4} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{points[0]?.time}</text>
          <text x={w - padR - 30} y={h - 4} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">{points[points.length - 1]?.time}</text>
        </svg>
      </div>
    </div>
  );
};

export const EtfFlowPage: React.FC<EtfFlowPageProps> = ({ isActive = true, onOpenFullscreenStock, onToast }) => {
  const { t, pctColor, formatPct, formatYi, upColor, downColor } = useI18n();
  const { isReplaying } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const [subView, setSubView] = useState<SubView>('intraday');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [searchQ, setSearchQ] = useState('');
  const [onlyArbSignal, setOnlyArbSignal] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('amountYi');
  const [sortAsc, setSortAsc] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(false);

  const [data, setData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedThemeId, setSelectedThemeId] = useState('chip');
  const [themeData, setThemeData] = useState<any | null>(null);
  const [themeLoading, setThemeLoading] = useState(false);

  const [detailCode, setDetailCode] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<any | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // 宽屏右侧常驻焦点 ETF 剖析状态（点击主榜任意行实时联动，默认追踪成交额第 1 名）
  const [inspectorCode, setInspectorCode] = useState<string | null>(null);
  const [inspectorDetail, setInspectorDetail] = useState<any | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const inspectorCacheRef = useRef<Record<string, any>>({});

  const [showImportModal, setShowImportModal] = useState(false);
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);

  const prevActiveRef = useRef(isActive);
  const dashSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  const loadDashboard = useCallback(
    async (refresh = false) => {
      if (isReplayingRef.current) {
        dashSeqRef.current += 1;
        setData(null);
        setLoading(false);
        return;
      }
      const seq = ++dashSeqRef.current;
      setLoading(true);
      try {
        const res = await api.getEtfFlowDashboard('all', refresh);
        if (seq !== dashSeqRef.current || isReplayingRef.current) return;
        setData(res);
      } catch (err: any) {
        if (seq !== dashSeqRef.current || isReplayingRef.current) return;
        onToast(err?.message || t('加载 ETF 资金看板失败', 'Failed to load ETF flow dashboard'), 'error');
      } finally {
        if (seq === dashSeqRef.current) setLoading(false);
      }
    },
    [onToast, t]
  );

  useEffect(() => {
    if (isReplaying) {
      dashSeqRef.current += 1;
      detailSeqRef.current += 1;
      setData(null);
      setThemeData(null);
      setDetailCode(null);
      setDetailData(null);
      setInspectorDetail(null);
      setLoading(false);
      setThemeLoading(false);
      setDetailLoading(false);
      setInspectorLoading(false);
      return;
    }
    loadDashboard(false);
  }, [isReplaying, loadDashboard]);

  useEffect(() => {
    if (isActive && !prevActiveRef.current && !isReplaying) {
      loadDashboard(false);
    }
    prevActiveRef.current = isActive;
  }, [isActive, isReplaying, loadDashboard]);

  useEffect(() => {
    if (!isActive || !autoRefresh || isReplaying) return;
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      loadDashboard(true);
    }, 30000);
    return () => window.clearInterval(id);
  }, [isActive, autoRefresh, isReplaying, loadDashboard]);

  useEffect(() => {
    if (isReplaying || subView !== 'themes') {
      if (isReplaying) {
        setThemeData(null);
        setThemeLoading(false);
      }
      return;
    }
    let alive = true;
    setThemeLoading(true);
    api
      .getEtfThemeIntraday(selectedThemeId)
      .then((r) => {
        if (alive && !isReplayingRef.current) setThemeData(r);
      })
      .catch(() => {
        if (alive) setThemeData(null);
      })
      .finally(() => {
        if (alive) setThemeLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [isReplaying, subView, selectedThemeId]);

  const openDetail = useCallback(
    async (code: string) => {
      if (isReplayingRef.current) return;
      const seq = ++detailSeqRef.current;
      setDetailCode(code);
      setDetailLoading(true);
      setDetailData(null);
      try {
        const res = await api.getEtfDetail(code);
        if (seq !== detailSeqRef.current || isReplayingRef.current) return;
        setDetailData(res);
      } catch (err: any) {
        if (seq !== detailSeqRef.current || isReplayingRef.current) return;
        onToast(err?.message || '读取 ETF 历史份额失败', 'error');
      } finally {
        if (seq === detailSeqRef.current) setDetailLoading(false);
      }
    },
    [onToast]
  );

  const handleAddWatch = async (item: any) => {
    try {
      await api.addWatchlistItem({
        secid: item.secid,
        code: item.code,
        secuCode: item.code,
        name: item.name,
        marketKind: 'CN',
        group: 'ETF资金跟踪',
      });
      window.dispatchEvent(new CustomEvent('srw-watchlist-changed'));
      onToast(t(`已将 ${item.name} 加入自选`, `Added ${item.name} to watchlist`), 'success');
    } catch (err: any) {
      onToast(err?.message || '加入自选失败', 'error');
    }
  };

  const handleImportOfficialShares = async () => {
    const raw = importText.trim();
    if (!raw) return;
    setImporting(true);
    try {
      let records: any[] = [];
      if (raw.startsWith('[') || raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        records = Array.isArray(parsed) ? parsed : parsed.records || [];
      } else {
        // 支持标准 CSV/TSV（保留空列不移位）：code,date,totalSharesWan,nav,name
        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (const line of lines) {
          if (/^code|代码/i.test(line)) continue;
          const delim = line.includes('\t') ? '\t' : ',';
          const cols = line.split(delim).map((c) => c.trim());
          if (cols.length >= 3) {
            records.push({
              code: cols[0],
              date: cols[1],
              totalSharesWan: Number(cols[2]),
              nav: cols[3] !== '' && cols[3] != null ? Number(cols[3]) : null,
              name: cols[4] || '',
            });
          }
        }
      }
      const res = await api.importEtfOfficialShares(records);
      const basisSummary = `清算确认 ${res.confirmedImported ?? 0} 条 / 份额推导 ${res.derivedImported ?? res.imported} 条${res.skipped ? `（跳过 ${res.skipped} 条无效/周末/重复）` : ''}`;
      onToast(
        t(`导入完成：共入库 ${res.imported} 条（${basisSummary}）`, `Imported ${res.imported} rows (${basisSummary})`),
        res.skipped ? 'warning' : 'success'
      );
      setShowImportModal(false);
      setImportText('');
      inspectorCacheRef.current = {};
      loadDashboard(true);
    } catch (err: any) {
      onToast(err?.message || '导入官方份额失败，请检查 JSON 或 CSV 格式', 'error');
    } finally {
      setImporting(false);
    }
  };

  const toggleSort = (k: SortKey) => {
    if (sortKey === k) setSortAsc((v) => !v);
    else {
      setSortKey(k);
      setSortAsc(false);
    }
  };

  const filteredItems = useMemo(() => {
    const list: any[] = data?.allItems || [];
    const q = searchQ.trim().toLowerCase();
    return list
      .filter((x) => {
        if (category !== 'all' && x.category !== category) return false;
        if (onlyArbSignal && x.tendencyCode === 'insufficient') return false;
        if (q && !String(x.code).toLowerCase().includes(q) && !String(x.name).toLowerCase().includes(q) && !String(x.indexGroup || '').toLowerCase().includes(q)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const av = a[sortKey] ?? -999999;
        const bv = b[sortKey] ?? -999999;
        return sortAsc ? av - bv : bv - av;
      });
  }, [data?.allItems, category, onlyArbSignal, searchQ, sortKey, sortAsc]);

  const support = data?.broadSupportSignal;
  const intraday = data?.intraday;
  const core20 = data?.core20Items || [];
  const maxCore20Amt = Math.max(0.1, ...core20.map((x: any) => x.amountYi || 0));
  const heatmap = data?.broadHeatmap;

  const activeInspectorItem = useMemo(() => {
    if (!core20.length) return null;
    if (inspectorCode) {
      const hit = core20.find((x: any) => x.code === inspectorCode);
      if (hit) return hit;
    }
    return core20[0];
  }, [core20, inspectorCode]);

  const indexFamilySummary = useMemo(() => {
    const map = new Map<
      string,
      {
        group: string;
        count: number;
        amountYi: number;
        mainNetYi: number;
        pctWeightedSum: number;
        pctWeight: number;
        topCode: string;
      }
    >();
    let totalAmt = 0;
    for (const e of core20) {
      const grp = e.indexGroup || '其他宽基';
      const amt = Number(e.amountYi || 0);
      totalAmt += amt;
      const cur = map.get(grp) || {
        group: grp,
        count: 0,
        amountYi: 0,
        mainNetYi: 0,
        pctWeightedSum: 0,
        pctWeight: 0,
        topCode: e.code,
      };
      cur.count += 1;
      cur.amountYi += amt;
      if (e.mainNetYi != null && Number.isFinite(Number(e.mainNetYi))) {
        cur.mainNetYi += Number(e.mainNetYi);
      }
      if (e.pct != null && Number.isFinite(Number(e.pct))) {
        const w = amt > 0 ? amt : 1;
        cur.pctWeightedSum += Number(e.pct) * w;
        cur.pctWeight += w;
      }
      map.set(grp, cur);
    }
    const list = [...map.values()]
      .map((x) => ({
        ...x,
        amountYi: Number(x.amountYi.toFixed(2)),
        mainNetYi: Number(x.mainNetYi.toFixed(2)),
        avgPct: x.pctWeight > 0 ? Number((x.pctWeightedSum / x.pctWeight).toFixed(2)) : null,
        sharePct: totalAmt > 0 ? Number(((x.amountYi / totalAmt) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.amountYi - a.amountYi);
    return { list, maxAmt: Math.max(0.1, ...list.map((x) => x.amountYi)) };
  }, [core20]);

  useEffect(() => {
    const code = activeInspectorItem?.code;
    if (isReplaying || !code || subView !== 'intraday') {
      if (isReplaying) {
        setInspectorDetail(null);
        setInspectorLoading(false);
      }
      return;
    }
    if (inspectorCacheRef.current[code]) {
      setInspectorDetail(inspectorCacheRef.current[code]);
      setInspectorLoading(false);
      return;
    }
    let alive = true;
    setInspectorLoading(true);
    api
      .getEtfDetail(code)
      .then((res) => {
        if (!alive || isReplayingRef.current) return;
        inspectorCacheRef.current[code] = res;
        setInspectorDetail(res);
      })
      .catch(() => {
        if (alive) setInspectorDetail(null);
      })
      .finally(() => {
        if (alive) setInspectorLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [isReplaying, activeInspectorItem?.code, subView]);

  if (isReplaying) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <ReplayMuteNotice moduleName="ETF 资金与份额看板" />
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Mandatory Institutional口径 Disclosure Hairline Strip */}
      <div
        style={{
          padding: '6px 0 9px',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.45, minWidth: 0, flex: '1 1 320px' }}>
          <ShieldCheck size={14} color="var(--navy)" style={{ flexShrink: 0 }} />
          <span>{data?.disclosureBanner || '主动交易净额为二级市场估算。折溢价用于观察套利条件和申赎倾向。一级市场净申赎以清算确认或注明口径的盘后份额推导为准。'}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <span
            className={`cockpit-status ${
              data?.dataStatus === 'live'
                ? 'cockpit-status-emerald'
                : data?.dataStatus === 'degraded'
                ? 'cockpit-status-crimson'
                : 'cockpit-status-amber'
            }`}
            style={{ fontSize: 11.5 }}
          >
            <span
              className={`cockpit-dot ${
                data?.dataStatus === 'live'
                  ? 'cockpit-dot-emerald'
                  : data?.dataStatus === 'degraded'
                  ? 'cockpit-dot-crimson'
                  : 'cockpit-dot-amber'
              }`}
            />
            {data?.dataStatus === 'live' ? t('盘中实时', 'Live') : data?.dataStatus === 'degraded' ? t('上游降级', 'Degraded') : t('收盘/延时快照', 'Delayed')}
          </span>
          {data?.fetchedAt && (
            <>
              <span className="cockpit-meta-sep" />
              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                {String(data.fetchedAt).slice(11, 19)}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Top Command Toolbar: Flat Hairline Tabs + Unified Utility Strip */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          flexWrap: 'wrap',
          gap: 10,
          borderBottom: '1px solid var(--border-strong)',
        }}
      >
        <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
          <button type="button" className={`seg-tab ${subView === 'intraday' ? 'active' : ''}`} onClick={() => setSubView('intraday')}>
            <Activity size={13} /> {t('① 20大宽基盘中观测与热力', '① Core-20 Intraday & Heatmap')}
          </button>
          <button type="button" className={`seg-tab ${subView === 'all_etfs' ? 'active' : ''}`} onClick={() => setSubView('all_etfs')}>
            <Layers size={13} /> {t('② 五层ETF双轨估算与官方申赎', '② 5-Layer Live vs Official')}
          </button>
          <button type="button" className={`seg-tab ${subView === 'themes' ? 'active' : ''}`} onClick={() => setSubView('themes')}>
            <BarChart3 size={13} /> {t('③ 主题ETF等权分时', '③ Theme Intraday')}
          </button>
        </div>

        <div className="cockpit-action-group" style={{ marginBottom: 6 }}>
          <button type="button" className="cockpit-seg-btn" onClick={() => setShowImportModal(true)} title="导入上交所/深交所盘后官方确认 ETF 份额 CSV 或 JSON">
            <Upload size={12} /> {t('导入官方份额', 'Import Official Shares')}
          </button>
          <button
            type="button"
            className="cockpit-seg-btn"
            style={autoRefresh ? { color: 'var(--emerald)', background: 'var(--bg-hover)' } : undefined}
            onClick={() => setAutoRefresh((v) => !v)}
          >
            <span className={`cockpit-dot ${autoRefresh ? 'cockpit-dot-emerald' : 'cockpit-dot-muted'}`} />
            {autoRefresh ? t('自动刷新 30s 开', 'Auto 30s ON') : t('开启 30s 自动刷新', 'Auto 30s OFF')}
          </button>
          <button type="button" className="cockpit-seg-btn" onClick={() => loadDashboard(true)} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'spin' : ''} /> {t('刷新', 'Refresh')}
          </button>
        </div>
      </div>

      {/* Five-Layer Category Summary Band (Unified Flat 1px-Hairline Sheet) */}
      {(data?.categorySummary || []).length > 0 && (
        <div
          className="cockpit-sheet"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 190px), 1fr))',
            gap: 1,
            background: 'var(--border)',
          }}
        >
          {(data?.categorySummary || []).map((cat: any) => {
            const isSelected = category === cat.id && subView === 'all_etfs';
            return (
              <div
                key={cat.id}
                onClick={() => {
                  setCategory(cat.id);
                  setSubView('all_etfs');
                }}
                style={{
                  padding: '10px 13px',
                  cursor: 'pointer',
                  background: isSelected ? 'var(--bg-hover)' : 'var(--bg-elev)',
                  boxShadow: isSelected ? 'inset 0 -2px 0 var(--navy)' : 'none',
                  transition: 'background 0.12s ease',
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 6 }}>
                  <strong style={{ fontSize: 12.5, color: 'var(--text)' }}>{cat.label}</strong>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                    {cat.count}只
                  </span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 8, marginTop: 7 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>成交额 / 估算主力</div>
                    <div className="mono" style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', fontVariantNumeric: 'tabular-nums', marginTop: 1 }}>
                      {formatYi(cat.amountYi)}
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: pctColor(cat.mainNetYi), fontVariantNumeric: 'tabular-nums' }}>
                      {cat.mainNetYi != null ? `${cat.mainNetYi > 0 ? '+' : ''}${cat.mainNetYi}亿` : '—'}
                    </div>
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                      一级申赎{cat.officialTradeDate ? ` (${cat.officialTradeDate.slice(5)})` : ''}
                      {cat.isPartialSubset ? ` · 子集${cat.officialCoverageCount}/${cat.count}` : ''}
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, fontWeight: 700, fontVariantNumeric: 'tabular-nums', marginTop: 1 }}>
                      {cat.officialConfirmedYi != null && (
                        <span style={{ color: pctColor(cat.officialConfirmedYi), marginRight: 6 }} title="交易所清算确认口径">
                          确认 {cat.officialConfirmedYi > 0 ? '+' : ''}{cat.officialConfirmedYi}亿
                        </span>
                      )}
                      {cat.officialDerivedYi != null && (
                        <span style={{ color: pctColor(cat.officialDerivedYi) }} title="盘后官方总份额差推导口径">
                          推导 {cat.officialDerivedYi > 0 ? '+' : ''}{cat.officialDerivedYi}亿
                        </span>
                      )}
                      {cat.officialConfirmedYi == null && cat.officialDerivedYi == null && (
                        <span style={{ color: 'var(--text-muted)' }}>待披露</span>
                      )}
                    </div>
                    <div className="mono" style={{ fontSize: 10.5, color: pctColor(cat.official5dYi), fontVariantNumeric: 'tabular-nums' }}>
                      5D
                      {cat.official5dCoverageCount
                        ? `(${cat.official5dCoverageCount}只·${
                            cat.official5dMinDayCoverage === cat.official5dMaxDayCoverage
                              ? `${cat.official5dMaxDayCoverage}`
                              : `${cat.official5dMinDayCoverage ?? 0}-${cat.official5dMaxDayCoverage ?? 0}`
                          }/5日)`
                        : ''}
                      : {cat.official5dYi != null ? `${cat.official5dYi > 0 ? '+' : ''}${cat.official5dYi}亿` : '—'}
                    </div>
                  </div>
                </div>
                {(cat.createBiasCount > 0 || cat.redeemBiasCount > 0) && (
                  <div style={{ marginTop: 6, paddingTop: 5, borderTop: '1px solid var(--border)', fontSize: 10.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                    盘中套利倾向：<span style={{ color: upColor, fontWeight: 700 }}>申购 {cat.createBiasCount}</span> · <span style={{ color: downColor, fontWeight: 700 }}>赎回 {cat.redeemBiasCount}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Broad-Based Support Resonance Radar (Flat Hairline Sheet, Dot+Text Signal) */}
      {support && (
        <div className="cockpit-sheet">
          <div style={{ padding: '9px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span
                className={`cockpit-status ${
                  support.level === 'support_suspect'
                    ? 'cockpit-status-crimson'
                    : support.level === 'volume_surge'
                    ? 'cockpit-status-amber'
                    : 'cockpit-status-muted'
                }`}
                style={{ fontSize: 12.5 }}
              >
                <span
                  className={`cockpit-dot ${
                    support.level === 'support_suspect'
                      ? 'cockpit-dot-crimson'
                      : support.level === 'volume_surge'
                      ? 'cockpit-dot-amber'
                      : 'cockpit-dot-muted'
                  }`}
                />
                <Flame size={13} color={support.level === 'support_suspect' ? 'var(--crimson)' : support.level === 'volume_surge' ? 'var(--amber)' : 'var(--text-muted)'} />
                宽基共振雷达：{support.label}
              </span>
              <span className="cockpit-meta-sep" />
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                20宽基合计 <strong style={{ color: 'var(--text)' }}>{formatYi(data?.core20TotalAmtYi)}</strong> · 同步放量{' '}
                <strong style={{ color: 'var(--text)' }}>{support.surgingCount}/20</strong> · 指数族{' '}
                <strong style={{ color: 'var(--text)' }}>{support.surgingFamilyCount ?? 0}族</strong>
              </span>
            </div>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              替代解释：{support.alternativeExplanations?.join(' / ')}
            </span>
          </div>
          {support.triggers?.length > 0 && (
            <div
              style={{
                padding: '7px 14px',
                borderTop: '1px solid var(--border)',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
                fontSize: 11.5,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {support.triggers.map((tr: string, idx: number) => (
                <span key={idx} className="cockpit-status cockpit-status-amber" style={{ fontSize: 11.5, fontWeight: 500 }}>
                  <span className="cockpit-dot cockpit-dot-amber" />
                  {tr}
                </span>
              ))}
              {support.resonanceCodes?.length > 0 && (
                <>
                  <span className="cockpit-meta-sep" />
                  <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                    共振标的：{support.resonanceCodes.join('、')}
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* VIEW 1: Core-20 Broad ETF Intraday Pacing + Table + 22-Day Heatmap */}
      {subView === 'intraday' && (
        <>
          <div className="cockpit-split-2">
            <MinuteDualChart
              title="20只重点宽基ETF 分钟成交额合计 vs 上证综指分时"
              subtitle={`覆盖 ${intraday?.coveredCount ?? 0}/${intraday?.totalBasketSize ?? 20} 只重点宽基 · 昨收 ${intraday?.shPreClose ?? '—'}`}
              points={intraday?.minuteSeries || []}
              lineKey="shPrice"
              lineLabel={`上证综指 (${formatPct(intraday?.latestShPct)})`}
              refLine={intraday?.shPreClose}
            />
            <PacingCompareChart
              title="20只重点宽基ETF 当日分钟累计成交额节奏对比（亿元）"
              points={intraday?.minuteSeries || []}
              pacingRatio={intraday?.pacingRatioVs20d}
              benchmarkDays={intraday?.benchmarkDays}
              benchmarkMatchedCount={intraday?.dailyBenchmarkCoveredCount}
            />
          </div>

          {/* Table 1.1 + Widescreen Live Inspector Split */}
          <div className="etf-wide-split">
            <div className="cockpit-sheet" style={{ minWidth: 0 }}>
              <div className="cockpit-sheet-head">
                <h3 className="cockpit-sheet-title">单只重点宽基 ETF 当日表现（20只核心宽基 · 按成交额降序，点击行联动右侧剖析 / 双击全屏 K 线）</h3>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>首批 7 大代表宽基标有 ★</span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th>代码</th>
                      <th>名称 / 指数</th>
                      <th style={{ minWidth: 112, textAlign: 'right' }}>成交额(亿)</th>
                      <th>日内走势</th>
                      <th style={{ textAlign: 'right' }}>占比</th>
                      <th style={{ textAlign: 'right' }}>涨跌幅</th>
                      <th style={{ textAlign: 'right' }}>主力净额(估)</th>
                      <th style={{ textAlign: 'right' }}>IOPV折溢(bp)</th>
                      <th>盘中申赎倾向</th>
                      <th style={{ textAlign: 'right' }}>官方净申赎(推导)</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {core20.map((e: any) => {
                      const barPct = Math.min(100, Math.round(((e.amountYi || 0) / maxCore20Amt) * 100));
                      const isRowSelected = activeInspectorItem?.code === e.code;
                      return (
                        <tr
                          key={e.code}
                          className={isRowSelected ? 'etf-row-selected' : undefined}
                          style={{ cursor: 'pointer' }}
                          onClick={() => setInspectorCode(e.code)}
                          onDoubleClick={() => onOpenFullscreenStock(e.secid)}
                        >
                          <td className="mono" style={{ padding: '6px 9px', whiteSpace: 'nowrap' }}>
                            {e.isAnchor7 && <span style={{ color: 'var(--amber)', marginRight: 3 }}>★</span>}
                            {e.code}
                          </td>
                          <td style={{ padding: '6px 9px', minWidth: 135, whiteSpace: 'nowrap' }}>
                            <strong style={{ color: 'var(--text)' }}>{e.name}</strong>
                            <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--text-muted)' }}>{e.indexGroup}</span>
                          </td>
                          <td style={{ padding: '6px 9px', textAlign: 'right' }}>
                            <div style={{ position: 'relative', padding: '2px 5px', borderRadius: 2, overflow: 'hidden' }}>
                              <div
                                style={{
                                  position: 'absolute',
                                  right: 0,
                                  top: 0,
                                  bottom: 0,
                                  width: `${barPct}%`,
                                  background: 'color-mix(in srgb, var(--amber) 16%, transparent)',
                                  pointerEvents: 'none',
                                }}
                              />
                              <span className="mono" style={{ position: 'relative', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                                {e.amountYi != null ? e.amountYi.toFixed(2) : '—'}
                              </span>
                            </div>
                          </td>
                          <td style={{ padding: '6px 9px' }}>
                            <InlineSparkBars bars={e.sparkBars} />
                          </td>
                          <td className="mono" style={{ padding: '6px 9px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            {e.shareOfCore20Pct != null ? `${e.shareOfCore20Pct}%` : '—'}
                          </td>
                          <td
                            className="mono"
                            style={{
                              padding: '6px 9px',
                              textAlign: 'right',
                              fontWeight: 700,
                              fontVariantNumeric: 'tabular-nums',
                              color: pctColor(e.pct),
                              background:
                                e.pct == null
                                  ? undefined
                                  : e.pct > 0
                                  ? `color-mix(in srgb, ${upColor} ${Math.min(18, Math.round(Math.abs(e.pct) * 4))}%, transparent)`
                                  : e.pct < 0
                                  ? `color-mix(in srgb, ${downColor} ${Math.min(18, Math.round(Math.abs(e.pct) * 4))}%, transparent)`
                                  : undefined,
                            }}
                          >
                            {formatPct(e.pct)}
                          </td>
                          <td className="mono" style={{ padding: '6px 9px', textAlign: 'right', color: pctColor(e.mainNetYi), fontVariantNumeric: 'tabular-nums' }}>
                            {e.mainNetYi != null ? `${e.mainNetYi > 0 ? '+' : ''}${e.mainNetYi}` : '—'}
                          </td>
                          <td className="mono" style={{ padding: '6px 9px', textAlign: 'right', color: pctColor(e.iopvPremiumBp), fontVariantNumeric: 'tabular-nums' }}>
                            {e.iopvPremiumBp != null ? `${e.iopvPremiumBp > 0 ? '+' : ''}${e.iopvPremiumBp}` : '—'}
                          </td>
                          <td title={e.tendencyReason} style={{ padding: '6px 9px' }}>
                            <span
                              className={`cockpit-status ${
                                e.tendencyCode === 'create_bias'
                                  ? 'cockpit-status-crimson'
                                  : e.tendencyCode === 'redeem_bias'
                                  ? 'cockpit-status-emerald'
                                  : 'cockpit-status-muted'
                              }`}
                              style={{ fontSize: 11 }}
                            >
                              <span
                                className={`cockpit-dot ${
                                  e.tendencyCode === 'create_bias'
                                    ? 'cockpit-dot-crimson'
                                    : e.tendencyCode === 'redeem_bias'
                                    ? 'cockpit-dot-emerald'
                                    : 'cockpit-dot-muted'
                                }`}
                              />
                              {e.tendency}
                            </span>
                          </td>
                          <td className="mono" style={{ padding: '6px 9px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            {e.officialNetFlowYi != null ? (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                <span style={{ color: pctColor(e.officialNetFlowYi), fontWeight: 700 }}>
                                  {e.officialNetFlowYi > 0 ? '+' : ''}{e.officialNetFlowYi}亿
                                </span>
                                <span style={{ fontSize: 10, color: e.officialStatus === '已确认' ? 'var(--emerald)' : 'var(--text-muted)', fontWeight: 600 }}>
                                  {e.officialStatus === '已确认' ? '确认' : '推导'}
                                </span>
                              </span>
                            ) : e.officialStatus === '区间变化' && e.intervalFlowYi != null ? (
                              <span style={{ color: 'var(--amber)', fontSize: 10.5 }} title={`跨 ${e.intervalGapWeekdays ?? '?'} 个工作日缺口，非单日净申赎`}>
                                区间 {e.intervalFlowYi > 0 ? '+' : ''}{e.intervalFlowYi}亿
                              </span>
                            ) : (
                              <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{e.officialStatus || '待披露'}</span>
                            )}
                          </td>
                          <td style={{ padding: '6px 9px', whiteSpace: 'nowrap', textAlign: 'right' }} onClick={(ev) => ev.stopPropagation()}>
                            <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 5px' }} onClick={() => openDetail(e.code)} title="查看近20日官方份额变化">
                              <Info size={12} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 5px' }} onClick={() => onOpenFullscreenStock(e.secid)} title="打开全屏 K 线">
                              <Maximize2 size={12} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 5px' }} onClick={() => handleAddWatch(e)} title="加入自选">
                              <Plus size={12} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Widescreen Right Live Inspector: Index-Family Breakdown + Selected ETF Focus Sheet */}
            <div className="etf-wide-inspector">
              {/* Index-Family Turnover & Capital Distribution */}
              <div className="cockpit-sheet">
                <div className="cockpit-sheet-head">
                  <h3 className="cockpit-sheet-title">宽基指数族资金结构（20大核心）</h3>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                    {indexFamilySummary.list.length} 大指数族
                  </span>
                </div>
                <div className="cockpit-ledger-list">
                  {indexFamilySummary.list.map((fam) => {
                    const pctW = Math.max(6, Math.round((fam.amountYi / indexFamilySummary.maxAmt) * 100));
                    return (
                      <div
                        key={fam.group}
                        onClick={() => setInspectorCode(fam.topCode)}
                        style={{
                          cursor: 'pointer',
                          padding: '8px 14px',
                          borderBottom: '1px solid var(--border)',
                          transition: 'background 0.12s ease',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, marginBottom: 4 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <strong style={{ color: 'var(--text)' }}>{fam.group}</strong>
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                              {fam.count}只
                            </span>
                          </div>
                          <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, fontVariantNumeric: 'tabular-nums' }}>
                            <span style={{ fontWeight: 700 }}>{fam.amountYi.toFixed(1)}亿 ({fam.sharePct}%)</span>
                            <span style={{ color: pctColor(fam.avgPct), fontWeight: 700 }}>{formatPct(fam.avgPct)}</span>
                          </div>
                        </div>
                        <div className="cockpit-cred-track" style={{ marginBottom: 4 }}>
                          <div
                            className="cockpit-cred-fill"
                            style={{
                              width: `${pctW}%`,
                              background: (fam.avgPct ?? 0) >= 0 ? upColor : downColor,
                              opacity: 0.85,
                            }}
                          />
                        </div>
                        <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                          <span>估算主力净额</span>
                          <span style={{ color: pctColor(fam.mainNetYi), fontWeight: 600 }}>
                            {fam.mainNetYi > 0 ? '+' : ''}{fam.mainNetYi}亿
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Active / Clicked ETF Live Focus Sheet */}
              {activeInspectorItem && (
                <div className="cockpit-sheet">
                  <div className="cockpit-sheet-head" style={{ alignItems: 'flex-start' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 7, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 14, color: 'var(--text)' }}>{activeInspectorItem.name}</strong>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--navy)', fontWeight: 700 }}>{activeInspectorItem.code}</span>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{activeInspectorItem.indexGroup}</span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                        {activeInspectorItem.tendencyReason || '点击左侧任意 ETF 行可实时切换剖析对象'}
                      </div>
                    </div>
                    <div className="cockpit-action-group" style={{ flexShrink: 0 }}>
                      <button
                        type="button"
                        className="cockpit-seg-btn"
                        style={{ padding: '4px 8px', fontSize: 11, color: 'var(--navy)' }}
                        onClick={() => onOpenFullscreenStock(activeInspectorItem.secid)}
                      >
                        <Maximize2 size={11} /> K线
                      </button>
                      <button
                        type="button"
                        className="cockpit-seg-btn"
                        style={{ padding: '4px 8px', fontSize: 11 }}
                        onClick={() => handleAddWatch(activeInspectorItem)}
                      >
                        <Plus size={11} /> 自选
                      </button>
                    </div>
                  </div>

                  {/* Flat 2x2 Hairline Metric Grid */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 1,
                      background: 'var(--border)',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <div style={{ padding: '8px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>当日涨跌幅</div>
                      <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: pctColor(activeInspectorItem.pct), fontVariantNumeric: 'tabular-nums' }}>
                        {formatPct(activeInspectorItem.pct)}
                      </div>
                    </div>
                    <div style={{ padding: '8px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>成交额 / 宽基占比</div>
                      <div className="mono" style={{ fontSize: 14, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                        {activeInspectorItem.amountYi != null ? `${activeInspectorItem.amountYi.toFixed(2)}亿` : '—'}
                        <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 4 }}>
                          ({activeInspectorItem.shareOfCore20Pct ?? '—'}%)
                        </span>
                      </div>
                    </div>
                    <div style={{ padding: '8px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>估算主力净额</div>
                      <div className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: pctColor(activeInspectorItem.mainNetYi), fontVariantNumeric: 'tabular-nums' }}>
                        {activeInspectorItem.mainNetYi != null ? `${activeInspectorItem.mainNetYi > 0 ? '+' : ''}${activeInspectorItem.mainNetYi}亿` : '—'}
                      </div>
                    </div>
                    <div style={{ padding: '8px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>IOPV 折溢价 / 倾向</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 2, flexWrap: 'wrap' }}>
                        <span className="mono" style={{ fontSize: 13, fontWeight: 700, color: pctColor(activeInspectorItem.iopvPremiumBp), fontVariantNumeric: 'tabular-nums' }}>
                          {activeInspectorItem.iopvPremiumBp != null ? `${activeInspectorItem.iopvPremiumBp > 0 ? '+' : ''}${activeInspectorItem.iopvPremiumBp}bp` : '—'}
                        </span>
                        <span
                          className={`cockpit-status ${
                            activeInspectorItem.tendencyCode === 'create_bias'
                              ? 'cockpit-status-crimson'
                              : activeInspectorItem.tendencyCode === 'redeem_bias'
                              ? 'cockpit-status-emerald'
                              : 'cockpit-status-muted'
                          }`}
                          style={{ fontSize: 10.5 }}
                        >
                          <span
                            className={`cockpit-dot ${
                              activeInspectorItem.tendencyCode === 'create_bias'
                                ? 'cockpit-dot-crimson'
                                : activeInspectorItem.tendencyCode === 'redeem_bias'
                                ? 'cockpit-dot-emerald'
                                : 'cockpit-dot-muted'
                            }`}
                          />
                          {activeInspectorItem.tendency}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 20-Day Official Share Mini Feed */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '9px 12px 6px' }}>
                      <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>近 20 日官方份额与逆向统计</span>
                      <button
                        type="button"
                        className="cockpit-link-btn"
                        style={{ fontSize: 11 }}
                        onClick={() => openDetail(activeInspectorItem.code)}
                      >
                        完整明细 →
                      </button>
                    </div>
                    {inspectorLoading ? (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '12px', textAlign: 'center' }}>
                        加载官方份额序列...
                      </div>
                    ) : (inspectorDetail?.official?.series || []).length > 0 ? (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-muted)', padding: '0 12px 7px', fontVariantNumeric: 'tabular-nums' }}>
                          <span>
                            5D/20D：<strong className="mono">{inspectorDetail?.official?.flow5dYi ?? '—'}</strong> / <strong className="mono">{inspectorDetail?.official?.flow20dYi ?? '—'}亿</strong>
                          </span>
                          <span>
                            跌买/涨卖：<strong className="mono">{inspectorDetail?.official?.contrarianStats?.downDayNetCreateCount ?? 0}</strong> / <strong className="mono">{inspectorDetail?.official?.contrarianStats?.upDayNetRedeemCount ?? 0}</strong>
                          </span>
                        </div>
                        <table className="table" style={{ fontSize: 11 }}>
                          <thead>
                            <tr>
                              <th>日期</th>
                              <th style={{ textAlign: 'right' }}>份额变动(万)</th>
                              <th style={{ textAlign: 'right' }}>折算净申赎</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(inspectorDetail.official.series || []).slice(-6).reverse().map((r: any) => (
                              <tr key={r.date}>
                                <td className="mono" style={{ padding: '5px 12px' }}>{r.date.slice(5)}</td>
                                <td className="mono" style={{ padding: '5px 12px', textAlign: 'right', color: pctColor(r.netShareChangeWan) }}>
                                  {r.netShareChangeWan != null ? `${r.netShareChangeWan > 0 ? '+' : ''}${r.netShareChangeWan}` : '—'}
                                </td>
                                <td className="mono" style={{ padding: '5px 12px', textAlign: 'right', fontWeight: 700, color: pctColor(r.officialNetFlowYi ?? r.intervalFlowYi) }}>
                                  {r.officialNetFlowYi != null ? `${r.officialNetFlowYi > 0 ? '+' : ''}${r.officialNetFlowYi}亿` : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </>
                    ) : (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', borderTop: '1px solid var(--border)', padding: '9px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <span>该标的暂无已导入的盘后官方份额历史</span>
                        <button type="button" className="cockpit-inline-trigger" style={{ fontSize: 11 }} onClick={() => setShowImportModal(true)}>
                          去导入 →
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Table 1.2: 22-Weekday Broad Category Official Share-Delta Heatmap */}
          <div className="cockpit-sheet">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h3 className="cockpit-sheet-title">近 22 个工作日 · 各类宽基 ETF 日度官方净流入热力矩阵（亿元，红=净申购 / 绿=净赎回）</h3>
                <ModuleHelp topic="etfShares" />
              </div>
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                按已入库盘后份额历史计算（GET 纯读不落盘；空缺工作日保留空位，悬停查看各格样本覆盖率）
              </span>
            </div>
            {!heatmap?.hasData && (
              <div style={{ padding: '9px 14px', borderBottom: '1px solid var(--border)', fontSize: 11.5, color: 'var(--text-muted)' }}>
                当前本地暂无连续 2 个工作日的盘后官方份额记录（下表已保留近 22 个工作日空日框架），请点击右上角「导入官方份额」点亮数据。
              </div>
            )}
            {heatmap?.rows?.length > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table className="table" style={{ fontSize: 11.5 }}>
                  <thead>
                    <tr>
                      <th style={{ padding: '6px 10px' }}>工作日</th>
                      <th style={{ padding: '6px 8px', textAlign: 'right' }}>合计(样本)</th>
                      {(heatmap.groups || []).map((g: string) => (
                        <th key={g} style={{ padding: '6px 8px', textAlign: 'right' }}>
                          {g}
                          {heatmap.expectedByGroup?.[g] > 0 && (
                            <span className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)', marginLeft: 3 }}>
                              (/{heatmap.expectedByGroup[g]})
                            </span>
                          )}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {heatmap.rows.map((row: any) => (
                      <tr key={row.date}>
                        <td className="mono" style={{ padding: '4.5px 10px', whiteSpace: 'nowrap' }}>{row.date}</td>
                        <td className="mono" style={{ padding: '4.5px 8px', textAlign: 'right', fontWeight: 700, color: pctColor(row.total) }}>
                          {row.total != null ? `${row.total > 0 ? '+' : ''}${row.total}` : '—'}
                          {row.sampleCount > 0 && <small style={{ color: 'var(--text-muted)', marginLeft: 3 }}>({row.sampleCount})</small>}
                        </td>
                        {(heatmap.groups || []).map((g: string) => {
                          const v = row.cells?.[g];
                          const meta = row.cellMeta?.[g];
                          const alphaPct = v != null ? Math.min(28, Math.round((Math.abs(v) / 40) * 100)) : 0;
                          const tip = meta
                            ? `${g} ${row.date} · 有效样本 ${meta.sampleCount}/${meta.expectedCount} (${meta.coveragePct}%)`
                            : `${g} ${row.date}`;
                          return (
                            <td
                              key={g}
                              className="mono"
                              title={tip}
                              style={{
                                padding: '4.5px 8px',
                                textAlign: 'right',
                                color: pctColor(v),
                                background:
                                  v == null
                                    ? undefined
                                    : v > 0
                                    ? `color-mix(in srgb, ${upColor} ${alphaPct}%, transparent)`
                                    : v < 0
                                    ? `color-mix(in srgb, ${downColor} ${alphaPct}%, transparent)`
                                    : undefined,
                              }}
                            >
                              {v != null ? (
                                <span>
                                  {v > 0 ? '+' : ''}{v}
                                  {meta && meta.expectedCount > 0 && meta.sampleCount < meta.expectedCount && (
                                    <small style={{ opacity: 0.7, fontSize: 9, marginLeft: 2 }}>
                                      ({meta.sampleCount}/{meta.expectedCount})
                                    </small>
                                  )}
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* VIEW 2: Five-Layer Full Active ETF Table (Live Secondary vs Official Primary) */}
      {subView === 'all_etfs' && (
        <div className="cockpit-sheet">
          <div className="cockpit-sheet-head" style={{ paddingBottom: 0, alignItems: 'flex-end' }}>
            <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
              {(['all', 'broad', 'sector', 'cross_border', 'commodity', 'bond'] as CategoryFilter[]).map((c) => {
                const labelMap: Record<CategoryFilter, string> = {
                  all: '全部活跃ETF',
                  broad: '宽基',
                  sector: '行业主题',
                  cross_border: '跨境',
                  commodity: '商品黄金',
                  bond: '债券',
                };
                return (
                  <button key={c} type="button" className={`seg-tab ${category === c ? 'active' : ''}`} onClick={() => setCategory(c)}>
                    {labelMap[c]}
                  </button>
                );
              })}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', paddingBottom: 7 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, border: '1px solid var(--border-strong)', borderRadius: 'var(--radius-xs)', padding: '3px 8px', background: 'var(--bg-elev)' }}>
                <Search size={12} color="var(--text-muted)" />
                <input
                  value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)}
                  placeholder="搜代码/名称/指数..."
                  style={{ border: 'none', outline: 'none', background: 'transparent', fontSize: 12, width: 140, color: 'var(--text)' }}
                />
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                <input type="checkbox" checked={onlyArbSignal} onChange={(e) => setOnlyArbSignal(e.target.checked)} />
                仅看申赎倾向明确
              </label>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                共 {filteredItems.length} 只
              </span>
            </div>
          </div>

          <div style={{ overflowX: 'auto', maxHeight: 'clamp(380px, 58vh, 760px)' }}>
            <table className="table" style={{ fontSize: 12 }}>
              <thead>
                <tr>
                  <th>代码 / 名称</th>
                  <th>分类</th>
                  <th style={{ cursor: 'pointer', textAlign: 'right' }} onClick={() => toggleSort('pct')}>涨跌幅 <ArrowUpDown size={11} /></th>
                  <th style={{ cursor: 'pointer', textAlign: 'right' }} onClick={() => toggleSort('amountYi')}>成交额(亿) <ArrowUpDown size={11} /></th>
                  <th style={{ cursor: 'pointer', textAlign: 'right' }} onClick={() => toggleSort('volRatio')}>量比 <ArrowUpDown size={11} /></th>
                  <th style={{ cursor: 'pointer', textAlign: 'right' }} onClick={() => toggleSort('mainNetYi')}>主力净额(估) <ArrowUpDown size={11} /></th>
                  <th style={{ cursor: 'pointer', textAlign: 'right' }} onClick={() => toggleSort('iopvPremiumBp')}>IOPV折溢(bp) <ArrowUpDown size={11} /></th>
                  <th style={{ textAlign: 'right' }}>价差(bp)</th>
                  <th>盘中倾向</th>
                  <th style={{ cursor: 'pointer', textAlign: 'right' }} onClick={() => toggleSort('officialNetFlowYi')}>官方份额推导 <ArrowUpDown size={11} /></th>
                  <th style={{ cursor: 'pointer', textAlign: 'right' }} onClick={() => toggleSort('flow5dYi')}>5日累计 <ArrowUpDown size={11} /></th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.slice(0, 100).map((e: any) => (
                  <tr key={e.code}>
                    <td style={{ padding: '6px 10px', minWidth: 165, whiteSpace: 'nowrap' }}>
                      <span className="mono" style={{ color: 'var(--text-muted)', marginRight: 6 }}>{e.code}</span>
                      <strong style={{ color: 'var(--text)' }}>{e.name}</strong>
                    </td>
                    <td style={{ padding: '6px 10px', fontSize: 11.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                      {e.indexGroup}
                    </td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right', color: pctColor(e.pct), fontWeight: 700 }}>{formatPct(e.pct)}</td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right' }}>{e.amountYi != null ? e.amountYi.toFixed(2) : '—'}</td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right', color: (e.volRatio || 0) >= 1.5 ? 'var(--amber)' : undefined }}>{e.volRatio ?? '—'}</td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right', color: pctColor(e.mainNetYi) }}>{e.mainNetYi != null ? `${e.mainNetYi > 0 ? '+' : ''}${e.mainNetYi}` : '—'}</td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right', color: pctColor(e.iopvPremiumBp) }}>{e.iopvPremiumBp != null ? `${e.iopvPremiumBp > 0 ? '+' : ''}${e.iopvPremiumBp}` : '—'}</td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right', color: 'var(--text-muted)' }}>{e.bidAskSpreadBp ?? '—'}</td>
                    <td title={e.tendencyReason} style={{ padding: '6px 10px' }}>
                      <span
                        className={`cockpit-status ${
                          e.tendencyCode === 'create_bias'
                            ? 'cockpit-status-crimson'
                            : e.tendencyCode === 'redeem_bias'
                            ? 'cockpit-status-emerald'
                            : 'cockpit-status-muted'
                        }`}
                        style={{ fontSize: 11 }}
                      >
                        <span
                          className={`cockpit-dot ${
                            e.tendencyCode === 'create_bias'
                              ? 'cockpit-dot-crimson'
                              : e.tendencyCode === 'redeem_bias'
                              ? 'cockpit-dot-emerald'
                              : 'cockpit-dot-muted'
                          }`}
                        />
                        {e.tendency}
                      </span>
                    </td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right' }}>
                      {e.officialNetFlowYi != null ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <span style={{ color: pctColor(e.officialNetFlowYi), fontWeight: 700 }}>
                            {e.officialNetFlowYi > 0 ? '+' : ''}{e.officialNetFlowYi}亿
                          </span>
                          <span style={{ fontSize: 10, color: e.officialStatus === '已确认' ? 'var(--emerald)' : 'var(--text-muted)', fontWeight: 600 }}>
                            {e.officialStatus === '已确认' ? '确认' : '推导'}
                          </span>
                        </span>
                      ) : e.officialStatus === '区间变化' && e.intervalFlowYi != null ? (
                        <span style={{ fontSize: 10.5, color: 'var(--amber)' }} title={`跨 ${e.intervalGapWeekdays ?? '?'} 个工作日缺口`}>
                          区间 {e.intervalFlowYi > 0 ? '+' : ''}{e.intervalFlowYi}亿
                        </span>
                      ) : (
                        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{e.officialStatus || '待披露'}</span>
                      )}
                    </td>
                    <td className="mono" style={{ padding: '6px 10px', textAlign: 'right', color: pctColor(e.flow5dYi) }}>
                      {e.flow5dYi != null ? (
                        <span>
                          {e.flow5dYi > 0 ? '+' : ''}{e.flow5dYi}亿
                          {e.window5dCoverage != null && e.window5dCoverage < 5 && (
                            <small style={{ color: 'var(--text-muted)', marginLeft: 2 }}>({e.window5dCoverage}/5日)</small>
                          )}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td style={{ padding: '6px 10px', whiteSpace: 'nowrap', textAlign: 'right' }}>
                      <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 5px' }} onClick={() => openDetail(e.code)} title="近20日官方份额与逆向统计">
                        <Info size={12} />
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 5px' }} onClick={() => onOpenFullscreenStock(e.secid)} title="全屏 K 线">
                        <Maximize2 size={12} />
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '2px 5px' }} onClick={() => handleAddWatch(e)} title="加入自选">
                        <Plus size={12} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* VIEW 3: Thematic ETF Equal-Weight Base-1000 Intraday */}
      {subView === 'themes' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="cockpit-sheet" style={{ padding: '0 14px', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', padding: '8px 0' }}>选择主题篮子</span>
            <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap' }}>
              {(data?.themeBaskets || []).map((b: any) => (
                <button
                  key={b.id}
                  type="button"
                  className={`seg-tab ${selectedThemeId === b.id ? 'active' : ''}`}
                  onClick={() => setSelectedThemeId(b.id)}
                >
                  {b.name} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({b.count}只)</span>
                </button>
              ))}
            </div>
          </div>

          {themeLoading ? (
            <div className="cockpit-sheet" style={{ padding: 28, textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
              正在聚合主题成分 ETF 分钟成交额与等权合成指数（基期 1000）...
            </div>
          ) : (
            <div className="cockpit-split-2">
              <MinuteDualChart
                title={`${themeData?.themeName || '主题'} · 成分 ETF 分钟成交额 vs 等权合成指数（基期 1000）`}
                subtitle={`交易日 ${themeData?.tradeDate ?? '—'} · 有效成分 ${themeData?.memberCount ?? 0}/${themeData?.configuredCount ?? 0} 只 · 全天最低直采 ${themeData?.minDirectCoverage ?? '—'} · 末点直采 ${themeData?.points?.slice(-1)[0]?.memberCoverage ?? '—'} · 前填 ${themeData?.filledPointCount ?? 0} 点 / 断点 ${themeData?.gapPointCount ?? 0} 点 · 口径 ${themeData?.amountSource ?? '—'}`}
                points={themeData?.points || []}
                lineKey="synthIndex"
                lineLabel={`等权合成 (${formatPct([...(themeData?.points || [])].reverse().find((p: any) => p.synthPct != null)?.synthPct)})`}
                refLine={1000}
              />
              <PacingCompareChart
                title={`${themeData?.themeName || '主题'} · 分钟累计成交额曲线（亿元）`}
                points={themeData?.points || []}
              />
            </div>
          )}
        </div>
      )}

      {/* Single ETF 20-Day Official Share Detail Drawer */}
      {detailCode && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 1300, justifyContent: 'flex-end', alignItems: 'stretch', padding: 0 }}
          onClick={() => setDetailCode(null)}
        >
          <div
            style={{
              width: 490,
              maxWidth: '94vw',
              height: '100%',
              background: 'var(--bg-elev)',
              borderLeft: '1px solid var(--border-strong)',
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cockpit-sheet-head" style={{ padding: '12px 16px' }}>
              <div>
                <strong style={{ fontSize: 15, color: 'var(--text)' }}>{detailData?.name || detailCode}</strong>
                <span className="mono" style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-muted)' }}>{detailCode}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetailCode(null)}>
                <X size={15} />
              </button>
            </div>
            {detailLoading ? (
              <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>加载官方份额序列中...</div>
            ) : (
              <>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                    gap: 1,
                    background: 'var(--border)',
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <div style={{ padding: '10px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>最新状态</div>
                    <div style={{ fontWeight: 700, fontSize: 12.5, marginTop: 2 }}>{detailData?.official?.officialStatus || '待披露'}</div>
                  </div>
                  <div style={{ padding: '10px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>5日 / 20日净申赎（有效日覆盖）</div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 12, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                      {detailData?.official?.flow5dYi ?? '—'} ({detailData?.official?.window5dCoverage ?? 0}/5) /{' '}
                      {detailData?.official?.flow20dYi ?? '—'} ({detailData?.official?.window20dCoverage ?? 0}/20)亿
                    </div>
                  </div>
                  <div style={{ padding: '10px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>逆向行为(跌买/涨卖)</div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 12.5, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                      {detailData?.official?.contrarianStats?.downDayNetCreateCount ?? 0}次 / {detailData?.official?.contrarianStats?.upDayNetRedeemCount ?? 0}次
                    </div>
                  </div>
                </div>
                <div style={{ overflowX: 'auto' }}>
                  <table className="table" style={{ fontSize: 11.5 }}>
                    <thead>
                      <tr>
                        <th>日期</th>
                        <th style={{ textAlign: 'right' }}>总份额(万份)</th>
                        <th style={{ textAlign: 'right' }}>净变动(万份)</th>
                        <th style={{ textAlign: 'right' }}>折算净申赎</th>
                        <th>口径</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(detailData?.official?.series || []).slice().reverse().map((r: any) => (
                        <tr key={r.date}>
                          <td className="mono">{r.date}</td>
                          <td className="mono" style={{ textAlign: 'right' }}>{r.totalSharesWan ?? '—'}</td>
                          <td className="mono" style={{ textAlign: 'right', color: pctColor(r.netShareChangeWan) }}>
                            {r.netShareChangeWan != null ? `${r.netShareChangeWan > 0 ? '+' : ''}${r.netShareChangeWan}` : '—'}
                          </td>
                          <td className="mono" style={{ textAlign: 'right', color: pctColor(r.officialNetFlowYi ?? r.intervalFlowYi), fontWeight: 700 }}>
                            {r.officialNetFlowYi != null ? (
                              `${r.officialNetFlowYi > 0 ? '+' : ''}${r.officialNetFlowYi}亿`
                            ) : r.status === '区间变化' && r.intervalFlowYi != null ? (
                              <span style={{ color: 'var(--amber)' }}>区间 {r.intervalFlowYi > 0 ? '+' : ''}{r.intervalFlowYi}亿</span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td style={{ fontSize: 11, color: r.status === '已确认' ? 'var(--emerald)' : 'var(--text-muted)', fontWeight: 600 }}>
                            {r.status}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Official Exchange Share Import Modal */}
      {showImportModal && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 1350 }}
          onClick={() => setShowImportModal(false)}
        >
          <div className="cockpit-sheet" style={{ width: 540, maxWidth: '95vw' }} onClick={(e) => e.stopPropagation()}>
            <div className="cockpit-sheet-head">
              <strong style={{ fontSize: 13 }}>导入盘后官方 ETF 份额（常规总份额记为「份额推导」，仅含清算凭据记为「已确认」）</strong>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowImportModal(false)}>
                <X size={14} />
              </button>
            </div>
            <div style={{ padding: '12px 16px' }}>
              <p style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 0, marginBottom: 8, lineHeight: 1.55 }}>
                支持粘贴 CSV（<code>code,date,totalSharesWan,nav,name</code>，常规总份额按「份额推导」入库）或含 <code>clearingConfirmed/sourceRef/netShareChangeWan</code> 的 JSON 数组（清算确认口径）；非法日期、周末及未来日期将自动拦截跳过。
              </p>
              <textarea
                className="textarea textarea-mono"
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                rows={7}
                placeholder={'510300,2026-11-25,8050000,4.02,沪深300ETF\n510500,2026-11-25,2120000,5.88,中证500ETF'}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
                <button type="button" className="btn btn-sm" onClick={() => setShowImportModal(false)}>取消</button>
                <button type="button" className="btn btn-sm btn-primary" onClick={handleImportOfficialShares} disabled={importing || !importText.trim()}>
                  {importing ? '导入中...' : '确认导入并写入审计'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {data?.error && (
        <div style={{ fontSize: 11.5, color: 'var(--amber)', display: 'flex', alignItems: 'center', gap: 6, padding: '6px 0', borderTop: '1px solid var(--border)' }}>
          <AlertTriangle size={13} /> 部分上游行情降级提示：{data.error}
        </div>
      )}
    </div>
  );
};
