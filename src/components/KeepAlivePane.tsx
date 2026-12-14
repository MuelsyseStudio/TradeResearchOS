import React, { createContext, useContext } from 'react';

export const PaneActiveContext = createContext<boolean>(true);

export function usePaneActive(): boolean {
  return useContext(PaneActiveContext);
}

export interface KeepAlivePaneProps {
  active: boolean;
  className?: string;
  style?: React.CSSProperties;
  activeDisplay?: React.CSSProperties['display'];
  children: React.ReactNode;
}

const KeepAlivePaneInner: React.FC<KeepAlivePaneProps> = ({
  active,
  className,
  style,
  activeDisplay = 'flex',
  children,
}) => {
  return (
    <PaneActiveContext.Provider value={active}>
      <div
        className={className}
        data-active={active ? 'true' : 'false'}
        style={{
          ...style,
          display: active ? activeDisplay : 'none',
        }}
      >
        {children}
      </div>
    </PaneActiveContext.Provider>
  );
};

/**
 * Keep-alive pane wrapper that hides inactive tabs with `display: none` and freezes
 * subtree re-renders while `prev.active === false && next.active === false`.
 * Switching back to `active === true` immediately unfreezes and renders the latest props.
 */
export const KeepAlivePane = React.memo(KeepAlivePaneInner, (prev, next) => {
  if (!prev.active && !next.active) {
    return true;
  }
  return (
    prev.active === next.active &&
    prev.className === next.className &&
    prev.activeDisplay === next.activeDisplay &&
    prev.style === next.style &&
    prev.children === next.children
  );
});

KeepAlivePane.displayName = 'KeepAlivePane';
