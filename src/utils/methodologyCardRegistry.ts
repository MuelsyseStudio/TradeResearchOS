export const METHODOLOGY_CARDS_UPDATED_EVENT = 'srw:methodology-cards-updated';

const GLOBAL_KEY = '__srwAvailableMethodologyCardIds';

export function normalizeMethodologyCardId(id: string | null | undefined): string {
  return String(id || '').trim().replace(/^M:/i, '');
}

export function setAvailableMethodologyCardIds(ids: string[] | null | undefined): void {
  const g = globalThis as Record<string, any>;
  if (!ids) {
    g[GLOBAL_KEY] = null;
  } else {
    g[GLOBAL_KEY] = new Set(ids.map((id) => normalizeMethodologyCardId(id)).filter(Boolean));
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(METHODOLOGY_CARDS_UPDATED_EVENT));
  }
}

export function getAvailableMethodologyCardIds(): Set<string> | null {
  return ((globalThis as Record<string, any>)[GLOBAL_KEY] as Set<string> | null) ?? null;
}
