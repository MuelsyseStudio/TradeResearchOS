'use strict';

const { parseIntelCutoff, visibleByCutoff } = require('../phase3-intel-bridge.cjs');
const { parseFrontmatter } = require('./kb-yaml.cjs');
const { extractBodySection } = require('./kb-sqlite.cjs');

function readCardVersions(kbDir, asOf) {
  if (!kbDir || !asOf) return new Map();
  const { readVersionsAt } = require('./kb-versions.cjs');
  return new Map([...readVersionsAt(kbDir, asOf)].filter(([id]) => /^(M|C|CF):/.test(id)));
}

// A date without a publication time is only visible at the end of the local day.
function cardKnowledgeTimes(card) {
  return [card, card.v2Meta || {}].flatMap(c => [
    c.createdAt, c.ingestedDate, c.ingestedAt, c.date, c.updatedAt, c.lastUpdatedAt,
    c.knownFrom, c.availableAt, c.publishDate, c.publishedAt, c.acquiredAt, c.recordedAt,
    c.created_at, c.ingested_at, c.updated_at, c.known_from, c.available_at,
    c.publish_date, c.published_at, c.acquired_at, c.recorded_at,
  ]).filter(value => value != null && value !== '');
}

function cardKnownAt(card, cutoff) {
  return visibleByCutoff(cutoff, ...cardKnowledgeTimes(card));
}

function isUsableCard(card, day) {
  if (!card) return false;
  // Check both representations. A computed "expired today" flag with a dated
  // expiry must be evaluated on the replay day rather than the current day.
  return [card, card.v2Meta || {}].every(c => {
    if (c.isRevoked || c.isArchived || c.isPartiallyFalsified ||
        ['archived','dormant_archived','revoked','superseded','partially_falsified','expired','tombstone']
          .includes(String(c.status || '').trim().toLowerCase())) return false;
    const until = [c.validUntil, c.valid_until].filter(Boolean);
    if (!until.length || !day) return !c.isExpired;
    return until.every(d => parseIntelCutoff(d)?.day >= day);
  });
}

function visibleCardRevision(cutoff, fm, version) {
  const seen = ['archived','committed'].includes(version?.precision) &&
    parseIntelCutoff(version.knownFrom);
  // Exact capture resolves the local file's date-only timestamps, not a
  // separate source's publication time or future effective date.
  const local = value => seen && seen.day === value ? version.knownFrom : value;
  return visibleByCutoff(cutoff, version?.knownFrom, version?.validFrom,
    local(fm.updated_at), local(fm.created_at), local(fm.ingested_at),
    fm.publish_date, fm.acquired_at, fm.published_at);
}

function historicalCard(id, version, cutoff) {
  if (version?.deleted || !version?.content || !visibleByCutoff(cutoff, version.knownFrom, version.validFrom)) return null;
  const { frontmatter: fm, body } = parseFrontmatter(version.content);
  if (fm.id !== id || !visibleCardRevision(cutoff,fm,version)) return null;
  return {
    id: id.split(':')[1], title: fm.title || '', ingestedDate: fm.ingested_at || fm.created_at,
    evidenceGrades: fm.evidence_grades || [], primaryGrade: fm.primary_grade,
    facts: extractBodySection(body, /^## (?:事实与要点|客观事实)/),
    aShareMapping: extractBodySection(body, /^## A股映射/),
    coreThesis: extractBodySection(body, /^## 核心论断/),
    applicableConditions: extractBodySection(body, /^## 适用条件/),
    invalidationSignals: extractBodySection(body, /^## 失效信号/),
    system: fm.subsystem || '', credibilityScore: fm.legacy_credibility?.score ?? null,
    v2Meta: {
      kbId: id, status: fm.status || 'active', validUntil: fm.valid_until,
      updatedAt: fm.updated_at, publishDate: fm.publish_date, knownFrom: version.knownFrom,
      fileSha256: require('node:crypto').createHash('sha256').update(version.content).digest('hex'),
    },
  };
}

function projectCards(cards, prefix, versions, cutoff, gaps) {
  const visible = [];
  for (const card of cards || []) {
    const id = prefix + ':' + card.id;
    if (versions.has(id)) continue;
    if (cardKnownAt(card, cutoff)) visible.push(card);
    else if (visibleByCutoff(cutoff, card.createdAt, card.ingestedDate, card.v2Meta?.ingestedDate, card.v2Meta?.publishDate)) gaps.push(id);
  }
  for (const [id, version] of versions) {
    if (!id.startsWith(prefix + ':')) continue;
    const card = historicalCard(id, version, cutoff);
    if (card) visible.push(card);
    else if (!version?.deleted) gaps.push(id);
  }
  return visible;
}

function projectWorkspaceAt(workspace, asOf) {
  const cutoff = parseIntelCutoff(asOf);
  const kbDir = workspace.paths?.kbDir || (workspace.kbMode === 'v2' && require('../app-paths.cjs').PATHS.kbDir);
  const versions = readCardVersions(kbDir, asOf);
  const gaps = [];
  const methods = projectCards(workspace.methodology?.cards, 'M', versions, cutoff, gaps);
  const cognition = projectCards(workspace.cognition?.cards, 'C', versions, cutoff, gaps);
  const knownRecord = r => Boolean(r.recordedAt || r.recorded_at || r.asKnownAt || r.as_known_at ||
    r.createdAt || r.updatedAt || r.availableAt || r.evidenceCutoff) &&
    visibleByCutoff(cutoff, r.date, r.recordedAt, r.recorded_at, r.asKnownAt,
    r.as_known_at, r.createdAt, r.updatedAt, r.availableAt, r.evidenceCutoff);
  const logs = new Map((workspace.methodology?.cards || []).map(c => [c.id, c.reviewLogs || []]));
  // Never borrow today's high-frequency ranking, log text, or score from a different revision.
  const highFreqCards = methods.filter(c => isUsableCard(c, cutoff?.day)).map(c => {
    const entries = (logs.get(c.id) || []).filter(r => Boolean(r.recordedAt || r.recorded_at || r.asKnownAt ||
      r.as_known_at || r.createdAt) && knownRecord(r)).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return { id: c.id, title: c.title, credibilityScore: c.credibilityScore, isArchived: c.isArchived,
      isHighPaused: c.isHighPaused, reviewCount: entries.length, latestReviewContent: entries[0]?.content || '' };
  }).filter(c => c.reviewCount).sort((a, b) => b.reviewCount - a.reviewCount || a.id.localeCompare(b.id));
  return { ...workspace, methodology: { ...workspace.methodology, cards: methods },
    cognition: { ...workspace.cognition, cards: cognition }, highFreqCards,
    ledger: { ...workspace.ledger, dailyReviews: (workspace.ledger?.dailyReviews || []).filter(knownRecord),
      judgments: (workspace.ledger?.judgments || []).filter(knownRecord) },
    replayVersionGaps: gaps };
}

module.exports = { readCardVersions, projectWorkspaceAt, isUsableCard, cardKnownAt, cardKnowledgeTimes, visibleCardRevision };
