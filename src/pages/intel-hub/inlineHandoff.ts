// Only consume the server-compiled HLG result, never the pasted draft. The server
// owns provenance and review evidence. Do not spread arbitrary approval fields.
type Candidate = Record<string, unknown>;

function pick(row: Candidate, fields: string[]): Candidate {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
}

function handoffFields(row: Candidate): Candidate {
  const fields = pick(row, [
    'source', 'sourceName', 'sourceSha256', 'sourceVersion', 'coverage', 'claims', 'claimType',
    'eventDate', 'publishDate', 'publishedAt', 'acquiredAt', 'datePrecision',
    'validUntil', 'nextCheckDate', 'reviewMode', 'reviewReason', 'suggestedGrade', 'evidenceBasis',
    'hlgStagingId', 'hlgSourceId', 'hlgConcernTags', 'hlgAuditWarnings', 'hlgRationale',
    // Keep null as a blocking relation error. Omitting it could enable prose inference.
    'relations', 'relatedMethodIds', 'relatedCognitionIds', 'relatedKbIds',
  ]);
  if (['needs_review', 'reviewed_inference', 'facts_only'].includes(String(row.support))) {
    fields.support = row.support;
  }
  return fields;
}

export function inlineCardPayload(library: string, card: Candidate, batchDate?: string): Candidate {
  const batch = batchDate ? `情报批次 ${batchDate}` : '情报中心离线导入';
  const shared = {
    ...handoffFields(card),
    ...pick(card, [
      'topics', 'domains', 'regimes', 'chainNodes', 'tickers', 'playbookRefs',
      'subsystem', 'marketRegime', 'timeframe', 'aShareAdaptation',
    ]),
  };
  if (library === 'methodology') {
    return {
      ...shared,
      ...pick(card, ['coreThesis', 'logicChain', 'applicableConditions', 'invalidationSignals', 'credibility', 'newSectionTitle']),
      topic: card.topic || card.title || '未命名方法论候选',
      historicalCases: card.historicalCases || card.historicalCase || '',
      system: card.system || '综合投研',
      batchNote: card.batchNote || card.batchTag || batch,
    };
  }
  return {
    ...shared,
    ...pick(card, ['facts', 'nonFactClaims', 'confidence', 'industryImplications', 'aShareMapping', 'invalidationConditions', 'newBatchTitle']),
    title: card.title || card.topic || '未命名认知候选',
    categoryTag: card.categoryTag || '深度提炼',
    batchName: card.batchName || card.batchTitle || batch,
    evidenceLevel: Object.hasOwn(card, 'evidenceLevel') ? card.evidenceLevel : card.evidenceGrade,
  };
}

export function inlineConflictPayload(cf: Candidate): Candidate {
  return {
    ...handoffFields(cf),
    ...pick(cf, ['title', 'conflictPoint', 'resolution']),
    sides: cf.sides || cf.cards || '',
  };
}
