export const MARKET_TEMP_STYLES = `
        .scroll-page > .mt-root.scroll-page,
        .scroll-page .mt-root.scroll-page {
          padding: 0;
          overflow: visible;
          flex: none;
        }
        .mt-canvas {
          display: flex;
          flex-direction: column;
          gap: 14px;
          width: 100%;
          min-width: 0;
        }
        .mt-stack {
          display: flex;
          flex-direction: column;
          gap: 14px;
          width: 100%;
          min-width: 0;
        }
        .mt-section {
          flex-shrink: 0;
          min-width: 0;
        }
        .mt-controls-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .mt-capsule-group {
          display: inline-flex;
          align-items: center;
          background: var(--bg-soft);
          border: 1px solid var(--border);
          border-radius: var(--radius-sm);
          padding: 2px;
          gap: 2px;
        }
        .mt-capsule-btn {
          border: 1px solid transparent;
          background: transparent;
          color: var(--text-secondary);
          font-size: 12px;
          font-weight: 600;
          padding: 4px 11px;
          border-radius: var(--radius-xs);
          cursor: pointer;
          white-space: nowrap;
          font-family: inherit;
          transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
        }
        .mt-capsule-btn:hover {
          color: var(--text);
          background: var(--bg-hover);
        }
        .mt-capsule-btn.active {
          background: var(--bg-elev);
          color: var(--navy);
          border-color: var(--border-strong);
        }
        .mt-mini-sort-btn {
          border: 1px solid transparent;
          background: transparent;
          color: var(--text-muted);
          font-size: 11px;
          font-weight: 600;
          padding: 3px 8px;
          border-radius: var(--radius-xs);
          cursor: pointer;
          font-family: inherit;
          white-space: nowrap;
          transition: background 0.12s ease, color 0.12s ease;
        }
        .mt-mini-sort-btn:hover {
          color: var(--text);
          background: var(--bg-hover);
        }
        .mt-mini-sort-btn.active {
          background: var(--navy-soft);
          color: var(--navy);
          border-color: color-mix(in srgb, var(--navy) 28%, transparent);
        }
        .mt-card-strip {
          display: flex;
          align-items: stretch;
          gap: 10px;
          overflow-x: auto;
          padding-bottom: 4px;
          scrollbar-width: thin;
        }
        .mt-index-card {
          flex: 0 0 226px;
          min-width: 212px;
          background: var(--bg-elev);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          padding: 11px 12px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          transition: border-color 0.14s ease, background 0.14s ease, transform 0.12s ease;
        }
        .mt-index-card:hover {
          border-color: var(--border-strong);
          background: var(--bg-hover);
        }
        .mt-live-card { color: var(--text); text-align: left; font: inherit; }
        .mt-live-reading { display: grid; gap: 6px; width: 100%; align-content: start; color: var(--text); }
        .mt-live-head, .mt-live-main { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
        .mt-live-head { flex-wrap: wrap; font-size: 13px; }
        .mt-live-head .badge { color: var(--navy); background: var(--navy-soft); font-size: 10px; }
        .mt-live-main { justify-content: flex-start; margin: 3px 0; }
        .mt-live-main span, .mt-live-reading small { font-size: 11px; color: var(--text-secondary); }
        .mt-live-main strong { font-size: 26px; color: var(--navy); line-height: 1.15; }
        .mt-live-scores { display: flex; flex-wrap: wrap; gap: 5px 10px; font-size: 11px; color: var(--text-secondary); }
        .mt-live-scores b { color: var(--text); font-variant-numeric: tabular-nums; }
        .mt-live-reading .mt-live-reason { color: var(--amber); }
        .mt-index-card.active {
          border-color: var(--navy);
          background: color-mix(in srgb, var(--navy) 6%, var(--bg-elev));
          box-shadow: inset 0 2px 0 var(--navy);
        }
        .mt-upgrade-btn {
          margin-top: 7px;
          width: 100%;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 4px;
          padding: 3px 6px;
          border-radius: var(--radius-xs);
          border: 1px dashed color-mix(in srgb, var(--teal) 45%, var(--border));
          background: color-mix(in srgb, var(--teal) 7%, transparent);
          color: var(--teal);
          font-size: 10.5px;
          font-weight: 600;
          cursor: pointer;
          font-family: inherit;
          transition: background 0.12s ease;
        }
        .mt-upgrade-btn:hover {
          background: color-mix(in srgb, var(--teal) 15%, transparent);
        }
        .mt-dual-bar {
          display: grid;
          grid-template-columns: minmax(0, 1.48fr) minmax(0, 1.04fr) minmax(248px, 0.9fr);
        }
        .mt-dual-cell {
          padding: 12px 15px;
          border-right: 1px solid var(--border);
          min-width: 0;
          display: flex;
          flex-direction: column;
          justify-content: center;
        }
        .mt-dual-cell:last-child {
          border-right: none;
        }
        .mt-dual-pos-cta {
          position: relative;
          cursor: pointer;
          transition: background 0.14s ease;
        }
        .mt-dual-pos-cta:hover {
          background: var(--bg-hover);
        }
        .mt-open-position {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 0;
          border: 0;
          background: transparent;
          color: var(--navy);
          font: inherit;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
        }
        .mt-open-position::after {
          content: '';
          position: absolute;
          inset: 0;
        }
        .mt-dual-pos-cta .module-help-trigger {
          position: relative;
          z-index: 1;
        }
        .mt-meter-track {
          width: 100%;
          height: 5px;
          border-radius: 99px;
          background: var(--bg-soft);
          overflow: hidden;
        }
        .mt-pbf-track {
          position: relative;
          width: 100%;
          height: 6px;
          border-radius: 99px;
          background: var(--bg-soft);
          overflow: hidden;
        }
        .mt-pbf-midtick {
          position: absolute;
          left: 50%;
          top: 0;
          bottom: 0;
          width: 1px;
          background: var(--border-strong);
          z-index: 2;
        }
        .mt-meter-fill {
          height: 100%;
          border-radius: 99px;
          transition: width 0.25s ease;
        }
        .mt-split-bar {
          width: 100%;
          height: 6px;
          border-radius: 99px;
          background: var(--bg-soft);
          overflow: hidden;
          display: flex;
        }
        .mt-mid-grid {
          display: grid;
          grid-template-columns: minmax(0, 1.85fr) minmax(260px, 1fr);
          gap: 12px;
          align-items: stretch;
        }
        .mt-bottom-grid {
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 12px;
          align-items: stretch;
        }
        .mt-sector-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 8px 12px;
          border-bottom: 1px solid var(--border);
          transition: background 0.12s ease;
        }
        .mt-sector-row:last-child {
          border-bottom: none;
        }
        .mt-sector-row:hover {
          background: var(--bg-hover);
        }
        .mt-index-pill {
          border: 1px solid var(--border);
          background: var(--bg-elev);
          color: var(--text-secondary);
          font-size: 11.5px;
          font-weight: 600;
          padding: 4px 9px;
          border-radius: var(--radius-xs);
          cursor: pointer;
          white-space: nowrap;
          font-family: inherit;
          transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
        }
        .mt-index-pill:hover {
          background: var(--bg-hover);
          color: var(--text);
        }
        .mt-index-pill.active {
          background: var(--navy-soft);
          border-color: var(--navy);
          color: var(--navy);
        }
        .mt-pos-grid {
          display: grid;
          grid-template-columns: minmax(0, 2.15fr) 376px;
          gap: 12px;
          align-items: start;
        }
        .mt-pos-sidebar {
          display: flex;
          flex-direction: column;
          gap: 10px;
          min-width: 0;
          position: sticky;
          top: 8px;
        }
        .mt-pos-deck {
          display: grid;
          grid-template-columns: minmax(0, 1.28fr) minmax(0, 1fr) minmax(0, 1fr);
          gap: 12px;
          align-items: start;
        }
        .mt-v2-metrics-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 6px;
        }
        .mt-v2-metric-box {
          padding: 6px 8px;
          border-radius: var(--radius-xs);
          background: var(--bg-soft);
          border: 1px solid var(--border);
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .mt-v2-metric-label {
          font-size: 10px;
          color: var(--text-muted);
          font-weight: 600;
        }
        .mt-v2-metric-val {
          font-size: 13.5px;
          font-weight: 800;
          color: var(--text);
          line-height: 1.2;
        }
        .mt-v2-metric-sub {
          font-size: 9.5px;
          color: var(--text-muted);
          line-height: 1.35;
        }
        .mt-calc-result-box {
          padding: 7px 8px;
          border-radius: var(--radius-xs);
          background: var(--bg-soft);
          border: 1px solid var(--border);
          text-align: center;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .mt-regime-auto-btn {
          width: 100%;
          border: 1px solid var(--border);
          background: var(--bg-elev);
          color: var(--text-secondary);
          border-radius: var(--radius-xs);
          padding: 6px 9px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          font-family: inherit;
          transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        .mt-regime-auto-btn:hover {
          background: var(--bg-hover);
          color: var(--text);
        }
        .mt-regime-auto-btn.active {
          background: var(--navy-soft);
          border-color: var(--navy);
          color: var(--navy);
        }
        .mt-dd-tier-btn {
          border: 1px solid var(--border);
          background: var(--bg-elev);
          color: var(--text-secondary);
          border-radius: var(--radius-xs);
          padding: 5px 4px;
          cursor: pointer;
          text-align: center;
          font-family: inherit;
          transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        .mt-dd-tier-btn:hover {
          background: var(--bg-hover);
          color: var(--text);
        }
        .mt-dd-tier-btn.active {
          background: color-mix(in srgb, var(--amber) 14%, var(--bg-elev));
          border-color: var(--amber);
          color: var(--amber);
        }
        .mt-dd-tier-btn.active-navy {
          background: var(--navy-soft);
          border-color: var(--navy);
          color: var(--navy);
        }
        .mt-accordion-btn {
          width: 100%;
          padding: 10px 14px;
          background: transparent;
          border: none;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          color: var(--text);
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          font-family: inherit;
          transition: background 0.12s ease;
        }
        .mt-accordion-btn:hover {
          background: var(--bg-hover);
        }
        @media (max-width: 1280px) {
          .mt-dual-bar {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }
          .mt-dual-cell:nth-child(2) {
            border-right: none;
          }
          .mt-dual-cell:nth-child(3) {
            grid-column: 1 / -1;
            border-right: none;
            border-top: 1px solid var(--border);
          }
          .mt-bottom-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }
          .mt-pos-deck {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }
          .mt-pos-deck > :last-child {
            grid-column: 1 / -1;
          }
        }
        @media (max-width: 1140px) {
          .mt-pos-grid {
            grid-template-columns: minmax(0, 1fr);
          }
          .mt-pos-sidebar {
            position: static;
          }
        }
        @media (max-width: 1040px) {
          .mt-mid-grid {
            grid-template-columns: minmax(0, 1fr);
          }
        }
        @media (max-width: 820px) {
          .mt-dual-bar,
          .mt-bottom-grid,
          .mt-pos-deck {
            grid-template-columns: minmax(0, 1fr);
          }
          .mt-pos-deck > :last-child {
            grid-column: auto;
          }
          .mt-dual-cell {
            border-right: none;
            border-bottom: 1px solid var(--border);
          }
          .mt-dual-cell:last-child {
            border-bottom: none;
            grid-column: auto;
            border-top: none;
          }
        }
`;
