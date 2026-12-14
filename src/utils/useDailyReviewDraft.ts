import { useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import type { DailyReviewEntry, DailyWindowRule, EvidenceCheckResult, EvidenceRecord } from '../types';

type AlertRow = Pick<DailyReviewEntry['anchorChecks'][number], 'anchor' | 'preset' | 'evidence' | 'verdict'>;
type AlertEdits = Partial<Pick<AlertRow, 'preset' | 'evidence' | 'verdict'>>;
type AlertImport = { scope: string; rows: AlertRow[] };

function shanghaiTime(now = Date.now()) {
  return new Date(now + 8 * 3_600_000).toISOString().slice(0, 19) + '+08:00';
}

function isRow(value: unknown): value is AlertRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as AlertRow;
  return !!row.anchor && [row.anchor, row.preset, row.evidence, row.verdict].every(field => typeof field === 'string');
}

export function workspaceKey(input: string) {
  const value = input.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^(?:[a-z]:\/|\/\/)/i.test(value) ? value.toLowerCase() : value;
}

function findPreviousReview(date: string, reviews: DailyReviewEntry[]): DailyReviewEntry | undefined {
  return reviews.reduce<DailyReviewEntry | undefined>(
    (latest, item) => (item.date < date && (!latest || item.date > latest.date) ? item : latest),
    undefined,
  );
}

function buildPresetAnchorChecks(previous: DailyReviewEntry | undefined): AlertRow[] {
  return (previous?.nextAnchors || []).map((preset) => ({
    anchor: preset.slice(0, 36),
    preset,
    evidence: '',
    verdict: '待核',
  }));
}

function createDraft(date: string, reviews: DailyReviewEntry[]) {
  const previous = findPreviousReview(date, reviews);
  const openedAt = shanghaiTime();
  const cutoff = date <= openedAt.slice(0, 10) ? openedAt : `${date}T18:00:00+08:00`;
  const form = {
    date, headline: '', dataSource: '', evidenceCutoff: cutoff, macroNotes: '', marketFacts: '',
    intradayStructure: '', dualLineSplit: '', methodFailure: '无', applicationError: '无新增',
    behavioralReview: '', score: '5.5', scoreReason: '', marketState: '投机=；趋势成长=；防御=',
    nextAnchors: '① \n② \n③ ', gaps: '无新增数据缺口', syncMethodology: true,
    anchorChecks: buildPresetAnchorChecks(previous),
    windowRules: [] as DailyWindowRule[],
    credibilityAdjustments: [] as { cardId: string; delta: number; reason: string }[],
  };
  const evidence: EvidenceRecord = { review_date: date, mode: 'daily', cutoff, facts: [] };
  return { form, evidence, check: null as EvidenceCheckResult | null, demo: false, followAlertClock: true,
    alertImport: null as AlertImport | null, alertEdits: {} as Record<string, Record<string, AlertEdits>> };
}

type Draft = ReturnType<typeof createDraft>;

function isUntouchedDraft(d: Draft): boolean {
  const f = d.form;
  return (
    f.anchorChecks.length === 0 &&
    f.headline.trim() === '' &&
    f.dataSource.trim() === '' &&
    f.macroNotes.trim() === '' &&
    f.marketFacts.trim() === '' &&
    f.intradayStructure.trim() === '' &&
    f.dualLineSplit.trim() === '' &&
    (f.methodFailure === '无' || f.methodFailure.trim() === '') &&
    (f.applicationError === '无新增' || f.applicationError.trim() === '') &&
    f.behavioralReview.trim() === '' &&
    f.scoreReason.trim() === '' &&
    (f.marketState === '投机=；趋势成长=；防御=' || f.marketState.trim() === '') &&
    (f.nextAnchors === '① \n② \n③ ' || f.nextAnchors.trim() === '') &&
    (f.gaps === '无新增数据缺口' || f.gaps.trim() === '') &&
    f.credibilityAdjustments.length === 0 &&
    (f.windowRules?.length || 0) === 0 &&
    d.evidence.facts.length === 0
  );
}
const isoDay = /^\d{4}-\d{2}-\d{2}$/;

function alertScope(draft: Draft) {
  if (draft.demo) return null;
  if (draft.followAlertClock && draft.evidence.mode === 'daily' && !draft.evidence.facts.length) return 'live';
  const cutoff = draft.evidence.cutoff;
  const valid = (value: string | null): value is string => !!value &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
    Number.isFinite(Date.parse(value));
  if (!valid(cutoff) || !valid(draft.form.evidenceCutoff)) return null;
  return Date.parse(cutoff) <= Date.parse(draft.form.evidenceCutoff) ? cutoff : draft.form.evidenceCutoff;
}

// Keep fetched evidence separate from user-authored rows. Changing the cutoff immediately hides
// the previous result, even during a slow or failed request. Manual field edits survive refresh.
function importedRows(draft: Draft) {
  const incoming = draft.alertImport;
  if (!incoming || incoming.scope !== alertScope(draft)) return [];
  const existing = new Set(draft.form.anchorChecks.map(row => row.anchor));
  return incoming.rows.filter(row => !existing.has(row.anchor));
}

function visibleForm(draft: Draft) {
  const incoming = importedRows(draft);
  if (!incoming.length) return draft.form;
  const edits = draft.alertEdits[draft.alertImport!.scope] || {};
  return { ...draft.form, anchorChecks: [
    ...draft.form.anchorChecks, ...incoming.map(row => ({ ...row, ...edits[row.anchor] })),
  ] };
}

function editForm(prev: Draft, action: SetStateAction<Draft['form']>): Draft {
  const shown = visibleForm(prev);
  const form = typeof action === 'function' ? action(shown) : action;
  if (form === shown) return prev;
  const followAlertClock = prev.followAlertClock && form.evidenceCutoff === prev.form.evidenceCutoff;
  const tracked = new Map(importedRows(prev).map(row => [row.anchor, row]));
  if (!tracked.size || form.anchorChecks === shown.anchorChecks) {
    return { ...prev, followAlertClock, form: { ...form, anchorChecks: form.anchorChecks === shown.anchorChecks ? prev.form.anchorChecks : form.anchorChecks } };
  }
  const scope = prev.alertImport!.scope;
  const edits = { ...prev.alertEdits[scope] };
  const ownRows = form.anchorChecks.filter(row => {
    const source = tracked.get(row.anchor);
    if (!source) return true;
    const patch: AlertEdits = {};
    for (const field of ['preset', 'evidence', 'verdict'] as const) {
      if (row[field] !== source[field]) patch[field] = row[field];
    }
    if (Object.keys(patch).length) edits[row.anchor] = patch;
    else delete edits[row.anchor];
    return false;
  });
  return { ...prev, followAlertClock, form: { ...form, anchorChecks: ownRows }, alertEdits: { ...prev.alertEdits, [scope]: edits } };
}

function readDraft(prefix: string, date: string, reviews: DailyReviewEntry[]): Draft {
  const empty = createDraft(date, reviews);
  try {
    const raw = localStorage.getItem(prefix + date);
    if (!raw) return empty;
    const value = JSON.parse(raw) as Draft;
    if (value?.form?.date !== date || value.evidence?.review_date !== date ||
        !Array.isArray(value.evidence.facts) || !Array.isArray(value.form.anchorChecks) ||
        !Array.isArray(value.form.credibilityAdjustments)) return empty;
    const imported = value.alertImport;
    const loaded: Draft = {
      ...empty,
      form: { ...empty.form, ...value.form },
      evidence: value.evidence,
      check: value.check || null,
      followAlertClock: value.followAlertClock === true,
      alertEdits: value.alertEdits || {},
      alertImport:
        imported && typeof imported.scope === 'string' && Array.isArray(imported.rows) && imported.rows.every(isRow)
          ? imported
          : null,
    };
    if (empty.form.anchorChecks.length > 0 && isUntouchedDraft(loaded)) {
      return { ...loaded, form: { ...loaded.form, anchorChecks: empty.form.anchorChecks } };
    }
    return loaded;
  } catch {
    return empty;
  }
}

// App 按工作区重挂载台账。草稿按三库位置和交易日单独存储，切日先保留原日期。
export function useDailyReviewDraft(workspace: string, reviews: DailyReviewEntry[], today: string, projectRoot: string, editing: boolean) {
  const prefix = `srw:daily-draft:v1:${encodeURIComponent(workspace)}:`;
  const lastKey = prefix + 'last-date';
  const [draft, updateDraft] = useState(() => {
    let date = today;
    try {
      const last = localStorage.getItem(lastKey);
      if (last && isoDay.test(last) && localStorage.getItem(prefix + last)) date = last;
    } catch { /* 存储不可用时仍可编辑 */ }
    return readDraft(prefix, date, reviews);
  });
  function setDraft(action: SetStateAction<Draft>) {
    updateDraft(prev => {
      const next = typeof action === 'function' ? action(prev) : action;
      if (next === prev) return prev;
      const oldScope = prev.alertImport?.scope;
      const scope = alertScope(next);
      // A first real evidence packet can pin the same or a later cutoff. Carry manual
      // notes with the row only when the facts on which they were made were already visible.
      if (!oldScope || oldScope !== alertScope(prev) || !scope || scope === 'live' || oldScope === scope ||
        prev.form.date !== next.form.date ||
        !prev.alertEdits[oldScope] || Date.parse(prev.form.evidenceCutoff) > Date.parse(scope)) return next;
      return { ...next, alertEdits: { ...next.alertEdits,
        [scope]: { ...prev.alertEdits[oldScope], ...next.alertEdits[scope] } } };
    });
  }
  const [storageError, setStorageError] = useState(false);
  const saved = useRef(draft);

  // Auto-populate anchorChecks when previous review hydrates (mode=index -> full) and draft is still clean/untouched
  useEffect(() => {
    if (draft.demo) return;
    const previous = findPreviousReview(draft.form.date, reviews);
    const presetRows = buildPresetAnchorChecks(previous);
    if (presetRows.length === 0) return;
    updateDraft((prev) => {
      if (prev.demo || prev.form.date !== draft.form.date || !isUntouchedDraft(prev)) return prev;
      return { ...prev, form: { ...prev.form, anchorChecks: presetRows } };
    });
  }, [reviews, draft.form.date, draft.demo]);

  useLayoutEffect(() => {
    if (draft.demo || saved.current === draft) return;
    const previous = findPreviousReview(draft.form.date, reviews);
    const previousUnhydrated = Boolean(
      previous &&
        (previous.detailOmitted || previous.rawContentOmitted) &&
        (!previous.nextAnchors || previous.nextAnchors.length === 0)
    );
    if (previousUnhydrated && isUntouchedDraft(draft)) {
      return;
    }
    try {
      localStorage.setItem(prefix + draft.form.date, JSON.stringify(draft));
      localStorage.setItem(lastKey, draft.form.date);
      saved.current = draft;
      setStorageError(false);
    } catch { setStorageError(true); }
  }, [draft, prefix, lastKey, reviews]);

  const scope = alertScope(draft);
  const reviewDate = draft.form.date;
  useEffect(() => {
    if (!editing || !scope || !projectRoot) return;
    let request: AbortController | undefined;
    let closed = false;
    async function refresh() {
      if (document.visibilityState === 'hidden') return;
      const now = shanghaiTime();
      if (reviewDate > now.slice(0, 10)) return;
      request?.abort();
      const current = new AbortController();
      request = current;
      const cutoff = scope === 'live' ? now : scope!;
      try {
        const query = new URLSearchParams({ date: reviewDate, cutoff });
        const response = await fetch('/api/session-tracker/alert-close-checks?' + query, {
          headers: { 'X-SRW-Client': 'workbench' }, cache: 'no-store', signal: current.signal,
        });
        if (!response.ok) return;
        const data = await response.json();
        if (closed || current.signal.aborted || data.ok !== true || data.date !== reviewDate ||
          typeof data.workspaceId !== 'string' || workspaceKey(data.workspaceId) !== workspaceKey(projectRoot) ||
          !Array.isArray(data.anchorChecks) || !data.anchorChecks.every(isRow)) return;
        setDraft(prev => {
          if (prev.form.date !== reviewDate || alertScope(prev) !== scope) return prev;
          const rows: AlertRow[] = data.anchorChecks;
          if (!prev.alertImport && !rows.length) return prev;
          if (prev.alertImport?.scope === scope && JSON.stringify(prev.alertImport.rows) === JSON.stringify(rows)) return prev;
          const next = { ...prev, alertImport: { scope: scope!, rows } };
          if (scope !== 'live' || !rows.length) return next;
          return { ...next, form: { ...next.form, evidenceCutoff: cutoff }, evidence: { ...next.evidence, cutoff } };
        });
      } catch { /* A failed read leaves the matching draft and its prior evidence intact. */ }
    }
    void refresh();
    const timer =
      scope === 'live'
        ? window.setInterval(() => {
            if (typeof document !== 'undefined' && document.hidden) return;
            void refresh();
          }, 5 * 60_000)
        : undefined;
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      closed = true;
      window.clearInterval(timer);
      request?.abort();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [editing, projectRoot, reviewDate, scope]);
  const publicDraft = useMemo(() => ({ ...draft, form: visibleForm(draft) }), [draft]);

  function selectDate(date: string) {
    if (!isoDay.test(date) || (!draft.demo && date === draft.form.date)) return;
    const next = readDraft(prefix, date, reviews);
    saved.current = next;
    setDraft(next);
    setStorageError(false);
    try {
      if (localStorage.getItem(prefix + date)) localStorage.setItem(lastKey, date);
    } catch { setStorageError(true); }
  }

  function setDailyForm(action: SetStateAction<Draft['form']>) {
    setDraft(prev => editForm(prev, action));
  }

  function applyGeneratedForm(patch: Partial<Draft['form']>) {
    setDraft((prev) => {
      const date = !prev.demo && isoDay.test(patch.date || '') ? patch.date! : prev.form.date;
      const base = date === prev.form.date ? prev : readDraft(prefix, date, reviews);
      const next = editForm(base, form => ({ ...form, ...patch, date }));
      return patch.evidenceCutoff ? { ...next, followAlertClock: false, evidence: { ...next.evidence, cutoff: patch.evidenceCutoff } } : next;
    });
  }

  function setEvidenceRecord(action: SetStateAction<EvidenceRecord>) {
    setDraft((prev) => {
      const evidence = typeof action === 'function' ? action(prev.evidence) : action;
      const base = evidence.review_date === prev.form.date ? prev : readDraft(prefix, evidence.review_date, reviews);
      return { ...base, form: { ...base.form, evidenceCutoff: evidence.cutoff || '' }, evidence, check: null, followAlertClock: false };
    });
  }

  function setEvidenceCheck(check: EvidenceCheckResult | null, checked: EvidenceRecord) {
    setDraft((prev) => prev.evidence === checked ? { ...prev, check, followAlertClock: false } : prev);
  }

  function loadEvidence(evidence: EvidenceRecord, check: EvidenceCheckResult, demo = false) {
    setDraft((prev) => {
      const base = demo ? createDraft(evidence.review_date, reviews)
        : !prev.demo && prev.form.date === evidence.review_date ? prev : readDraft(prefix, evidence.review_date, reviews);
      return { ...base, form: { ...base.form, evidenceCutoff: evidence.cutoff || '' }, evidence, check, demo, followAlertClock: false };
    });
  }

  function clearCommittedDraft(submitted: Draft) {
    const date = submitted.form.date;
    const key = prefix + date;
    const stored = submitted === publicDraft ? draft : submitted;
    try {
      const raw = localStorage.getItem(key);
      if (raw && raw !== JSON.stringify(stored)) return;
      localStorage.removeItem(key);
      if (localStorage.getItem(lastKey) === date) localStorage.removeItem(lastKey);
    } catch { setStorageError(true); return; }
    if (saved.current === stored) {
      const empty = createDraft(date, reviews);
      saved.current = empty;
      setDraft(empty);
    }
  }

  return { draft: publicDraft, handoffScope: editing ? scope : null, selectDate, setDailyForm, setEvidenceRecord, setEvidenceCheck, loadEvidence, applyGeneratedForm, clearCommittedDraft, storageError };
}
