import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Clock, RotateCcw, ShieldAlert } from 'lucide-react';
import { setClientReplayState, v4Api } from '../api-v4';
import { requireClientFeature } from '../config/entitlements';
import { useI18n } from '../i18n';
import type { ReplayModuleSupport, ReplayState } from '../types-v4';

interface InternalReplayState extends ReplayState {
  calendarUnavailable?: boolean;
  partialCalendar?: boolean;
}

const ReplayContext = createContext<InternalReplayState | null>(null);

const STRICT_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

function isValidCalendarDate(str: string | null): str is string {
  if (!str || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeDateStr(input: string | null | undefined): string | null {
  const raw = String(input || '').trim().replace(/\//g, '-');
  if (!raw) return null;
  const m = STRICT_ISO_DATETIME_RE.exec(raw);
  if (!m) return null;
  const [, datePart, hhStr, mmStr, ssStr, tzSign, tzHStr, tzMStr] = m;
  if (!isValidCalendarDate(datePart)) return null;
  if (hhStr !== undefined) {
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    const ss = ssStr !== undefined ? Number(ssStr) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
    if (tzSign !== undefined) {
      const tzH = Number(tzHStr);
      const tzM = Number(tzMStr);
      if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return null;
    }
  }
  return datePart;
}

function getLocalTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isWeekdayAndNotFuture(isoDate: string | null, todayIso: string): isoDate is string {
  if (!isValidCalendarDate(isoDate)) return false;
  if (isoDate > todayIso) return false;
  const [y, m, d] = isoDate.split('-').map((n) => Number(n));
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day !== 0 && day !== 6;
}

export const ReplayProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [asOfDate, setAsOfDate] = useState<string | null>(null);
  const [availableDates, setAvailableDates] = useState<string[]>([]);
  const [archivedPacketDates, setArchivedPacketDates] = useState<string[]>([]);
  const [loadingDates, setLoadingDates] = useState<boolean>(false);
  const [calendarUnavailable, setCalendarUnavailable] = useState<boolean>(false);
  const [partialCalendar, setPartialCalendar] = useState<boolean>(false);
  const mountedRef = React.useRef<boolean>(true);
  const refreshSeqRef = React.useRef<number>(0);
  const asOfDateRef = React.useRef<string | null>(asOfDate);
  asOfDateRef.current = asOfDate;
  const calendarUnavailableRef = React.useRef<boolean>(calendarUnavailable);
  calendarUnavailableRef.current = calendarUnavailable;
  const partialCalendarRef = React.useRef<boolean>(partialCalendar);
  partialCalendarRef.current = partialCalendar;

  useEffect(() => {
    setClientReplayState({ isReplaying: Boolean(asOfDate), asOfDate });
  }, [asOfDate]);

  const refreshReplayDates = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    setLoadingDates(true);
    try {
      const res = await v4Api.getReplayDates();
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      const today = getLocalTodayIso();
      const rawConfirmed = Array.isArray(res?.confirmedCalendarDates)
        ? res.confirmedCalendarDates
        : Array.isArray(res?.availableDates)
        ? res.availableDates
        : [];
      const avail = Array.from(
        new Set(
          rawConfirmed
            .map((d) => normalizeDateStr(String(d)))
            .filter((d): d is string => isWeekdayAndNotFuture(d, today))
        )
      ).sort();
      const availSet = new Set(avail);
      const archived = Array.isArray(res?.archivedPacketDates)
        ? Array.from(
            new Set(
              res.archivedPacketDates
                .map((d) => normalizeDateStr(d))
                .filter((d): d is string => isWeekdayAndNotFuture(d, today) && availSet.has(d))
            )
          ).sort()
        : [];

      const isDegraded = Boolean(
        !res ||
          res.ok === false ||
          res.degraded === true ||
          res.partialCalendar === true ||
          res.errorCode === 'CALENDAR_UNAVAILABLE' ||
          res.confirmedCalendarAvailable === false
      );
      if (isDegraded) {
        const isPartial = Boolean(res?.partialCalendar);
        calendarUnavailableRef.current = true;
        partialCalendarRef.current = isPartial;
        setCalendarUnavailable(true);
        setPartialCalendar(isPartial);
        if (res?.ok && isPartial && avail.length > 0) {
          setAvailableDates((prev) => (prev.length === 0 ? avail : prev));
          setArchivedPacketDates((prev) => (prev.length === 0 ? archived : prev));
        }
        // Preserve active asOfDate when trading calendar is temporarily unavailable or partial
        return;
      }
      if (avail.length === 0) {
        calendarUnavailableRef.current = true;
        partialCalendarRef.current = false;
        setCalendarUnavailable(true);
        setPartialCalendar(false);
        // Preserve active asOfDate instead of silently dropping replay to live mode
        return;
      }
      calendarUnavailableRef.current = false;
      partialCalendarRef.current = false;
      setCalendarUnavailable(false);
      setPartialCalendar(false);
      setAvailableDates(avail);
      setArchivedPacketDates(archived);
      setAsOfDate((prev) => {
        const next = prev && availSet.has(prev) ? prev : null;
        asOfDateRef.current = next;
        setClientReplayState({ isReplaying: Boolean(next), asOfDate: next });
        return next;
      });
    } catch {
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      calendarUnavailableRef.current = true;
      partialCalendarRef.current = false;
      setCalendarUnavailable(true);
      setPartialCalendar(false);
      // Preserve active asOfDate on transient calendar errors
    } finally {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setLoadingDates(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshReplayDates();
    const onWorkspaceSwitched = () => {
      asOfDateRef.current = null;
      calendarUnavailableRef.current = false;
      partialCalendarRef.current = false;
      setClientReplayState({ isReplaying: false, asOfDate: null });
      setAsOfDate(null);
      setCalendarUnavailable(false);
      setPartialCalendar(false);
      void refreshReplayDates();
    };
    window.addEventListener('srw:workspace-switched', onWorkspaceSwitched);
    return () => {
      mountedRef.current = false;
      refreshSeqRef.current += 1;
      window.removeEventListener('srw:workspace-switched', onWorkspaceSwitched);
    };
  }, [refreshReplayDates]);

  const setReplayDate = useCallback(
    (date: string | null) => {
      if (date === null || String(date).trim() === '') {
        asOfDateRef.current = null;
        setClientReplayState({ isReplaying: false, asOfDate: null });
        setAsOfDate(null);
        return;
      }
      if (!requireClientFeature('global_time_replay')) {
        return;
      }
      const norm = normalizeDateStr(date);
      const today = getLocalTodayIso();
      const safeAvail = availableDates.filter((d) => isWeekdayAndNotFuture(d, today));
      if (calendarUnavailableRef.current || safeAvail.length === 0) {
        // Calendar unavailable or not yet loaded: preserve active replay date instead of clearing to live mode
        setAsOfDate((prev) => prev);
        void refreshReplayDates();
        return;
      }
      if (!norm || !isWeekdayAndNotFuture(norm, today) || !safeAvail.includes(norm)) {
        setAsOfDate((prev) => (prev ? prev : null));
        return;
      }
      asOfDateRef.current = norm;
      setClientReplayState({ isReplaying: true, asOfDate: norm });
      setAsOfDate(norm);
      void refreshReplayDates();
    },
    [availableDates, refreshReplayDates]
  );

  const exitReplay = useCallback(() => {
    asOfDateRef.current = null;
    setClientReplayState({ isReplaying: false, asOfDate: null });
    setAsOfDate(null);
  }, []);

  const stepTradingDay = useCallback(
    (delta: -1 | 1) => {
      if (calendarUnavailableRef.current || partialCalendarRef.current) {
        return;
      }
      const enteringReplay = asOfDateRef.current === null && delta === -1;
      if ((enteringReplay || asOfDateRef.current !== null || delta === -1) && !requireClientFeature('global_time_replay')) {
        return;
      }
      setAsOfDate((cur) => {
        if (calendarUnavailableRef.current || partialCalendarRef.current) {
          return cur;
        }
        const today = getLocalTodayIso();
        const safeAvail = availableDates.filter((d) => isWeekdayAndNotFuture(d, today));
        if (safeAvail.length > 0) {
          let next: string | null = cur;
          if (!cur) {
            if (delta === 1) {
              next = null;
            } else {
              const last = safeAvail[safeAvail.length - 1];
              next = last >= today && safeAvail.length >= 2 ? safeAvail[safeAvail.length - 2] : last;
            }
          } else {
            const exactIdx = safeAvail.indexOf(cur);
            if (exactIdx >= 0) {
              const nextIdx = exactIdx + delta;
              if (nextIdx < 0) next = safeAvail[0];
              else if (nextIdx >= safeAvail.length) next = null;
              else next = safeAvail[nextIdx];
            } else if (delta === -1) {
              next = safeAvail[0];
              for (let i = safeAvail.length - 1; i >= 0; i--) {
                if (safeAvail[i] < cur) {
                  next = safeAvail[i];
                  break;
                }
              }
            } else {
              next = null;
              for (let i = 0; i < safeAvail.length; i++) {
                if (safeAvail[i] > cur) {
                  next = safeAvail[i];
                  break;
                }
              }
            }
          }
          asOfDateRef.current = next;
          setClientReplayState({ isReplaying: Boolean(next), asOfDate: next });
          return next;
        }

        // Do not fabricate unconfirmed weekday fallback dates when calendar is empty; preserve active replay date
        return cur;
      });
      if (enteringReplay) {
        void refreshReplayDates();
      }
    },
    [availableDates, refreshReplayDates]
  );

  const value = useMemo<InternalReplayState>(
    () => ({
      asOfDate,
      isReplaying: Boolean(asOfDate),
      availableDates,
      archivedPacketDates,
      loadingDates,
      calendarUnavailable,
      partialCalendar,
      setReplayDate,
      stepTradingDay,
      exitReplay,
    }),
    [asOfDate, availableDates, archivedPacketDates, loadingDates, calendarUnavailable, partialCalendar, setReplayDate, stepTradingDay, exitReplay]
  );

  return <ReplayContext.Provider value={value}>{children}</ReplayContext.Provider>;
};

export function useReplay(): InternalReplayState {
  const ctx = useContext(ReplayContext);
  if (!ctx) {
    return {
      asOfDate: null,
      isReplaying: false,
      availableDates: [],
      archivedPacketDates: [],
      loadingDates: false,
      calendarUnavailable: false,
      partialCalendar: false,
      setReplayDate: () => {},
      stepTradingDay: () => {},
      exitReplay: () => {},
    };
  }
  return ctx;
}

export const ReplayTopBanner: React.FC = () => {
  const {
    asOfDate,
    isReplaying,
    availableDates,
    archivedPacketDates,
    calendarUnavailable,
    partialCalendar,
    stepTradingDay,
    exitReplay,
  } = useReplay();
  const { t } = useI18n();

  if (!isReplaying || !asOfDate) return null;

  const hasPacket = availableDates.includes(asOfDate) && archivedPacketDates.includes(asOfDate);
  const calendarLocked = Boolean(calendarUnavailable || partialCalendar);

  return (
    <div
      className="replay-top-banner no-print"
      role="status"
      aria-live="polite"
    >
      <div className="replay-banner-left">
        <Clock size={13} style={{ flexShrink: 0 }} />
        <span className="replay-banner-text">
          {t(
            `◷ 历史回溯模式 · 截面日 ${asOfDate}（支持回溯的视图已锁定历史数据，纯实时模块已自动静默防串扰）`,
            `◷ Historical Replay · As-Of ${asOfDate} (Replay-ready views locked to snapshot; live-only feeds muted)`
          )}
        </span>
        {hasPacket && (
          <span className="replay-banner-chip">
            {t('含归档盘后包', 'Archived Packet')}
          </span>
        )}
        {calendarLocked && (
          <span
            className="replay-banner-chip"
            style={{ background: 'rgba(245, 158, 11, 0.2)', color: 'var(--amber)' }}
            title={t('交易日历服务暂时不可用，当前已锁定截面日期以免误回退至实时模式', 'Trading calendar unavailable; active replay date preserved')}
          >
            {t('日历暂不可用·已锁定截面', 'Calendar Unavailable · Locked')}
          </span>
        )}
      </div>
      <div className="replay-banner-actions">
        <button
          type="button"
          className="replay-banner-btn"
          disabled={calendarLocked}
          onClick={() => stepTradingDay(-1)}
          title={
            calendarLocked
              ? t('日历暂不可用，已锁定当前截面', 'Calendar unavailable; replay date locked')
              : t('切换至前一交易日', 'Previous trading day')
          }
        >
          <ChevronLeft size={12} />
          <span>{t('前一日', 'Prev')}</span>
        </button>
        <button
          type="button"
          className="replay-banner-btn"
          disabled={calendarLocked}
          onClick={() => stepTradingDay(1)}
          title={
            calendarLocked
              ? t('日历暂不可用，已锁定当前截面', 'Calendar unavailable; replay date locked')
              : t('切换至后一交易日', 'Next trading day')
          }
        >
          <span>{t('后一日', 'Next')}</span>
          <ChevronRight size={12} />
        </button>
        <button
          type="button"
          className="replay-banner-btn replay-banner-btn-exit"
          onClick={exitReplay}
          title={t('退出回溯，返回最新实时数据', 'Return to latest live market')}
        >
          <RotateCcw size={11} />
          <span>{t('返回最新', 'Exit Replay')}</span>
        </button>
      </div>
    </div>
  );
};

export interface ReplayMuteNoticeProps {
  moduleName?: string;
  reason?: string;
  supportLevel?: ReplayModuleSupport;
  className?: string;
  style?: React.CSSProperties;
}

export const ReplayMuteNotice: React.FC<ReplayMuteNoticeProps> = ({
  moduleName,
  reason,
  supportLevel = 'live_only_muted',
  className = '',
  style,
}) => {
  const { asOfDate, isReplaying, exitReplay } = useReplay();
  const { t } = useI18n();

  if (!isReplaying || !asOfDate) return null;

  const isArchived = supportLevel === 'archived_packet';
  const defaultReason = isArchived
    ? t(
        `${moduleName ? `${moduleName} ` : ''}正在展示 ${asOfDate} 归档数据包（部分盘中逐笔指标已静默）。`,
        `${moduleName ? `${moduleName} ` : ''}is showing the archived packet for ${asOfDate}.`
      )
    : t(
        `历史态已静默：${moduleName || '当前模块'}仅支持实时盘中数据，为防止当日行情串扰 ${asOfDate} 截面，已自动暂停实时展示。`,
        `Live-only feed muted: ${moduleName || 'this module'} does not mix current-day quotes into ${asOfDate} replay.`
      );

  return (
    <div
      className={`replay-mute-notice no-print ${isArchived ? 'replay-mute-archived' : ''} ${className}`.trim()}
      style={style}
      role="note"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <ShieldAlert size={14} style={{ flexShrink: 0 }} />
        <span style={{ fontSize: 12, lineHeight: 1.45 }}>{reason || defaultReason}</span>
      </div>
      <button
        type="button"
        className="btn btn-sm"
        style={{ padding: '2px 8px', fontSize: 11, flexShrink: 0 }}
        onClick={exitReplay}
      >
        {t('返回最新', 'Return Live')}
      </button>
    </div>
  );
};
