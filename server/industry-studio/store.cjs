'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { atomicWriteFileSync } = require('../lru-cache.cjs');
const { auditProject } = require('./audit.cjs');
const { COLLECTIONS, SHEET_FIELDS, EDIT_KEYS, object, string, sanitizeId, topicSlug, canonicalTicker, getAt, setAt,
  normalizeForecast, normalizeProject, normalizeProposal } = require('./schema.cjs');

const PROJECT_FIELDS = ['title', 'slug', 'chainPrefix', 'linkedTopicId', 'status', 'chainImages',
  'chainNodes', 'supplyDemandSheet', 'catalysts'];
const MODELED_FIELDS = PROJECT_FIELDS.filter((field) => field !== 'status');
const AI_EDIT = { editedBy: 'ai', manualLocked: false };
const USER_EDIT = { editedBy: 'user', manualLocked: true };
const DECISIONS = ['keep_manual', 'apply', 'append_note', 'skip'];
const STATE_NAME = 'industry-studio.local.json';
const IMAGE_SUBDIR = 'data/chain-images';
const STALE_MERGE = '检测到提案生成后有新的人工修订或锁定，请刷新提案后重新确认。';

function studioError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function requireId(value) {
  if (!sanitizeId(value)) throw studioError(400, '无效的产业链工作室资源 ID。');
  return value;
}

function mapById(items) {
  return new Map(items.map((item) => [item.id, item]));
}

function mergeObject(base, patch) {
  const next = { ...object(base) };
  for (const [key, value] of Object.entries(object(patch))) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    next[key] = object(value) === value ? mergeObject(next[key], value) : value;
  }
  return next;
}

function mergeItems(existing, proposed) {
  if (!Array.isArray(proposed)) return existing;
  const byId = mapById(existing);
  return proposed.map((item) => object(item) === item ? mergeObject(byId.get(item.id), item) : item);
}

function setEditMeta(next, previous, raw, changed, markUser) {
  // Full forms also send false for unlocked AI items, including untouched
  // records. Only a true-to-false transition unlocks an existing record.
  const unlock = markUser && previous?.manualLocked && raw?.manualLocked === false;
  if (unlock) Object.assign(next, USER_EDIT, { manualLocked: false });
  else if (markUser && (changed || raw?.manualLocked === true && !previous?.manualLocked)) Object.assign(next, USER_EDIT);
  else if (previous) Object.assign(next, { editedBy: previous.editedBy, manualLocked: previous.manualLocked });
}

function itemContent(item) {
  return Object.fromEntries(Object.entries(item).filter(([key]) => !EDIT_KEYS.includes(key)));
}

function clearReplacedTickerSnapshots(node, previous) {
  const previousCodes = new Set(previous.tickers.map(({ code }) => canonicalTicker(code)));
  const nextCodes = new Set(node.tickers.map(({ code }) => canonicalTicker(code)));
  const hasRemovedCode = [...previousCodes].some((code) => !nextCodes.has(code));
  for (const ticker of node.tickers) {
    const code = canonicalTicker(ticker.code);
    const snapshot = ticker.fundamentalsSnapshot;
    const replacedCode = hasRemovedCode && !previousCodes.has(code);
    // Legacy snapshots have no identity. Catch a copied value even when the
    // new code already existed, or the old code remains in another row.
    const matchesLegacy = (other) => isDeepStrictEqual(other.fundamentalsSnapshot, snapshot);
    const copiedLegacy = snapshot && !snapshot.tickerCode &&
      !previous.tickers.some((other) => canonicalTicker(other.code) === code && matchesLegacy(other)) &&
      previous.tickers.some((other) => canonicalTicker(other.code) !== code && matchesLegacy(other));
    if (replacedCode || copiedLegacy) ticker.fundamentalsSnapshot = null;
  }
}

function normalizedEdit(existing, patch, markUser) {
  const raw = Object.fromEntries(PROJECT_FIELDS.filter((key) => Object.hasOwn(patch, key)).map((key) => [key, patch[key]]));
  const next = mergeObject(existing, raw);
  const collections = [...Object.values(COLLECTIONS).map(({ path: parts }) => parts), ['chainImages']];
  for (const parts of collections) {
    const submitted = getAt(raw, parts);
    if (submitted !== undefined) setAt(next, parts, mergeItems(getAt(existing, parts), submitted));
  }
  const normalized = normalizeProject(next);
  for (const parts of collections) {
    const previous = mapById(getAt(existing, parts));
    const submitted = getAt(raw, parts);
    const rawItems = mapById(Array.isArray(submitted) ? submitted.filter((item) => object(item) === item) : []);
    for (const item of getAt(normalized, parts)) {
      const old = previous.get(item.id);
      if (parts[0] === 'chainNodes' && old) clearReplacedTickerSnapshots(item, old);
      setEditMeta(item, old, rawItems.get(item.id), !old || !isDeepStrictEqual(itemContent(old), itemContent(item)), markUser);
    }
  }
  const scalarChanged = Object.keys(SHEET_FIELDS).some((key) => {
    const parts = key.split('.');
    return getAt(existing.supplyDemandSheet, parts) !== getAt(normalized.supplyDemandSheet, parts);
  });
  setEditMeta(normalized.supplyDemandSheet, existing.supplyDemandSheet, raw.supplyDemandSheet, scalarChanged, markUser);
  return normalized;
}

function hasResearchContent(project) {
  return project.supplyDemandSheet.manualLocked || project.chainImages.some((image) => image.manualLocked) ||
    Object.values(COLLECTIONS).some(({ path: parts }) => getAt(project, parts).length > 0) ||
    Object.entries(SHEET_FIELDS).some(([key, empty]) => getAt(project.supplyDemandSheet, key.split('.')) !== empty);
}

function summarize(project) {
  const { id, linkedTopicId, slug, title, status, updatedAt, chainImages, chainNodes, catalysts, pendingMergeProposals, auditReport } = project;
  const { redCount, yellowCount, scoreLabel } = auditReport;
  return { id, linkedTopicId, slug, title, status, updatedAt, imageCount: chainImages.length,
    nodeCount: chainNodes.length, catalystCount: catalysts.length,
    pendingMergeCount: pendingMergeProposals.filter((proposal) => proposal.status === 'pending').length,
    redCount, yellowCount, scoreLabel };
}

function readState(stateFile) {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!Array.isArray(state?.projects)) throw new Error('产业链工作室存档结构无效。');
    return state.projects.map((raw) => {
      if (!sanitizeId(raw?.id)) throw new Error('产业链工作室存档包含无效 ID。');
      const project = normalizeProject(raw);
      project.auditReport = auditProject(project);
      return project;
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function proposalTarget(project, item) {
  if (item.section === 'sheetField') return { current: getAt(project.supplyDemandSheet, item.fieldPath.split('.')),
    locked: project.supplyDemandSheet.manualLocked };
  const { path: parts } = COLLECTIONS[item.section];
  const items = getAt(project, parts);
  const id = item.targetId || sanitizeId(item.proposedValue?.id);
  const index = items.findIndex((value) => value.id === id);
  const current = items[index];
  return { items, index, current, locked: current?.manualLocked === true };
}

function proposalTargetChanged(item, target) {
  const original = item.section === 'chainNodes' && sanitizeId(item.currentValue?.id)
    ? COLLECTIONS.chainNodes.normalize(item.currentValue) : item.currentValue;
  return !isDeepStrictEqual(target.current ?? null, original ?? null);
}

function refreshPendingProposals(project) {
  for (const proposal of project.pendingMergeProposals) {
    if (proposal.status !== 'pending') continue;
    proposal.items = proposal.items.map((item) => {
      const target = proposalTarget(project, item);
      return { ...item, currentValue: target.current ?? null,
        conflictWithManualLock: target.locked || proposalTargetChanged(item, target) };
    });
  }
  return project;
}

function writeProposalValue(project, item, target) {
  if (item.section === 'sheetField') {
    setAt(project.supplyDemandSheet, item.fieldPath.split('.'), item.proposedValue);
    return true;
  }
  if ((item.action === 'update' && !target.current) || object(item.proposedValue) !== item.proposedValue) return false;
  const { normalize } = COLLECTIONS[item.section];
  const metadata = target.locked ? USER_EDIT : AI_EDIT;
  const id = target.current?.id || item.targetId || sanitizeId(item.proposedValue.id) || randomUUID();
  const next = normalize({ ...mergeObject(target.current, item.proposedValue), id, ...metadata });
  if (target.current) target.items[target.index] = next;
  else target.items.push(next);
  return true;
}

function appendProposalNote(project, proposal, item, target) {
  const value = item.proposedValue;
  if (value === null || value === undefined) return false;
  const proposed = typeof value === 'string' ? value : JSON.stringify(value);
  if (!proposed) return false;
  const note = '合并补注（' + item.summary + '，' + (proposal.sourceName || '来源待补') + '）\n' + proposed;
  if (item.section === 'chainNodes' && target.current) {
    target.current.notes = [target.current.notes, note].filter(Boolean).join('\n\n');
  } else {
    // Other canonical item types have no notes field. Retain the note as a
    // separate forecast entry so it cannot become an approved hard fact.
    const side = /^supply/.test(item.section) ? 'supply' : 'demand';
    project.supplyDemandSheet[side].forecasts.push(normalizeForecast({ text: note, source: proposal.sourceName, ...AI_EDIT }));
  }
  return true;
}

function mergeDecision(item, target, decisions) {
  const explicit = Object.hasOwn(decisions, item.itemId) ? decisions[item.itemId] : undefined;
  return explicit ?? (target.locked || item.conflictWithManualLock ? 'keep_manual' : 'apply');
}

function applyProposalItems(project, proposal, decisions = {}) {
  let appliedCount = 0;
  for (const item of proposal.items) {
    const target = proposalTarget(project, item);
    const decision = mergeDecision(item, target, decisions);
    if (decision === 'append_note' && appendProposalNote(project, proposal, item, target)) appliedCount++;
    if (decision === 'apply' && writeProposalValue(project, item, target)) appliedCount++;
  }
  return appliedCount;
}

function createIndustryStudioStore(options = {}) {
  const paths = options.stateFile && options.imagesDir ? null : require('../app-paths.cjs');
  // Pin both locations for the lifetime of a request, including across model awaits.
  const readOnlyState = options.readOnly && paths ? paths.workspaceStateFileReadOnly(STATE_NAME) : null;
  const stateFile = path.resolve(options.stateFile || readOnlyState || paths.workspaceStateFile(STATE_NAME));
  const imagesDir = path.resolve(options.imagesDir || (readOnlyState
    ? path.join(path.dirname(readOnlyState), IMAGE_SUBDIR) : paths.stateSubDir(IMAGE_SUBDIR)));
  const clock = options.now || (() => new Date().toISOString());
  const save = (projects) => atomicWriteFileSync(stateFile, JSON.stringify({ projects }, null, 2) + '\n');
  const load = () => readState(stateFile);
  const indexOf = (projects, id) => projects.findIndex((project) => project.id === requireId(id));

  function getProject(id) {
    requireId(id);
    const project = load().find((row) => row.id === id);
    return project ? refreshPendingProposals(project) : null;
  }

  function listProjects() {
    return load().map(summarize).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  function requireValidTarget(project, projects) {
    const target = topicSlug(project.linkedTopicId) || project.slug;
    if (projects.some((other) => other.id !== project.id && (topicSlug(other.linkedTopicId) || other.slug) === target)) {
      throw studioError(409, '该主题路径已被当前工作空间的另一工作室使用。');
    }
  }

  function createProject(input = {}) {
    const { title, slug, chainPrefix, linkedTopicId, initialMarkdown } = object(input);
    if (!string(title)) throw studioError(400, '请输入产业链工作室标题。');
    if (slug !== undefined && !sanitizeId(string(slug))) throw studioError(400, '无效的主题 slug。');
    if (linkedTopicId != null && !topicSlug(linkedTopicId)) throw studioError(400, '无效的关联主题 ID。');
    const projects = load();
    const now = clock();
    const project = normalizeProject({ title, slug, chainPrefix, linkedTopicId }, { now });
    const seed = string(initialMarkdown);
    if (seed) {
      project.supplyDemandSheet.demand.forecasts.push(normalizeForecast({
        text: seed, source: linkedTopicId || '用户提供的初始 Markdown', physicalDeviationNote: '原始底稿待逐条核验与分栏', ...USER_EDIT,
      }));
      project.status = 'active_draft';
    }
    requireValidTarget(project, projects);
    project.auditReport = auditProject(project);
    save([...projects, project]);
    return project;
  }

  function mutateProject(id, mutate, { preserveStatus = false } = {}) {
    const projects = load();
    const index = indexOf(projects, id);
    if (index < 0) throw studioError(404, '未找到产业链工作室。');
    const previous = projects[index];
    const draft = structuredClone(previous);
    const result = mutate(draft) || draft;
    const clockTime = clock();
    const now = clockTime > previous.updatedAt ? clockTime : new Date(Date.parse(previous.updatedAt) + 1).toISOString();
    const project = normalizeProject({ ...result, id, createdAt: previous.createdAt, updatedAt: now }, { now });
    if (!string(project.title)) throw studioError(400, '请输入产业链工作室标题。');
    requireValidTarget(project, projects);
    const changed = MODELED_FIELDS.some((key) => !isDeepStrictEqual(previous[key], project[key]));
    if (!preserveStatus && changed && (project.status === 'synced' || hasResearchContent(project))) {
      project.status = 'active_draft';
    }
    project.auditReport = auditProject(project);
    projects[index] = project;
    save(projects);
    return project;
  }

  function updateProject(id, patch, { markEditedByUser = true } = {}) {
    if (object(patch) !== patch) throw studioError(400, 'project 必须是 JSON 对象。');
    if (Object.hasOwn(patch, 'slug') && !sanitizeId(string(patch.slug))) throw studioError(400, '无效的主题 slug。');
    if (patch.linkedTopicId != null && !topicSlug(patch.linkedTopicId)) throw studioError(400, '无效的关联主题 ID。');
    return mutateProject(id, (project) => {
      if (string(patch.updatedAt) && patch.updatedAt !== project.updatedAt) {
        throw studioError(409, '工作室已有更新，请重新载入后再保存。');
      }
      return normalizedEdit(project, patch, markEditedByUser);
    });
  }

  function deleteProject(id) {
    const projects = load();
    const index = indexOf(projects, id);
    if (index < 0) throw studioError(404, '未找到产业链工作室。');
    const directory = path.resolve(imagesDir, id);
    const before = fs.lstatSync(directory, { throwIfNoEntry: false });
    let staged;
    if (before) {
      const root = fs.lstatSync(imagesDir);
      if (path.dirname(directory) !== imagesDir || root.isSymbolicLink() || before.isSymbolicLink() || !before.isDirectory() ||
          path.dirname(fs.realpathSync(directory)) !== fs.realpathSync(imagesDir)) {
        throw studioError(409, '图片目录不在允许的工作室范围内。');
      }
      staged = path.join(imagesDir, '.deleted-' + id + '-' + randomUUID());
      fs.renameSync(directory, staged);
    }
    try {
      projects.splice(index, 1);
      save(projects);
    } catch (error) {
      if (staged) fs.renameSync(staged, directory);
      throw error;
    }
    if (staged) fs.rmSync(staged, { recursive: true, force: true, maxRetries: 3 });
    return id;
  }

  function addMergeProposal(id, input) {
    const proposal = normalizeProposal({ ...input, status: 'pending' });
    if (!proposal.createdAt) proposal.createdAt = clock();
    return mutateProject(id, (project) => {
      if (project.pendingMergeProposals.some((row) => row.id === proposal.id)) throw studioError(409, '合并提案 ID 已存在。');
      project.pendingMergeProposals.push(proposal);
    });
  }

  function findPending(project, proposalId) {
    const proposal = project.pendingMergeProposals.find((candidate) => candidate.id === requireId(proposalId));
    if (!proposal) throw studioError(404, '未找到合并提案。');
    if (proposal.status !== 'pending') throw studioError(409, '合并提案已经处理。');
    return proposal;
  }

  function applyMergeProposal(id, proposalId, decisions = {}, { expectedProjectUpdatedAt, confirmedConflictIds = [] } = {}) {
    if (object(decisions) !== decisions || Object.values(decisions).some((value) => !DECISIONS.includes(value))) {
      throw studioError(400, '合并决策无效。');
    }
    if (!Array.isArray(confirmedConflictIds) || confirmedConflictIds.some((id) => !sanitizeId(id))) {
      throw studioError(400, '已确认的冲突必须为有效的提案条目 ID 数组。');
    }
    const confirmed = new Set(confirmedConflictIds);
    let appliedCount = 0;
    const project = mutateProject(id, (draft) => {
      const proposal = findPending(draft, proposalId);
      if (expectedProjectUpdatedAt !== undefined && expectedProjectUpdatedAt !== draft.updatedAt) {
        throw studioError(409, STALE_MERGE);
      }
      for (const item of proposal.items) {
        const target = proposalTarget(draft, item);
        if (mergeDecision(item, target, decisions) !== 'apply') continue;
        const stale = proposalTargetChanged(item, target) || (target.locked && !item.conflictWithManualLock);
        const acknowledged = expectedProjectUpdatedAt === draft.updatedAt && confirmed.has(item.itemId) &&
          Object.hasOwn(decisions, item.itemId) && decisions[item.itemId] === 'apply';
        if (stale && !acknowledged) throw studioError(409, STALE_MERGE);
      }
      appliedCount = applyProposalItems(draft, proposal, decisions);
      proposal.status = 'applied';
    });
    return { project, appliedCount };
  }

  function dismissMergeProposal(id, proposalId) {
    return mutateProject(id, (project) => { findPending(project, proposalId).status = 'dismissed'; });
  }

  return { stateFile, imagesDir, listProjects, getProject, createProject, updateProject, deleteProject, mutateProject,
    addMergeProposal, applyMergeProposal, dismissMergeProposal };
}

module.exports = { createIndustryStudioStore, studioError, requireId, hasResearchContent, applyProposalItems };

