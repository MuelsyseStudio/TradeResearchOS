import { inlineCardPayload } from './intel-hub/inlineHandoff.ts';

type Candidate = Record<string, unknown>;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function methodDraft(card: Candidate = {}) {
  return {
    ...inlineCardPayload('methodology', card),
    system: text(card.system), topic: text(card.topic || card.title),
    batchNote: text(card.batchNote) || '日常研学入库', newSectionTitle: text(card.newSectionTitle),
    coreThesis: text(card.coreThesis), logicChain: text(card.logicChain),
    applicableConditions: text(card.applicableConditions), invalidationSignals: text(card.invalidationSignals),
    historicalCases: text(card.historicalCases ?? card.historicalCase),
    credibility: typeof card.credibility === 'number' ? String(card.credibility) : text(card.credibility),
    source: text(card.source),
  };
}

export function cognitionDraft(card: Candidate = {}) {
  const payload = inlineCardPayload('cognition', card);
  return {
    ...payload,
    title: text(card.title), categoryTag: text(card.categoryTag) || '第六编增补',
    batchName: text(card.batchName) || '日常产业研报批次', newBatchTitle: text(card.newBatchTitle),
    facts: text(card.facts), source: text(card.source), evidenceLevel: text(payload.evidenceLevel),
    evidenceBasis: text(card.evidenceBasis), industryImplications: text(card.industryImplications),
    aShareMapping: text(card.aShareMapping), confidence: text(card.confidence),
    invalidationConditions: text(card.invalidationConditions),
    relatedMethodIds: String(card.relatedMethodIds ?? ''), relatedCognitionIds: String(card.relatedCognitionIds ?? ''),
  };
}

// Studio emits an explicit letter or “A级”. Never derive evidence from a title or a subtitle.
function studioGrade(raw: unknown) {
  return /^([ABCD])(?:级)?$/u.exec(text(raw))?.[1] || '';
}

export function studioDraft(candidates: Candidate[]) {
  const rows = candidates.map<Candidate & { grade: string; title: string; facts: string; source: string; categoryTag: string; batchName: string }>(c => {
    const p = (c.payload && typeof c.payload === 'object' ? c.payload : c) as Candidate;
    const grade = studioGrade(Object.hasOwn(p, 'evidenceLevel') ? p.evidenceLevel : p.evidenceGrade ?? c.grade);
    return {
      ...p, grade, title: text(p.title ?? c.title), facts: text(p.facts ?? c.facts),
      source: text(p.source ?? c.source), categoryTag: text(p.categoryTag ?? c.categoryTag),
      batchName: text(p.batchName ?? c.sourceTag) || 'Industry Studio 专题精选',
    };
  });
  const first = rows[0];
  if (!first) return cognitionDraft();
  const worst = (grades: string[]) => grades.includes('D') ? 'D' : grades.includes('') ? '' : grades.sort().at(-1)!;
  const grade = worst(rows.map(r => r.grade));
  const suggestedGrade = worst(rows.map(r => studioGrade(r.suggestedGrade ?? r.grade))) || 'unknown';
  if (rows.length === 1) return cognitionDraft({ ...first, evidenceLevel: grade, suggestedGrade });

  // A merged card must not inherit a single receipt or approval from just one source.
  const unique = (values: string[]) => [...new Set(values.filter(Boolean))].join('；');
  const common: Candidate = {};
  for (const key of ['publishDate', 'publishedAt', 'eventDate', 'acquiredAt', 'datePrecision', 'validUntil', 'nextCheckDate']) {
    const value = text(first[key]);
    if (value && rows.every(r => text(r[key]) === value)) common[key] = value;
  }
  return cognitionDraft({
    ...common, title: first.title.slice(0, 80), categoryTag: first.categoryTag, batchName: first.batchName,
    evidenceLevel: grade, suggestedGrade,
    facts: rows.map((r, i) => {
      const dates = [r.eventDate && '事件日 ' + r.eventDate, (r.publishedAt || r.publishDate) && '发布 ' + (r.publishedAt || r.publishDate)];
      return `${i + 1}. [${r.grade ? r.grade + '级' : '未评级'}] ${r.facts}（${[r.source || '缺出处', ...dates].filter(Boolean).join('，')}）`;
    }).join('\n'),
    source: rows.every(r => r.source) ? unique(rows.map(r => r.source)) : '',
    invalidationConditions: unique(rows.map(r => text(r.invalidationConditions))),
    relatedMethodIds: rows.map(r => r.relatedMethodIds).filter(Boolean).join('、'),
    relatedCognitionIds: rows.map(r => r.relatedCognitionIds).filter(Boolean).join('、'),
    ...(rows.some(r => r.relations !== undefined) ? {
      relations: rows.some(r => r.relations !== undefined && !Array.isArray(r.relations))
        ? null : rows.flatMap(r => Array.isArray(r.relations) ? r.relations : []),
    } : {}),
  });
}
