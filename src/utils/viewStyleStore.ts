import { useEffect, useState } from 'react';

export type ResearchViewStyle = 'neural' | 'classic';

const STORAGE_KEY = 'srw-research-view-style-v1';
const listeners = new Set<() => void>();

function readInitial(): ResearchViewStyle {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === 'classic' ? 'classic' : 'neural';
  } catch {
    return 'neural';
  }
}

let currentStyle: ResearchViewStyle | null = null;

export function getResearchViewStyle(): ResearchViewStyle {
  if (!currentStyle) currentStyle = readInitial();
  return currentStyle;
}

export function setResearchViewStyle(next: ResearchViewStyle): void {
  currentStyle = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore storage errors
  }
  listeners.forEach((fn) => fn());
}

export function useResearchViewStyle(): [ResearchViewStyle, (next: ResearchViewStyle) => void] {
  const [style, setStyle] = useState<ResearchViewStyle>(() => getResearchViewStyle());
  useEffect(() => {
    const sync = () => setStyle(getResearchViewStyle());
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);
  return [style, setResearchViewStyle];
}
