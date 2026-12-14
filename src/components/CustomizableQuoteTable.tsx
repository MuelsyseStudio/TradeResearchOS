import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Clock,
  Columns3,
  Loader2,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type { QuoteColumnDef, QuoteTableTemplate } from '../types-v4';
import type { LocalCoverageItem, WatchlistQuoteProvenance } from '../types/phase2-watchlist';
import { formatAuthenticQuoteTime, normalizeQuoteProvenance } from '../services/phase2-client';
import { StockHoverTrigger } from '../contexts/HoverKlineContext';
import { useVirtualWindow, VirtualTableSpacerRow } from './VirtualList';

export interface HoverStockMeta {
  secid: string;
  code?: string;
  name?: string;
  market?: string;
  price?: number | null;
  changePct?: number | null;
}

export interface CustomizableQuoteTableProps<T = Record<string, any>> {
  tableId: string;
  rows: T[];
  rowKey: (row: T) => string;
  columns: QuoteColumnDef<T>[];
  extraColumns?: QuoteColumnDef<T>[];
  builtinTemplates?: QuoteTableTemplate[];
  defaultTemplateId?: string;
  stickyColumnKey?: string;
  selectable?: boolean;
  selectedKeys?: Set<string>;
  onToggleSelectKey?: (key: string) => void;
  onToggleSelectAll?: (allKeys: string[]) => void;
  getHoverStock?: (row: T) => HoverStockMeta | null;
  getRowProvenance?: (row: T) => WatchlistQuoteProvenance | null | undefined;
  getRowLocalCoverage?: (row: T) => LocalCoverageItem | null | undefined;
  provenanceReplayAsOf?: string | null;
  isReplaying?: boolean;
  onRowClick?: (row: T) => void;
  onTemplatesChange?: (templates: QuoteTableTemplate[], activeTemplateId: string) => void;
  toolbarLeft?: React.ReactNode;
  toolbarRight?: React.ReactNode;
  emptyText?: string;
  maxHeight?: number | string;
}

interface StoredTableConfig {
  activeTemplateId: string;
  customTemplates: QuoteTableTemplate[];
  columns: string[];
  columnWidths: Record<string, number>;
  fontSize: number;
  sortKey: string | null;
  sortDir: 'asc' | 'desc' | null;
  knownExtraKeys?: string[];
  knownColumnKeys?: string[];
}

const STORAGE_PREFIX = 'srw-quote-table-templates-v1:';

const CATEGORY_LABELS: Record<QuoteColumnDef['category'] | 'all', string> = {
  all: '全部列',
  quote: '基础报价',
  flow: '资金量能',
  valuation: '财务估值',
  signal: '技术信号',
  forward_return: '事后回验',
  custom: '自定义',
};

/**
 * 严格区分真实 0.00% 与停牌/未满 N 日/缺失（null/undefined 渲染 — 并带原因提示，绝不填 0%）
 */
export function formatQuotePctCell(
  value: number | null | undefined,
  reason?: string | null,
  options?: { upColor?: string; downColor?: string; digits?: number }
): React.ReactNode {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return (
      <span
        className="mono num"
        title={reason || '暂无有效数据'}
        style={{ color: 'var(--text-muted)', cursor: reason ? 'help' : undefined }}
      >
        —
      </span>
    );
  }
  const digits = options?.digits ?? 2;
  const upCol = options?.upColor ?? 'var(--crimson)';
  const downCol = options?.downColor ?? 'var(--emerald)';
  const color = value > 0 ? upCol : value < 0 ? downCol : 'var(--text-secondary)';
  const prefix = value > 0 ? '+' : '';
  return (
    <span className="mono num" style={{ color, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
      {prefix}
      {value.toFixed(digits)}%
    </span>
  );
}

/**
 * 严格区分真实 0 与缺失（null/undefined -> —）
 */
export function formatQuoteNumCell(
  value: number | null | undefined,
  digits = 2,
  suffix = '',
  reason?: string | null
): React.ReactNode {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return (
      <span
        className="mono num"
        title={reason || '暂无有效数据'}
        style={{ color: 'var(--text-muted)', cursor: reason ? 'help' : undefined }}
      >
        —
      </span>
    );
  }
  return (
    <span className="mono num" style={{ fontVariantNumeric: 'tabular-nums' }}>
      {value.toFixed(digits)}
      {suffix}
    </span>
  );
}

/**
 * 行级报价时点与四类诚实口径单元格（直接报价 / 分时末点 / 上次收盘 / 时点未知）
 * 严格使用来源真实 quoteTime / quoteDate，绝不拿看板刷新时间 fetchedAt 冒充。
 */
export function formatQuoteProvenanceCell(
  provenanceInput: WatchlistQuoteProvenance | null | undefined,
  options?: { isReplaying?: boolean; asOfDate?: string | null; compact?: boolean; showSource?: boolean }
): React.ReactNode {
  if (options?.isReplaying) {
    return (
      <span
        className="mono"
        title={`历史回溯态（截至 ${options.asOfDate || '历史截面'}），已隐藏实时报价时点`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          fontSize: options.compact ? 10 : 11,
          padding: '1px 6px',
          borderRadius: 4,
          background: 'var(--amber-soft)',
          color: 'var(--amber)',
          border: '1px solid color-mix(in srgb, var(--amber) 35%, transparent)',
          whiteSpace: 'nowrap',
        }}
      >
        <Clock size={10} />
        历史截面 {options.asOfDate || ''}
      </span>
    );
  }

  const prov = normalizeQuoteProvenance(provenanceInput);
  const timeText = formatAuthenticQuoteTime(prov, { compact: options?.compact });

  const palette =
    prov.timeKind === 'direct_quote'
      ? {
          bg: 'var(--emerald-soft)',
          fg: 'var(--emerald)',
          border: 'color-mix(in srgb, var(--emerald) 32%, transparent)',
          dashed: false,
        }
      : prov.timeKind === 'intraday_last'
      ? {
          bg: 'var(--amber-soft)',
          fg: 'var(--amber)',
          border: 'color-mix(in srgb, var(--amber) 38%, transparent)',
          dashed: false,
        }
      : prov.timeKind === 'prev_close'
      ? {
          bg: 'var(--navy-soft)',
          fg: 'var(--navy)',
          border: 'color-mix(in srgb, var(--navy) 28%, transparent)',
          dashed: false,
        }
      : {
          bg: 'var(--bg-soft)',
          fg: 'var(--text-muted)',
          border: 'var(--border-strong)',
          dashed: true,
        };

  const tooltipLines = [
    `口径：${prov.timeKindLabel}`,
    `报价时点：${prov.quoteTime || (prov.quoteDate ? `${prov.quoteDate}（交易日）` : '时点未知（上游未提供逐股时间戳，未以看板刷新时间冒充）')}`,
    `数据来源：${prov.priceSourceLabel}${prov.priceSource && prov.priceSource !== prov.priceSourceLabel ? ` (${prov.priceSource})` : ''}`,
    prov.quoteTimezone ? `时区：${prov.quoteTimezone}` : '',
    prov.fallbackChain.length > 0 ? `回退链路：${prov.fallbackChain.join(' → ')}` : '',
    prov.note ? `说明：${prov.note}` : '',
  ].filter(Boolean);

  return (
    <span
      title={tooltipLines.join('\n')}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        flexWrap: 'nowrap',
        whiteSpace: 'nowrap',
        verticalAlign: 'middle',
      }}
    >
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3,
          fontSize: options?.compact ? 10 : 10.5,
          fontWeight: 700,
          lineHeight: 1.35,
          padding: options?.compact ? '0px 5px' : '1px 6px',
          borderRadius: 4,
          background: palette.bg,
          color: palette.fg,
          border: `1px ${palette.dashed ? 'dashed' : 'solid'} ${palette.border}`,
        }}
      >
        {prov.timeKindLabel}
      </span>
      <span
        className="mono num"
        style={{
          fontSize: options?.compact ? 10.5 : 11,
          color: prov.timeKind === 'time_unknown' ? 'var(--text-muted)' : 'var(--text-secondary)',
          fontStyle: prov.timeKind === 'time_unknown' ? 'italic' : 'normal',
        }}
      >
        {timeText}
      </span>
      {options?.showSource && prov.priceSourceLabel && (
        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>· {prov.priceSourceLabel}</span>
      )}
    </span>
  );
}

/**
 * 轻量本地行情仓覆盖状态徽标（齐备 / 缺口N天 / 日历待核 / 补数中 / 未入库）
 */
export function formatLocalCoverageCell(
  coverage: LocalCoverageItem | null | undefined,
  options?: { isReplaying?: boolean; loading?: boolean; compact?: boolean }
): React.ReactNode {
  if (options?.isReplaying) {
    return (
      <span
        className="mono"
        title="历史回溯态下实时本地仓覆盖检测与定点补数已隐藏"
        style={{ fontSize: 11, color: 'var(--text-muted)' }}
      >
        —
      </span>
    );
  }
  if (!coverage) {
    return (
      <span
        className="mono"
        title={options?.loading ? '正在查询本地行情仓覆盖状态…' : '暂未获取到本地覆盖状态'}
        style={{ fontSize: options?.compact ? 10 : 11, color: 'var(--text-muted)' }}
      >
        {options?.loading ? '检测中…' : '—'}
      </span>
    );
  }

  const isQueued = coverage.activeJobStatus === 'queued';
  const isRepairing = coverage.status === 'repairing' || isQueued || coverage.activeJobStatus === 'running';

  let label = '未入库';
  let bg = 'var(--bg-soft)';
  let fg = 'var(--text-muted)';
  let border = 'var(--border-strong)';

  if (isRepairing) {
    label = isQueued ? '排队补数' : '补数中';
    bg = isQueued ? 'var(--amber-soft)' : 'var(--navy-soft)';
    fg = isQueued ? 'var(--amber)' : 'var(--navy)';
    border = isQueued
      ? 'color-mix(in srgb, var(--amber) 36%, transparent)'
      : 'color-mix(in srgb, var(--navy) 32%, transparent)';
  } else if (coverage.status === 'complete' && coverage.integrityVerified === true) {
    label = '齐备';
    bg = 'var(--emerald-soft)';
    fg = 'var(--emerald)';
    border = 'color-mix(in srgb, var(--emerald) 32%, transparent)';
  } else if (coverage.status === 'complete') {
    label = '末日已更新';
  } else if (coverage.status === 'gap') {
    label = coverage.gapDays > 0 ? `缺口${coverage.gapDays}天` : '有缺口';
    bg = 'var(--amber-soft)';
    fg = 'var(--amber)';
    border = 'color-mix(in srgb, var(--amber) 40%, transparent)';
  } else if (coverage.status === 'calendar_uncertain' || coverage.calendarUncertain) {
    label = '日历待核';
    bg = 'color-mix(in srgb, var(--violet) 12%, transparent)';
    fg = 'var(--violet)';
    border = 'color-mix(in srgb, var(--violet) 32%, transparent)';
  }

  const tips = [
    `本地仓状态：${label}`,
    coverage.minDate && coverage.maxDate
      ? `本地覆盖：${coverage.minDate} ~ ${coverage.maxDate}（${coverage.rowCount} 条）`
      : '本地覆盖：暂无日线记录',
    coverage.missingStart && coverage.missingEnd
      ? `缺口区间：${coverage.missingStart} ~ ${coverage.missingEnd}（约 ${coverage.gapDays} 个交易日）`
      : '',
    coverage.calendarReason ? `日历说明：${coverage.calendarReason}` : '',
    coverage.capability?.supported
      ? `可定点补数通道：${coverage.capability.channel || '已就绪'}`
      : coverage.capability?.reason
      ? `补数门控：${coverage.capability.reason}`
      : '',
  ].filter(Boolean);

  return (
    <span
      title={tips.join('\n')}
      className="mono"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        fontSize: options?.compact ? 10 : 10.5,
        fontWeight: 700,
        lineHeight: 1.35,
        padding: options?.compact ? '0px 5px' : '1px 6px',
        borderRadius: 4,
        background: bg,
        color: fg,
        border: `1px solid ${border}`,
        whiteSpace: 'nowrap',
      }}
    >
      {isRepairing && (isQueued ? <Clock size={10} /> : <Loader2 size={10} className="spin" />)}
      <span>{label}</span>
    </span>
  );
}

function loadStoredTableConfig(tableId: string): StoredTableConfig | null {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${tableId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      activeTemplateId: typeof parsed.activeTemplateId === 'string' ? parsed.activeTemplateId : 'default',
      customTemplates: Array.isArray(parsed.customTemplates) ? parsed.customTemplates : [],
      columns: Array.isArray(parsed.columns) ? parsed.columns : [],
      columnWidths: parsed.columnWidths && typeof parsed.columnWidths === 'object' ? parsed.columnWidths : {},
      fontSize: typeof parsed.fontSize === 'number' && parsed.fontSize >= 11 && parsed.fontSize <= 16 ? parsed.fontSize : 13,
      sortKey: typeof parsed.sortKey === 'string' ? parsed.sortKey : null,
      sortDir: parsed.sortDir === 'asc' || parsed.sortDir === 'desc' ? parsed.sortDir : null,
      knownExtraKeys: Array.isArray(parsed.knownExtraKeys) ? parsed.knownExtraKeys : [],
      knownColumnKeys: Array.isArray(parsed.knownColumnKeys) ? parsed.knownColumnKeys : [],
    };
  } catch {
    return null;
  }
}

function saveStoredTableConfig(tableId: string, config: StoredTableConfig) {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${tableId}`, JSON.stringify(config));
  } catch {
    // ignore storage quota
  }
}

export function CustomizableQuoteTable<T = Record<string, any>>({
  tableId,
  rows,
  rowKey,
  columns,
  extraColumns = [],
  builtinTemplates = [],
  defaultTemplateId,
  stickyColumnKey,
  selectable = false,
  selectedKeys,
  onToggleSelectKey,
  onToggleSelectAll,
  getHoverStock,
  getRowProvenance,
  getRowLocalCoverage,
  provenanceReplayAsOf = null,
  isReplaying = false,
  onRowClick,
  onTemplatesChange,
  toolbarLeft,
  toolbarRight,
  emptyText = '暂无匹配数据',
  maxHeight,
}: CustomizableQuoteTableProps<T>) {
  const allColumns = useMemo(() => {
    const map = new Map<string, QuoteColumnDef<T>>();
    for (const c of columns) map.set(c.key, c);
    if (getRowProvenance && !map.has('quoteProvenance')) {
      map.set('quoteProvenance', {
        key: 'quoteProvenance',
        label: '时点/口径',
        category: 'quote',
        align: 'left',
        minWidth: 162,
        defaultVisible: true,
        sortable: false,
        tooltip: '行级真实报价时点与四类诚实口径（直接报价/分时末点/上次收盘/时点未知，绝不以看板刷新时间冒充）',
        render: (row) =>
          formatQuoteProvenanceCell(getRowProvenance(row), {
            isReplaying,
            asOfDate: provenanceReplayAsOf,
          }),
      });
    }
    if (getRowLocalCoverage && !map.has('localCoverage')) {
      map.set('localCoverage', {
        key: 'localCoverage',
        label: '本地覆盖',
        category: 'quote',
        align: 'center',
        minWidth: 92,
        defaultVisible: true,
        sortable: false,
        tooltip: '本地行情仓历史数据覆盖状态（齐备/缺口N天/日历待核/补数中/未入库）',
        render: (row) =>
          formatLocalCoverageCell(getRowLocalCoverage(row), {
            isReplaying,
          }),
      });
    }
    for (const c of extraColumns) map.set(c.key, c);
    return Array.from(map.values());
  }, [columns, extraColumns, getRowProvenance, getRowLocalCoverage, isReplaying, provenanceReplayAsOf]);

  const colMap = useMemo(() => new Map(allColumns.map((c) => [c.key, c])), [allColumns]);
  const defaultVisibleKeys = useMemo(
    () => allColumns.filter((c) => c.defaultVisible !== false).map((c) => c.key),
    [allColumns]
  );

  const effectiveBuiltinTemplates = useMemo<QuoteTableTemplate[]>(() => {
    if (builtinTemplates.length > 0) return builtinTemplates;
    return [
      {
        id: 'default',
        name: '默认看盘',
        columns: defaultVisibleKeys,
        fontSize: 13,
        sortKey: null,
        sortDir: null,
      },
    ];
  }, [builtinTemplates, defaultVisibleKeys]);

  const [config, setConfig] = useState<StoredTableConfig>(() => {
    const stored = loadStoredTableConfig(tableId);
    if (stored && stored.columns.length > 0) {
      return stored;
    }
    const initTpl =
      effectiveBuiltinTemplates.find((t) => t.id === defaultTemplateId) ||
      effectiveBuiltinTemplates[0];
    return {
      activeTemplateId: initTpl?.id || 'default',
      customTemplates: [],
      columns: initTpl?.columns?.length ? initTpl.columns : defaultVisibleKeys,
      columnWidths: initTpl?.columnWidths ? { ...initTpl.columnWidths } : {},
      fontSize: initTpl?.fontSize ?? 13,
      sortKey: initTpl?.sortKey ?? null,
      sortDir: initTpl?.sortDir ?? null,
      knownExtraKeys: extraColumns.map((c) => c.key),
      knownColumnKeys: allColumns.map((c) => c.key),
    };
  });

  // Reveal newly introduced Phase 2 default-visible columns (e.g. quoteProvenance / localCoverage) once for existing stored configs
  useEffect(() => {
    const currentKeys = allColumns.map((c) => c.key);
    if (currentKeys.length === 0) return;
    setConfig((prev) => {
      const known = new Set(prev.knownColumnKeys || []);
      const newlyIntroduced = allColumns.filter(
        (c) =>
          c.defaultVisible !== false &&
          (c.key === 'quoteProvenance' || c.key === 'localCoverage') &&
          !known.has(c.key) &&
          !prev.columns.includes(c.key)
      );
      if (newlyIntroduced.length === 0 && currentKeys.every((k) => known.has(k))) return prev;
      const nextCols = [...prev.columns];
      if (newlyIntroduced.length > 0) {
        const pctIdx = nextCols.indexOf('pct');
        const insertAt = pctIdx >= 0 ? pctIdx + 1 : Math.min(2, nextCols.length);
        nextCols.splice(insertAt, 0, ...newlyIntroduced.map((c) => c.key));
      }
      const next: StoredTableConfig = {
        ...prev,
        columns: nextCols,
        knownColumnKeys: Array.from(new Set([...known, ...currentKeys])),
      };
      saveStoredTableConfig(tableId, next);
      return next;
    });
  }, [allColumns, tableId]);

  // Dynamically reveal newly mounted extraColumns (e.g. forward-return columns in replay mode) if unseen before
  useEffect(() => {
    const extraKeys = extraColumns.map((c) => c.key);
    if (extraKeys.length === 0) return;
    setConfig((prev) => {
      const known = new Set(prev.knownExtraKeys || []);
      const newlyAdded = extraColumns.filter((c) => c.defaultVisible !== false && !known.has(c.key) && !prev.columns.includes(c.key));
      if (newlyAdded.length === 0 && extraKeys.every((k) => known.has(k))) return prev;
      const next: StoredTableConfig = {
        ...prev,
        columns: [...prev.columns, ...newlyAdded.map((c) => c.key)],
        knownExtraKeys: Array.from(new Set([...known, ...extraKeys])),
      };
      saveStoredTableConfig(tableId, next);
      return next;
    });
  }, [extraColumns, tableId]);

  const updateConfig = (updater: (prev: StoredTableConfig) => StoredTableConfig) => {
    setConfig((prev) => {
      const next = updater(prev);
      saveStoredTableConfig(tableId, next);
      return next;
    });
  };

  const allTemplates = useMemo(
    () => [...effectiveBuiltinTemplates, ...config.customTemplates],
    [effectiveBuiltinTemplates, config.customTemplates]
  );

  useEffect(() => {
    onTemplatesChange?.(allTemplates, config.activeTemplateId);
  }, [allTemplates, config.activeTemplateId, onTemplatesChange]);

  const visibleColumns = useMemo(() => {
    const out: QuoteColumnDef<T>[] = [];
    for (const k of config.columns) {
      const def = colMap.get(k);
      if (def) out.push(def);
    }
    return out.length > 0 ? out : allColumns.filter((c) => c.defaultVisible !== false);
  }, [config.columns, colMap, allColumns]);

  const effectiveStickyKey = useMemo(() => {
    if (stickyColumnKey && visibleColumns.some((c) => c.key === stickyColumnKey)) return stickyColumnKey;
    return visibleColumns[0]?.key || '';
  }, [stickyColumnKey, visibleColumns]);

  const sortedRows = useMemo(() => {
    if (!config.sortKey || !config.sortDir) return rows;
    const col = colMap.get(config.sortKey);
    if (!col || !col.sortable || !col.sortValue) return rows;
    const dir = config.sortDir === 'asc' ? 1 : -1;
    const getVal = col.sortValue;
    return [...rows].sort((a, b) => {
      const va = getVal(a);
      const vb = getVal(b);
      const aMissing = va === null || va === undefined || (typeof va === 'number' && !Number.isFinite(va));
      const bMissing = vb === null || vb === undefined || (typeof vb === 'number' && !Number.isFinite(vb));
      if (aMissing && bMissing) return 0;
      if (aMissing) return 1; // Always push missing/null to bottom
      if (bMissing) return -1;
      if (typeof va === 'number' && typeof vb === 'number') {
        return (va - vb) * dir;
      }
      return String(va).localeCompare(String(vb), 'zh-CN') * dir;
    });
  }, [rows, config.sortKey, config.sortDir, colMap]);

  const handleHeaderSort = (col: QuoteColumnDef<T>) => {
    if (!col.sortable || !col.sortValue) return;
    updateConfig((prev) => {
      if (prev.sortKey !== col.key) {
        return { ...prev, sortKey: col.key, sortDir: 'desc' };
      }
      if (prev.sortDir === 'desc') {
        return { ...prev, sortDir: 'asc' };
      }
      return { ...prev, sortKey: null, sortDir: null };
    });
  };

  const applyTemplate = (tpl: QuoteTableTemplate) => {
    const validCols = tpl.columns.filter((k) => colMap.has(k));
    updateConfig((prev) => ({
      ...prev,
      activeTemplateId: tpl.id,
      columns: validCols.length > 0 ? validCols : defaultVisibleKeys,
      columnWidths: tpl.columnWidths ? { ...tpl.columnWidths } : prev.columnWidths,
      fontSize: tpl.fontSize ?? prev.fontSize,
      sortKey: tpl.sortKey !== undefined ? tpl.sortKey : prev.sortKey,
      sortDir: tpl.sortDir !== undefined ? tpl.sortDir : prev.sortDir,
    }));
  };

  // Header Customization Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [catFilter, setCatFilter] = useState<QuoteColumnDef['category'] | 'all'>('all');
  const [colSearch, setColSearch] = useState('');
  const [newTplName, setNewTplName] = useState('');

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [modalOpen]);

  const orderedModalColumns = useMemo(() => {
    const selected = config.columns.map((k) => colMap.get(k)).filter(Boolean) as QuoteColumnDef<T>[];
    const selectedSet = new Set(config.columns);
    const unselected = allColumns.filter((c) => !selectedSet.has(c.key));
    const combined = [...selected, ...unselected];
    const q = colSearch.trim().toLowerCase();
    return combined.filter((c) => {
      if (catFilter !== 'all' && c.category !== catFilter) return false;
      if (q && !c.label.toLowerCase().includes(q) && !c.key.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [config.columns, colMap, allColumns, catFilter, colSearch]);

  const toggleColumn = (key: string) => {
    updateConfig((prev) => {
      const exists = prev.columns.includes(key);
      if (exists && prev.columns.length <= 1) return prev; // Keep at least 1 visible column
      const nextCols = exists ? prev.columns.filter((k) => k !== key) : [...prev.columns, key];
      return { ...prev, columns: nextCols, activeTemplateId: 'custom_dirty' };
    });
  };

  const moveColumn = (key: string, delta: -1 | 1) => {
    updateConfig((prev) => {
      const idx = prev.columns.indexOf(key);
      if (idx < 0) return prev;
      const target = idx + delta;
      if (target < 0 || target >= prev.columns.length) return prev;
      const copy = [...prev.columns];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return { ...prev, columns: copy, activeTemplateId: 'custom_dirty' };
    });
  };

  const handleSaveTemplate = () => {
    const name = newTplName.trim();
    if (!name) return;
    const id = `tpl-${Date.now()}`;
    const tpl: QuoteTableTemplate = {
      id,
      name,
      columns: [...config.columns],
      columnWidths: { ...config.columnWidths },
      fontSize: config.fontSize,
      sortKey: config.sortKey,
      sortDir: config.sortDir,
      updatedAt: new Date().toISOString(),
    };
    updateConfig((prev) => ({
      ...prev,
      activeTemplateId: id,
      customTemplates: [...prev.customTemplates, tpl],
    }));
    setNewTplName('');
  };

  const handleDeleteTemplate = (tplId: string) => {
    updateConfig((prev) => ({
      ...prev,
      activeTemplateId: prev.activeTemplateId === tplId ? effectiveBuiltinTemplates[0]?.id || 'default' : prev.activeTemplateId,
      customTemplates: prev.customTemplates.filter((t) => t.id !== tplId),
    }));
  };

  const handleResetDefault = () => {
    const baseTpl =
      effectiveBuiltinTemplates.find((t) => t.id === defaultTemplateId) ||
      effectiveBuiltinTemplates[0];
    updateConfig((prev) => ({
      ...prev,
      activeTemplateId: baseTpl?.id || 'default',
      columns: baseTpl?.columns?.length ? [...baseTpl.columns] : [...defaultVisibleKeys],
      columnWidths: baseTpl?.columnWidths ? { ...baseTpl.columnWidths } : {},
      fontSize: baseTpl?.fontSize ?? 13,
      sortKey: baseTpl?.sortKey ?? null,
      sortDir: baseTpl?.sortDir ?? null,
    }));
  };

  const allRowKeys = useMemo(() => sortedRows.map(rowKey), [sortedRows, rowKey]);
  const allSelected = selectable && allRowKeys.length > 0 && allRowKeys.every((k) => selectedKeys?.has(k));

  const cellPadY = config.fontSize <= 12 ? 6 : config.fontSize >= 15 ? 10 : 8;
  const stickyLeftOffset = selectable ? 34 : 0;
  const totalColSpan = visibleColumns.length + (selectable ? 1 : 0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const estimatedRowHeight = cellPadY * 2 + Math.max(22, Math.round(config.fontSize * 1.65));
  const shouldVirtualize = sortedRows.length > 60;
  const effectiveMaxHeight = maxHeight ?? (shouldVirtualize ? 640 : undefined);
  const virtualWin = useVirtualWindow({
    itemCount: sortedRows.length,
    itemHeight: estimatedRowHeight,
    overscan: 8,
    threshold: 60,
    scrollRef: scrollContainerRef,
    defaultViewportHeight: typeof effectiveMaxHeight === 'number' ? effectiveMaxHeight : 640,
    headerOffset: 38,
  });
  const displayRows = virtualWin.isVirtualized
    ? sortedRows.slice(virtualWin.startIndex, virtualWin.endIndex)
    : sortedRows;

  return (
    <div className="cockpit-sheet" style={{ width: '100%', minWidth: 0, overflow: 'hidden' }}>
      {/* Table Top Toolbar */}
      <div
        style={{
          padding: '7px 12px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--bg-sidebar)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          {toolbarLeft}
          <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
            共 {sortedRows.length} 行 · {visibleColumns.length} 列
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {toolbarRight}
          <select
            className="select"
            aria-label="表格列模板"
            value={allTemplates.some((t) => t.id === config.activeTemplateId) ? config.activeTemplateId : ''}
            onChange={(e) => {
              const hit = allTemplates.find((t) => t.id === e.target.value);
              if (hit) applyTemplate(hit);
            }}
            style={{ width: 'auto', height: 26, fontSize: 11.5, padding: '0 8px' }}
          >
            {!allTemplates.some((t) => t.id === config.activeTemplateId) && (
              <option value="" disabled>
                当前已自定义调整
              </option>
            )}
            {effectiveBuiltinTemplates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                预设 · {tpl.name}
              </option>
            ))}
            {config.customTemplates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                模板 · {tpl.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="cockpit-util-btn"
            style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
            onClick={() => setModalOpen(true)}
            title="定制可见列、列序、列宽、字号与保存命名模板"
          >
            <SlidersHorizontal size={12} /> 定制表头
          </button>
        </div>
      </div>

      {/* Table-internal horizontal + virtualized vertical scroll container (never overflows outer page) */}
      <div
        ref={scrollContainerRef}
        style={{
          width: '100%',
          overflowX: 'auto',
          overflowY: effectiveMaxHeight ? 'auto' : 'visible',
          maxHeight: effectiveMaxHeight ?? undefined,
        }}
      >
        <table
          className="cockpit-table"
          style={{
            width: 'max-content',
            minWidth: '100%',
            borderCollapse: 'separate',
            borderSpacing: 0,
            fontSize: `${config.fontSize}px`,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          <thead>
            <tr>
              {selectable && (
                <th
                  style={{
                    width: 34,
                    minWidth: 34,
                    maxWidth: 34,
                    textAlign: 'center',
                    padding: `${cellPadY}px 6px`,
                    position: 'sticky',
                    top: 0,
                    left: 0,
                    zIndex: 'var(--z-sticky)' as unknown as number,
                    background: 'var(--bg-sidebar)',
                    borderBottom: '1px solid var(--border-strong)',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={() => onToggleSelectAll?.(allRowKeys)}
                    aria-label="全选当前列表"
                  />
                </th>
              )}
              {visibleColumns.map((col) => {
                const isSticky = col.key === effectiveStickyKey;
                const isSorted = config.sortKey === col.key;
                const w = config.columnWidths[col.key] ?? col.width;
                const minW = col.minWidth ?? w ?? (isSticky ? 170 : 88);
                return (
                  <th
                    key={col.key}
                    onClick={() => handleHeaderSort(col)}
                    title={col.tooltip || (col.sortable ? '点击切换排序：降序 → 升序 → 默认' : undefined)}
                    style={{
                      textAlign: col.align ?? (col.category === 'quote' || col.category === 'flow' || col.category === 'valuation' || col.category === 'forward_return' ? 'right' : 'left'),
                      width: w ? `${w}px` : undefined,
                      minWidth: `${minW}px`,
                      padding: `${cellPadY}px 10px`,
                      whiteSpace: 'nowrap',
                      cursor: col.sortable ? 'pointer' : 'default',
                      userSelect: 'none',
                      borderBottom: '1px solid var(--border-strong)',
                      background: 'var(--bg-sidebar)',
                      ...(isSticky
                        ? {
                            position: 'sticky',
                            top: 0,
                            left: stickyLeftOffset,
                            zIndex: 9,
                            boxShadow: '2px 0 6px -2px rgba(0,0,0,0.08)',
                          }
                        : {
                            position: 'sticky',
                            top: effectiveMaxHeight ? 0 : undefined,
                            zIndex: effectiveMaxHeight ? 4 : undefined,
                          }),
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        justifyContent: col.align === 'right' ? 'flex-end' : col.align === 'center' ? 'center' : 'flex-start',
                      }}
                    >
                      <span>{col.label}</span>
                      {col.sortable && (
                        <span style={{ display: 'inline-flex', color: isSorted ? 'var(--navy)' : 'var(--text-muted)', opacity: isSorted ? 1 : 0.6 }}>
                          {isSorted && config.sortDir === 'desc' ? (
                            <ArrowDown size={11} />
                          ) : isSorted && config.sortDir === 'asc' ? (
                            <ArrowUp size={11} />
                          ) : (
                            <ArrowUpDown size={11} />
                          )}
                        </span>
                      )}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {sortedRows.length === 0 ? (
              <tr>
                <td
                  colSpan={totalColSpan}
                  style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}
                >
                  {emptyText}
                </td>
              </tr>
            ) : (
              <>
                <VirtualTableSpacerRow colSpan={totalColSpan} height={virtualWin.topPadding} />
                {displayRows.map((row) => {
                  const k = rowKey(row);
                  const checked = Boolean(selectedKeys?.has(k));
                  const hoverMeta = getHoverStock ? getHoverStock(row) : null;
                  return (
                    <tr
                      key={k}
                      onClick={onRowClick ? () => onRowClick(row) : undefined}
                      style={{
                        cursor: onRowClick ? 'pointer' : undefined,
                        background: checked ? 'var(--navy-soft)' : undefined,
                      }}
                    >
                      {selectable && (
                        <td
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            width: 34,
                            minWidth: 34,
                            maxWidth: 34,
                            textAlign: 'center',
                            padding: `${cellPadY}px 6px`,
                            position: 'sticky',
                            left: 0,
                            zIndex: 3,
                            background: checked ? 'var(--bg-hover)' : 'var(--bg-elev)',
                            borderBottom: '1px solid var(--border)',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => onToggleSelectKey?.(k)}
                            aria-label={`选择行 ${k}`}
                          />
                        </td>
                      )}
                      {visibleColumns.map((col) => {
                        const isSticky = col.key === effectiveStickyKey;
                        const w = config.columnWidths[col.key] ?? col.width;
                        const minW = col.minWidth ?? w ?? (isSticky ? 170 : 88);
                        const align =
                          col.align ??
                          (col.category === 'quote' || col.category === 'flow' || col.category === 'valuation' || col.category === 'forward_return'
                            ? 'right'
                            : 'left');
                        const rendered = col.render(row);
                        const content =
                          isSticky && hoverMeta?.secid ? (
                            <StockHoverTrigger
                              secid={hoverMeta.secid}
                              code={hoverMeta.code}
                              name={hoverMeta.name}
                              market={hoverMeta.market}
                              price={hoverMeta.price}
                              changePct={hoverMeta.changePct}
                            >
                              {rendered}
                            </StockHoverTrigger>
                          ) : (
                            rendered
                          );
                        return (
                          <td
                            key={col.key}
                            style={{
                              textAlign: align,
                              width: w ? `${w}px` : undefined,
                              minWidth: `${minW}px`,
                              padding: `${cellPadY}px 10px`,
                              whiteSpace: 'nowrap',
                              borderBottom: '1px solid var(--border)',
                              fontVariantNumeric: 'tabular-nums',
                              ...(isSticky
                                ? {
                                    position: 'sticky',
                                    left: stickyLeftOffset,
                                    zIndex: 2,
                                    background: checked ? 'var(--bg-hover)' : 'var(--bg-elev)',
                                    boxShadow: '2px 0 6px -2px rgba(0,0,0,0.08)',
                                  }
                                : {}),
                            }}
                          >
                            {content}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                <VirtualTableSpacerRow colSpan={totalColSpan} height={virtualWin.bottomPadding} />
              </>
            )}
          </tbody>
        </table>
      </div>

      {/* Header Customization & Template Modal */}
      {modalOpen && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 'var(--z-modal)' as unknown as number }}
          onClick={() => setModalOpen(false)}
        >
          <div
            className="modal-box"
            style={{ maxWidth: 680, maxHeight: '88vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Columns3 size={16} color="var(--navy)" />
                <strong style={{ fontSize: 15 }}>定制表头、字号与命名模板</strong>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setModalOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Templates Section */}
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-soft)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 12.5 }}>命名模板（点击一键切换）</strong>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      className="input"
                      style={{ height: 26, fontSize: 12, width: 160, padding: '2px 8px' }}
                      placeholder="新模板名称（如 盯资金）"
                      value={newTplName}
                      onChange={(e) => setNewTplName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleSaveTemplate();
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      style={{ height: 26, fontSize: 11.5 }}
                      disabled={!newTplName.trim()}
                      onClick={handleSaveTemplate}
                    >
                      <Plus size={12} /> 存为模板
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {allTemplates.map((tpl) => {
                    const isCustom = config.customTemplates.some((c) => c.id === tpl.id);
                    const active = config.activeTemplateId === tpl.id;
                    return (
                      <div
                        key={tpl.id}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          borderRadius: 6,
                          border: `1px solid ${active ? 'var(--navy)' : 'var(--border-strong)'}`,
                          background: active ? 'var(--navy-soft)' : 'var(--bg-elev)',
                          overflow: 'hidden',
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => applyTemplate(tpl)}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            padding: '4px 9px',
                            fontSize: 12,
                            fontWeight: active ? 700 : 500,
                            color: active ? 'var(--navy)' : 'var(--text)',
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          {active && <Check size={11} />}
                          {tpl.name}
                        </button>
                        {isCustom && (
                          <button
                            type="button"
                            onClick={() => handleDeleteTemplate(tpl.id)}
                            title="删除该自定义模板"
                            style={{
                              border: 'none',
                              borderLeft: '1px solid var(--border)',
                              background: 'transparent',
                              padding: '4px 6px',
                              color: 'var(--text-muted)',
                              cursor: 'pointer',
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Font Size & Default Sort Controls */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: 12,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                    <strong>表格字号</strong>
                    <span className="mono" style={{ color: 'var(--navy)', fontWeight: 700 }}>{config.fontSize}px</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="range"
                      min={11}
                      max={16}
                      step={1}
                      value={config.fontSize}
                      onChange={(e) =>
                        updateConfig((prev) => ({
                          ...prev,
                          fontSize: Number(e.target.value),
                          activeTemplateId: 'custom_dirty',
                        }))
                      }
                      style={{ flex: 1 }}
                    />
                    {[12, 13, 14].map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        className={`btn btn-sm ${config.fontSize === sz ? 'btn-primary' : 'btn-ghost'}`}
                        style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                        onClick={() => updateConfig((prev) => ({ ...prev, fontSize: sz, activeTemplateId: 'custom_dirty' }))}
                      >
                        {sz}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <strong style={{ fontSize: 12 }}>默认排序</strong>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <select
                      className="select"
                      style={{ flex: 1, height: 28, fontSize: 12, padding: '0 6px' }}
                      value={config.sortKey || ''}
                      onChange={(e) => {
                        const k = e.target.value || null;
                        updateConfig((prev) => ({
                          ...prev,
                          sortKey: k,
                          sortDir: k ? prev.sortDir || 'desc' : null,
                          activeTemplateId: 'custom_dirty',
                        }));
                      }}
                    >
                      <option value="">原始顺序（不排序）</option>
                      {allColumns
                        .filter((c) => c.sortable)
                        .map((c) => (
                          <option key={c.key} value={c.key}>
                            {c.label}
                          </option>
                        ))}
                    </select>
                    <select
                      className="select"
                      style={{ width: 84, height: 28, fontSize: 12, padding: '0 6px' }}
                      disabled={!config.sortKey}
                      value={config.sortDir || 'desc'}
                      onChange={(e) =>
                        updateConfig((prev) => ({
                          ...prev,
                          sortDir: e.target.value as 'asc' | 'desc',
                          activeTemplateId: 'custom_dirty',
                        }))
                      }
                    >
                      <option value="desc">降序</option>
                      <option value="asc">升序</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Category Filter + Column Search */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div className="seg-tabs" style={{ flexWrap: 'wrap' }}>
                  {(Object.keys(CATEGORY_LABELS) as (QuoteColumnDef['category'] | 'all')[]).map((cat) => {
                    if (cat !== 'all' && !allColumns.some((c) => c.category === cat)) return null;
                    return (
                      <button
                        key={cat}
                        type="button"
                        className={`seg-tab ${catFilter === cat ? 'active' : ''}`}
                        style={{ padding: '4px 8px', fontSize: 11.5 }}
                        onClick={() => setCatFilter(cat)}
                      >
                        {CATEGORY_LABELS[cat]}
                      </button>
                    );
                  })}
                </div>
                <div style={{ position: 'relative', width: 180 }}>
                  <Search size={12} color="var(--text-muted)" style={{ position: 'absolute', left: 8, top: 8, pointerEvents: 'none' }} />
                  <input
                    className="input"
                    style={{ height: 28, fontSize: 12, paddingLeft: 26 }}
                    placeholder="搜索列名..."
                    value={colSearch}
                    onChange={(e) => setColSearch(e.target.value)}
                  />
                </div>
              </div>

              {/* Column List with Toggle, Order & Width */}
              <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
                {orderedModalColumns.map((col) => {
                  const checked = config.columns.includes(col.key);
                  const orderIdx = config.columns.indexOf(col.key);
                  const widthVal = config.columnWidths[col.key] ?? col.width ?? '';
                  return (
                    <div
                      key={col.key}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '7px 10px',
                        borderBottom: '1px solid var(--border)',
                        background: checked ? 'var(--bg-elev)' : 'var(--bg-soft)',
                      }}
                    >
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', flex: 1, minWidth: 0 }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleColumn(col.key)}
                        />
                        <span style={{ fontWeight: checked ? 600 : 400, fontSize: 12.5, color: 'var(--text)' }}>
                          {col.label}
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {CATEGORY_LABELS[col.category]}
                        </span>
                      </label>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-muted)' }}>
                          宽
                          <input
                            type="number"
                            min={50}
                            max={420}
                            placeholder="自动"
                            value={widthVal}
                            onChange={(e) => {
                              const raw = e.target.value;
                              updateConfig((prev) => {
                                const nextWidths = { ...prev.columnWidths };
                                if (!raw) delete nextWidths[col.key];
                                else {
                                  const num = Number(raw);
                                  if (Number.isFinite(num) && num >= 50 && num <= 420) {
                                    nextWidths[col.key] = Math.round(num);
                                  }
                                }
                                return { ...prev, columnWidths: nextWidths, activeTemplateId: 'custom_dirty' };
                              });
                            }}
                            className="input mono"
                            style={{ width: 58, height: 24, fontSize: 11, padding: '0 4px', textAlign: 'right' }}
                          />
                        </label>

                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={!checked || orderIdx <= 0}
                          onClick={() => moveColumn(col.key, -1)}
                          title="左移一列"
                          style={{ height: 24, padding: '0 5px' }}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={!checked || orderIdx < 0 || orderIdx >= config.columns.length - 1}
                          onClick={() => moveColumn(col.key, 1)}
                          title="右移一列"
                          style={{ height: 24, padding: '0 5px' }}
                        >
                          <ArrowDown size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={handleResetDefault}>
                <RotateCcw size={12} /> 恢复默认配置
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setModalOpen(false)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
