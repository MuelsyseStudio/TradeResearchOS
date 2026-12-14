import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface UseVirtualWindowOptions {
  itemCount: number;
  itemHeight: number;
  overscan?: number;
  /** Minimum row count before virtualization activates (keeps small tables zero-overhead). */
  threshold?: number;
  scrollRef: React.RefObject<HTMLElement | null>;
  /** Fallback viewport height before ResizeObserver measures the scroll container. */
  defaultViewportHeight?: number;
  /** Optional header height offset inside the scroll container (e.g. sticky <thead>). */
  headerOffset?: number;
}

export interface VirtualWindowResult {
  isVirtualized: boolean;
  startIndex: number;
  endIndex: number;
  topPadding: number;
  bottomPadding: number;
  totalHeight: number;
}

export function useVirtualWindow({
  itemCount,
  itemHeight,
  overscan = 6,
  threshold = 60,
  scrollRef,
  defaultViewportHeight = 560,
  headerOffset = 0,
}: UseVirtualWindowOptions): VirtualWindowResult {
  const isVirtualized = itemCount > threshold && itemHeight > 0;
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(defaultViewportHeight);
  const [boundEl, setBoundEl] = useState<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);

  // Detect conditional mount/unmount or replacement of scrollRef.current across renders (e.g. tab switches)
  useEffect(() => {
    const nextEl = isVirtualized ? scrollRef.current : null;
    if (nextEl !== boundEl) {
      setBoundEl(nextEl);
    }
  });

  useEffect(() => {
    if (!isVirtualized || !boundEl) {
      setScrollTop(0);
      return;
    }
    const el = boundEl;

    const measure = () => {
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight);
      }
      setScrollTop(el.scrollTop);
    };
    measure();

    const onScroll = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        setScrollTop(el.scrollTop);
      });
    };

    el.addEventListener('scroll', onScroll, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (el.clientHeight > 0) {
          setViewportHeight(el.clientHeight);
        }
      });
      ro.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', onScroll);
      if (ro) ro.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [isVirtualized, boundEl]);

  return useMemo<VirtualWindowResult>(() => {
    const totalHeight = itemCount * itemHeight;
    if (!isVirtualized || itemCount === 0) {
      return {
        isVirtualized: false,
        startIndex: 0,
        endIndex: itemCount,
        topPadding: 0,
        bottomPadding: 0,
        totalHeight,
      };
    }
    const effectiveScroll = Math.max(0, scrollTop - headerOffset);
    const visibleCount = Math.max(1, Math.ceil(viewportHeight / itemHeight));
    const startIndex = Math.max(0, Math.floor(effectiveScroll / itemHeight) - overscan);
    const endIndex = Math.min(itemCount, startIndex + visibleCount + overscan * 2);
    const topPadding = startIndex * itemHeight;
    const bottomPadding = Math.max(0, (itemCount - endIndex) * itemHeight);
    return {
      isVirtualized: true,
      startIndex,
      endIndex,
      topPadding,
      bottomPadding,
      totalHeight,
    };
  }, [isVirtualized, itemCount, itemHeight, scrollTop, viewportHeight, overscan, headerOffset]);
}

export const VirtualTableSpacerRow: React.FC<{ colSpan: number; height: number }> = React.memo(
  ({ colSpan, height }) => {
    if (height <= 0) return null;
    return (
      <tr aria-hidden="true" style={{ height, pointerEvents: 'none' }}>
        <td colSpan={colSpan} style={{ height, padding: 0, border: 'none', background: 'transparent' }} />
      </tr>
    );
  }
);

export interface VirtualListProps<T> {
  items: readonly T[];
  itemHeight: number;
  renderItem: (item: T, index: number) => React.ReactNode;
  itemKey?: (item: T, index: number) => string | number;
  maxHeight?: number | string;
  height?: number | string;
  overscan?: number;
  threshold?: number;
  gap?: number;
  className?: string;
  style?: React.CSSProperties;
  empty?: React.ReactNode;
}

export function VirtualList<T>({
  items,
  itemHeight,
  renderItem,
  itemKey,
  maxHeight = 560,
  height,
  overscan = 5,
  threshold = 40,
  gap = 0,
  className,
  style,
  empty = null,
}: VirtualListProps<T>): React.ReactElement | null {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stride = itemHeight + gap;
  const win = useVirtualWindow({
    itemCount: items.length,
    itemHeight: stride,
    overscan,
    threshold,
    scrollRef,
    defaultViewportHeight: typeof maxHeight === 'number' ? maxHeight : 560,
  });

  const getKey = useCallback(
    (item: T, index: number) => (itemKey ? itemKey(item, index) : index),
    [itemKey]
  );

  if (items.length === 0) {
    return <>{empty}</>;
  }

  const slice = win.isVirtualized ? items.slice(win.startIndex, win.endIndex) : items;

  return (
    <div
      ref={scrollRef}
      className={className}
      style={{
        overflowY: 'auto',
        maxHeight: height !== undefined ? undefined : maxHeight,
        height,
        ...style,
      }}
    >
      <div
        style={{
          paddingTop: win.topPadding,
          paddingBottom: win.bottomPadding,
          display: 'flex',
          flexDirection: 'column',
          gap,
        }}
      >
        {slice.map((item, idx) => {
          const realIdx = win.isVirtualized ? win.startIndex + idx : idx;
          return <React.Fragment key={getKey(item, realIdx)}>{renderItem(item, realIdx)}</React.Fragment>;
        })}
      </div>
    </div>
  );
}
