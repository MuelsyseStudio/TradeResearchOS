import { useEffect, useSyncExternalStore } from 'react';
import { api, getClientWorkspaceRoot } from '../api';
import type { EntityRef } from '../types';

export type VerificationStatus = 'CandidateIndexed' | 'HumanVerified' | 'Disputed';

export interface EdgeVerificationRecord {
  status: VerificationStatus;
  note?: string;
  verifiedAt: string;
}

export interface ResolvedEdgeVerification {
  status: VerificationStatus;
  explicitStatus?: VerificationStatus;
  inheritedStatus?: VerificationStatus;
  inheritedFrom?: 'source' | 'target';
  note?: string;
  verifiedAt?: string;
}

type VerificationMap = Record<string, EdgeVerificationRecord>;
const STORAGE_KEY = 'srw-citation-verify-v1';
const MERGE_FLAG_KEY = 'srw-citation-verify-backend-merged-v1';
const LEGACY_OWNER_KEY = `${STORAGE_KEY}:legacy-owner`;
const CHANGE_EVENT = 'srw-citation-verify-changed';
const originId = globalThis.crypto?.randomUUID?.() ?? `citation-${Date.now()}-${Math.random()}`;
const listeners = new Set<() => void>();

const EDGE_PREFIXES = new Map([['methodology', 'M'], ['cognition', 'C'], ['conflict', 'CF']]);
const ENTITY_KINDS = new Map<string, EntityRef['kind']>([
  ['M', 'methodology'], ['C', 'cognition'], ['CF', 'conflict'], ['daily', 'daily'], ['judgment', 'judgment'],
]);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EMPTY_MAP: VerificationMap = Object.freeze(Object.create(null));

let lastOpenedEdgeContext: string | null = null;
let memoryStore = EMPTY_MAP;
let verificationError: string | null = null;
let workspaceKey: string | undefined;
let loadedClientRoot: string | undefined;
let loadSeq = 0;
let loadPromise: Promise<void> | undefined;
let writeQueue = Promise.resolve();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifyLocalListeners() {
  listeners.forEach((fn) => fn());
}

function broadcastChange() {
  notifyLocalListeners();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { originId, workspaceKey } }));
  }
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The backend remains authoritative when browser storage is unavailable.
  }
}

function scopedKey(base: string, workspace: string) {
  return `${base}:${encodeURIComponent(workspace)}`;
}

export function canonicalizeEntityKey(ref: EntityRef): string {
  return `entity:${ref.kind}:${ref.id}`;
}

// Keep the directed-key rules in sync with server/citation-verify-store.cjs.
export function canonicalizeEdgeKey(rawKey: string): string {
  const key = rawKey.trim();
  if (key.startsWith('entity:')) return key;
  const match = /^([^<>]+?)(->|<-)([^<>]+)$/.exec(key);
  if (!match) return key;
  const normalizeEndpoint = (token: string) => {
    const endpoint = /^([^:]+):(.+)$/.exec(token.trim());
    if (!endpoint || !endpoint[2].trim()) return null;
    const prefix = endpoint[1].trim();
    return `${EDGE_PREFIXES.get(prefix) ?? prefix}:${endpoint[2].trim()}`;
  };
  const left = normalizeEndpoint(match[1]);
  const right = normalizeEndpoint(match[3]);
  if (!left || !right) return key;
  return match[2] === '->' ? `${left}->${right}` : `${right}->${left}`;
}

function directedEntityRefs(key: string): { sourceRef?: EntityRef; targetRef?: EntityRef } {
  const [source, target] = canonicalizeEdgeKey(key).split('->');
  const toRef = (endpoint: string): EntityRef | undefined => {
    const colon = endpoint.indexOf(':');
    const kind = ENTITY_KINDS.get(endpoint.slice(0, colon));
    return kind && colon >= 0 ? { kind, id: endpoint.slice(colon + 1) } : undefined;
  };
  return target ? { sourceRef: toRef(source), targetRef: toRef(target) } : {};
}

function normalizeVerificationMap(value: unknown): VerificationMap {
  const normalized: VerificationMap = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return normalized;
  for (const [rawKey, record] of Object.entries(value)) {
    const key = canonicalizeEdgeKey(rawKey);
    if (!key || rawKey.length > 200 || RESERVED_KEYS.has(key)) continue;
    if (record?.status !== 'HumanVerified' && record?.status !== 'Disputed') continue;
    const prior = normalized[key];
    const time = typeof record.verifiedAt === 'string' ? Date.parse(record.verifiedAt) : NaN;
    const priorTime = prior ? Date.parse(prior.verifiedAt) : NaN;
    if (Number.isFinite(priorTime) && (!Number.isFinite(time) || time < priorTime)) continue;
    normalized[key] = {
      ...record,
      verifiedAt: Number.isFinite(time) ? new Date(time).toISOString() : '',
    };
  }
  return normalized;
}

function readLocalStore(key: string): VerificationMap {
  try {
    return normalizeVerificationMap(JSON.parse(readStorage(key) ?? 'null'));
  } catch {
    return EMPTY_MAP;
  }
}

function acceptRecords(records: unknown, workspace: string) {
  memoryStore = normalizeVerificationMap(records);
  verificationError = null;
  writeStorage(scopedKey(STORAGE_KEY, workspace), JSON.stringify(memoryStore));
  broadcastChange();
}

export function getVerificationMap(): VerificationMap {
  return memoryStore;
}

export function getVerificationRecord(key: string): EdgeVerificationRecord {
  return memoryStore[canonicalizeEdgeKey(key)] ?? { status: 'CandidateIndexed', verifiedAt: '' };
}

// Kept for callers that still record the most recently opened edge.
export function setLastOpenedEdgeContext(edgeKey: string | null | undefined): void {
  lastOpenedEdgeContext = edgeKey ? canonicalizeEdgeKey(edgeKey) : null;
}

export function getLastOpenedEdgeContext(): string | null {
  return lastOpenedEdgeContext;
}

export function resolveEdgeVerification(
  map: VerificationMap,
  edgeKey: string,
  refs = directedEntityRefs(edgeKey)
): ResolvedEdgeVerification {
  const explicit = map[canonicalizeEdgeKey(edgeKey)];
  const target = refs.targetRef && map[canonicalizeEntityKey(refs.targetRef)];
  const source = refs.sourceRef && map[canonicalizeEntityKey(refs.sourceRef)];
  const inherited = target ?? source;
  const effective = explicit ?? inherited;
  return {
    status: explicit?.status ?? 'CandidateIndexed',
    explicitStatus: explicit?.status,
    inheritedStatus: inherited?.status,
    inheritedFrom: target ? 'target' : source ? 'source' : undefined,
    note: effective?.note,
    verifiedAt: effective?.verifiedAt,
  };
}

function responseWorkspace(response: { ok: boolean }): string | undefined {
  return 'workspaceKey' in response && typeof response.workspaceKey === 'string' ? response.workspaceKey : undefined;
}

export function reloadCitationVerificationsForWorkspace(workspaceHint?: string): Promise<void> {
  const seq = ++loadSeq;
  const clientRoot = getClientWorkspaceRoot();
  loadedClientRoot = clientRoot;
  const isCurrent = () => seq === loadSeq && clientRoot === getClientWorkspaceRoot();
  workspaceKey = undefined;
  memoryStore = EMPTY_MAP;
  verificationError = null;
  notifyLocalListeners();

  loadPromise = (async () => {
    try {
      const remote = await api.getCitationVerifications();
      if (!isCurrent()) return;
      const workspace = responseWorkspace(remote) ?? (workspaceHint || clientRoot);
      if (remote.ok !== true || !workspace) throw new Error('未确认引用复核所属工作区');
      workspaceKey = workspace;
      acceptRecords(remote.records, workspace);

      const flag = scopedKey(MERGE_FLAG_KEY, workspace);
      const legacyOwner = readStorage(LEGACY_OWNER_KEY);
      if (readStorage(flag) === '1' || (legacyOwner && legacyOwner !== workspace)) return;
      const legacy = readLocalStore(STORAGE_KEY);
      if (!Object.keys(legacy).length) return;
      writeStorage(LEGACY_OWNER_KEY, workspace);
      const merged = await api.mergeCitationVerifications(legacy);
      if (!isCurrent()) return;
      if (merged.ok !== true || (responseWorkspace(merged) ?? workspace) !== workspace) {
        throw new Error('服务端未确认迁移');
      }
      writeStorage(flag, '1');
      acceptRecords(merged.records, workspace);
    } catch (error) {
      if (!isCurrent()) return;
      verificationError = `引用复核同步失败：${error instanceof Error ? error.message : String(error)}`;
      notifyLocalListeners();
    }
  })();
  return loadPromise;
}

export function setVerificationStatus(key: string, status: VerificationStatus, note?: string): Promise<void> {
  const clientRoot = getClientWorkspaceRoot();
  const pendingLoad = loadedClientRoot === clientRoot && loadPromise
    ? loadPromise : reloadCitationVerificationsForWorkspace();
  const seq = loadSeq;
  const isCurrent = () => seq === loadSeq && clientRoot === getClientWorkspaceRoot();
  const task = writeQueue.then(async () => {
    await pendingLoad;
    if (!isCurrent()) return;
    const workspace = workspaceKey;
    try {
      if (!workspace) throw new Error('请先加载当前工作区的复核记录');
      const saved = await api.setCitationVerification(canonicalizeEdgeKey(key), status, note);
      if (!isCurrent()) return;
      if (saved.ok !== true || (responseWorkspace(saved) ?? workspace) !== workspace) {
        throw new Error('服务端未确认保存到当前工作区');
      }
      acceptRecords(saved.records, workspace);
    } catch (error) {
      if (!isCurrent()) return;
      verificationError = `引用复核保存失败：${error instanceof Error ? error.message : String(error)}`;
      notifyLocalListeners();
    }
  });
  writeQueue = task;
  return task;
}

if (typeof window !== 'undefined') {
  const refreshFromCache = () => {
    if (!workspaceKey) return;
    memoryStore = readLocalStore(scopedKey(STORAGE_KEY, workspaceKey));
    notifyLocalListeners();
  };
  window.addEventListener('storage', (event) => {
    if (workspaceKey && event.key === scopedKey(STORAGE_KEY, workspaceKey)) refreshFromCache();
  });
  window.addEventListener(CHANGE_EVENT, (event: Event) => {
    const detail = (event as CustomEvent<{ originId: string; workspaceKey?: string }>).detail;
    if (!detail || detail.originId === originId || detail.workspaceKey !== workspaceKey) return;
    refreshFromCache();
  });
}

export function useVerificationMap(): VerificationMap {
  const clientRoot = getClientWorkspaceRoot();
  const isLoadedRoot = loadedClientRoot === clientRoot;
  const snapshot = useSyncExternalStore(subscribe, getVerificationMap, () => EMPTY_MAP);
  useEffect(() => {
    if (!loadPromise || loadedClientRoot !== clientRoot) void reloadCitationVerificationsForWorkspace();
  }, [clientRoot]);
  return isLoadedRoot ? snapshot : EMPTY_MAP;
}

export function useCitationVerificationError(): string | null {
  const error = useSyncExternalStore(subscribe, () => verificationError, () => null);
  return loadedClientRoot === getClientWorkspaceRoot() ? error : null;
}
