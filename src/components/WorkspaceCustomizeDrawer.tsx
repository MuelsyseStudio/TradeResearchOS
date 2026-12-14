import React, { useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  Download,
  Eye,
  EyeOff,
  Globe,
  LayoutGrid,
  Palette,
  Pin,
  Plus,
  RotateCcw,
  Sliders,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type { ActiveTab, WorkbenchMode } from '../types';
import { RESEARCH_ONLY_MODE } from '../config/edition';
import { useI18n } from '../i18n';
import {
  DASHBOARD_WIDGET_REGISTRY,
  DEFAULT_UI_CUSTOMIZATION,
  MODULE_MAP,
  MODULE_PRESETS,
  MODULE_REGISTRY,
  SHELL_LAYOUTS,
  UI_THEMES,
  exportUiCustomizationJson,
  parseUiCustomizationJson,
  type DashboardWidgetId,
  type ShellLayoutId,
  type UiCustomizationState,
  type WatchlistViewMode,
} from '../config/uiCustomization';
import { ModuleIcon } from './ModuleIcon';

interface WorkspaceCustomizeDrawerProps {
  open: boolean;
  initialTab?: 'themes' | 'layouts' | 'modules';
  state: UiCustomizationState;
  workbenchMode: WorkbenchMode;
  focusProMode: boolean;
  partnerForceFocus?: boolean;
  slimeHidden: boolean;
  onChangeState: (next: UiCustomizationState) => void;
  onToggleFocusProMode: () => void;
  onToggleSlimeHidden: () => void;
  onOpenBrandModal: () => void;
  onClose: () => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

const LayoutWireframe: React.FC<{ layoutId: ShellLayoutId; active: boolean }> = ({ layoutId, active }) => {
  const stroke = active ? 'var(--navy)' : 'var(--border-strong)';
  const accent = active ? 'var(--navy)' : 'var(--text-muted)';
  const soft = active ? 'var(--navy-soft)' : 'var(--bg-soft)';
  return (
    <svg viewBox="0 0 112 64" width="100%" height="58" style={{ display: 'block', borderRadius: 5, background: 'var(--bg)', border: `1px solid ${stroke}` }}>
      {layoutId === 'sidebar' && (
        <>
          <rect x="2" y="2" width="24" height="60" rx="2" fill={soft} />
          <rect x="6" y="8" width="16" height="4" rx="1.5" fill={accent} />
          <rect x="6" y="16" width="14" height="3" rx="1" fill={stroke} />
          <rect x="6" y="22" width="16" height="3" rx="1" fill={stroke} />
          <rect x="6" y="28" width="12" height="3" rx="1" fill={stroke} />
          <rect x="29" y="2" width="81" height="10" rx="2" fill={soft} />
          <rect x="29" y="15" width="81" height="47" rx="2" fill="var(--bg-elev)" stroke={stroke} strokeWidth="0.7" />
        </>
      )}
      {layoutId === 'tv_terminal' && (
        <>
          <rect x="2" y="2" width="108" height="10" rx="2" fill={soft} />
          <rect x="6" y="5" width="14" height="4" rx="1.5" fill={accent} />
          <rect x="24" y="5" width="14" height="4" rx="1.5" fill={stroke} />
          <rect x="42" y="5" width="14" height="4" rx="1.5" fill={stroke} />
          <rect x="2" y="15" width="11" height="47" rx="2" fill={soft} />
          <circle cx="7.5" cy="22" r="2.2" fill={accent} />
          <circle cx="7.5" cy="31" r="2.2" fill={stroke} />
          <circle cx="7.5" cy="40" r="2.2" fill={stroke} />
          <rect x="16" y="15" width="94" height="47" rx="2" fill="var(--bg-elev)" stroke={stroke} strokeWidth="0.7" />
        </>
      )}
      {layoutId === 'topnav' && (
        <>
          <rect x="2" y="2" width="108" height="9" rx="2" fill={soft} />
          <rect x="2" y="13" width="108" height="8" rx="2" fill={soft} />
          <rect x="6" y="15.5" width="16" height="3" rx="1" fill={accent} />
          <rect x="26" y="15.5" width="16" height="3" rx="1" fill={stroke} />
          <rect x="46" y="15.5" width="16" height="3" rx="1" fill={stroke} />
          <rect x="2" y="24" width="108" height="38" rx="2" fill="var(--bg-elev)" stroke={stroke} strokeWidth="0.7" />
        </>
      )}
      {layoutId === 'zen' && (
        <>
          <rect x="2" y="2" width="108" height="60" rx="2" fill="var(--bg-elev)" stroke={stroke} strokeWidth="0.7" />
          <rect x="74" y="6" width="32" height="8" rx="4" fill={soft} stroke={accent} strokeWidth="0.9" />
          <circle cx="81" cy="10" r="1.8" fill={accent} />
          <rect x="86" y="8.8" width="15" height="2.4" rx="1" fill={accent} />
        </>
      )}
    </svg>
  );
};

export const WorkspaceCustomizeDrawer: React.FC<WorkspaceCustomizeDrawerProps> = ({
  open,
  initialTab = 'themes',
  state,
  workbenchMode,
  focusProMode,
  partnerForceFocus = false,
  slimeHidden,
  onChangeState,
  onToggleFocusProMode,
  onToggleSlimeHidden,
  onOpenBrandModal,
  onClose,
  onToast,
}) => {
  const { lang, colorConvention, toggleColorConvention, t } = useI18n();
  const [tab, setTab] = useState<'themes' | 'layouts' | 'modules'>(initialTab);
  const [editMode, setEditMode] = useState<WorkbenchMode>(RESEARCH_ONLY_MODE ? 'research' : workbenchMode);
  const importRef = useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (open) {
      setTab(initialTab);
      setEditMode(RESEARCH_ONLY_MODE ? 'research' : workbenchMode);
    }
  }, [open, initialTab, workbenchMode]);

  if (!open) return null;

  const activeList = state.enabledModules[editMode] || [];
  const availableToAdd = MODULE_REGISTRY.filter((m) => !activeList.includes(m.id));

  const updateEnabled = (nextList: ActiveTab[]) => {
    if (nextList.length === 0) {
      onToast(t('至少需保留 1 个功能模块', 'Keep at least 1 module enabled'), 'warning');
      return;
    }
    onChangeState({
      ...state,
      enabledModules: {
        ...state.enabledModules,
        [editMode]: nextList,
      },
    });
  };

  const moveModule = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= activeList.length) return;
    const next = [...activeList];
    const [picked] = next.splice(idx, 1);
    next.splice(target, 0, picked);
    updateEnabled(next);
  };

  const togglePin = (id: ActiveTab) => {
    const exists = state.pinnedModules.includes(id);
    const nextPinned = exists
      ? state.pinnedModules.filter((x) => x !== id)
      : [...state.pinnedModules, id].slice(0, 8);
    onChangeState({ ...state, pinnedModules: nextPinned });
  };

  const toggleWidgetVisible = (id: DashboardWidgetId) => {
    onChangeState({
      ...state,
      dashboardWidgets: state.dashboardWidgets.map((w) =>
        w.id === id ? { ...w, visible: !w.visible } : w
      ),
    });
  };

  const moveWidget = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= state.dashboardWidgets.length) return;
    const next = [...state.dashboardWidgets];
    const [picked] = next.splice(idx, 1);
    next.splice(target, 0, picked);
    onChangeState({ ...state, dashboardWidgets: next });
  };

  const handleExportJson = () => {
    const json = exportUiCustomizationJson(state);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `srw-ui-workspace-${state.themeId}-${state.layoutId}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    onToast(t('已导出外观、布局与模块配置 JSON 模板', 'Exported UI customization JSON template'), 'success');
  };

  const handleImportJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = parseUiCustomizationJson(String(reader.result || ''));
        onChangeState(parsed);
        onToast(t('已成功导入并应用自定义外观与模块方案！', 'Imported and applied workspace customization!'), 'success');
      } catch (err: any) {
        onToast(`${t('导入失败：', 'Import failed: ')}${err.message}`, 'error');
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  return (
    <div className="customize-drawer-backdrop" onClick={onClose}>
      <div className="customize-drawer" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div
          style={{
            padding: '12px 16px',
            borderBottom: '1px solid var(--border)',
            background: 'var(--bg-sidebar)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sliders size={16} color="var(--navy)" />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--text)' }}>
                {t('外观风格 · 页面布局 · 功能模块定制', 'Theme, Layout & Module Studio')}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('所有更改实时生效并本地持久化，支持一键导出复用', 'Changes apply live and persist locally')}
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} title="Esc">
            <X size={16} />
          </button>
        </div>

        {/* Sub-Tabs */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4, padding: '8px 12px', borderBottom: '1px solid var(--border)', background: 'var(--bg-soft)' }}>
          {[
            { id: 'themes' as const, icon: <Palette size={13} />, label: t('风格主题', 'Themes') },
            { id: 'layouts' as const, icon: <LayoutGrid size={13} />, label: t('页面布局', 'Layouts') },
            { id: 'modules' as const, icon: <Sparkles size={13} />, label: t('增删模块', 'Modules') },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              className={`btn btn-sm ${tab === item.id ? 'btn-primary' : 'btn-ghost'}`}
              style={{ justifyContent: 'center', fontSize: 12 }}
              onClick={() => setTab(item.id)}
            >
              {item.icon} {item.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {tab === 'themes' && (
            <>
              <div>
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8, color: 'var(--text)' }}>
                  {t('选择界面视觉风格（全站控件 + K 线/分时画布同步）', 'Visual Theme (Synced with K-Line & Intraday Canvas)')}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 9 }}>
                  {UI_THEMES.map((th) => {
                    const active = state.themeId === th.id;
                    return (
                      <button
                        key={th.id}
                        type="button"
                        onClick={() => onChangeState({ ...state, themeId: th.id })}
                        style={{
                          textAlign: 'left',
                          cursor: 'pointer',
                          padding: 10,
                          borderRadius: 8,
                          border: active ? '2px solid var(--navy)' : '1px solid var(--border-strong)',
                          background: active ? 'var(--navy-soft)' : 'var(--bg-elev)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 7,
                        }}
                      >
                        {/* Mini TradingView-style swatch preview */}
                        <div
                          style={{
                            height: 44,
                            borderRadius: 5,
                            background: th.swatches.bg,
                            border: `1px solid ${th.swatches.border}`,
                            padding: 5,
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'space-between',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <div style={{ display: 'flex', gap: 3 }}>
                              <span style={{ width: 14, height: 4, borderRadius: 2, background: th.swatches.accent }} />
                              <span style={{ width: 10, height: 4, borderRadius: 2, background: th.swatches.border }} />
                            </div>
                            <span style={{ width: 6, height: 6, borderRadius: '50%', background: th.swatches.accent }} />
                          </div>
                          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 18 }}>
                            <span style={{ width: 4, height: 10, background: '#f23645', borderRadius: 1 }} />
                            <span style={{ width: 4, height: 15, background: '#089981', borderRadius: 1 }} />
                            <span style={{ width: 4, height: 8, background: '#089981', borderRadius: 1 }} />
                            <span style={{ width: 4, height: 14, background: '#f23645', borderRadius: 1 }} />
                            <span style={{ width: 4, height: 17, background: '#f23645', borderRadius: 1 }} />
                            <span style={{ flex: 1, height: 10, borderRadius: 2, background: th.swatches.surface, border: `1px solid ${th.swatches.border}` }} />
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                          <strong style={{ fontSize: 12.5, color: 'var(--text)' }}>
                            {lang === 'en' ? th.labelEn : th.labelZh}
                          </strong>
                          {active && <Check size={14} color="var(--navy)" />}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                          {lang === 'en' ? th.descEn : th.descZh}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="panel panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontWeight: 700, fontSize: 12.5, color: 'var(--text)' }}>
                  {t('阅读密度与行情配色', 'Information Density & Market Colors')}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>{t('全局信息密度', 'UI Density')}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {t('紧凑档适合高频盯盘，一屏多看约 35% 数据', 'Compact density fits ~35% more rows on screen')}
                    </div>
                  </div>
                  <div className="seg-tabs">
                    <button
                      type="button"
                      className={`seg-tab ${state.density === 'compact' ? 'active' : ''}`}
                      style={{ padding: '3px 9px', fontSize: 11.5 }}
                      onClick={() => onChangeState({ ...state, density: 'compact' })}
                    >
                      {t('紧凑盯盘', 'Compact')}
                    </button>
                    <button
                      type="button"
                      className={`seg-tab ${state.density === 'comfort' ? 'active' : ''}`}
                      style={{ padding: '3px 9px', fontSize: 11.5 }}
                      onClick={() => onChangeState({ ...state, density: 'comfort' })}
                    >
                      {t('舒适投研', 'Comfort')}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Globe size={14} color="var(--navy)" /> {t('涨跌色习惯（全站 + K 线联动）', 'Up/Down Color Convention')}
                  </span>
                  <button type="button" className="btn btn-sm" onClick={toggleColorConvention}>
                    {colorConvention === 'global_green_up' ? '绿涨红跌 (Global)' : '红涨绿跌 (A股/CN)'}
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <EyeOff size={14} color="var(--navy)" /> {t('机构专注专业模式', 'Institutional Focus Mode')}
                  </span>
                  <button
                    type="button"
                    className={`btn btn-sm ${focusProMode ? 'btn-primary' : ''}`}
                    disabled={partnerForceFocus}
                    onClick={onToggleFocusProMode}
                  >
                    {partnerForceFocus ? t('机构锁定', 'Locked') : focusProMode ? t('已开启', 'ON') : t('关闭', 'OFF')}
                  </button>
                </div>
              </div>
            </>
          )}

          {tab === 'layouts' && (
            <>
              <div>
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8, color: 'var(--text)' }}>
                  {t('选择全局工作台布局结构（快捷键 Alt+L 轮切）', 'Workspace Shell Layout (Alt+L to cycle)')}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 9 }}>
                  {SHELL_LAYOUTS.map((ly) => {
                    const active = state.layoutId === ly.id;
                    return (
                      <button
                        key={ly.id}
                        type="button"
                        onClick={() => onChangeState({ ...state, layoutId: ly.id })}
                        style={{
                          textAlign: 'left',
                          cursor: 'pointer',
                          padding: 10,
                          borderRadius: 8,
                          border: active ? '2px solid var(--navy)' : '1px solid var(--border-strong)',
                          background: active ? 'var(--navy-soft)' : 'var(--bg-elev)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 7,
                        }}
                      >
                        <LayoutWireframe layoutId={ly.id} active={active} />
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                          <strong style={{ fontSize: 12.5, color: 'var(--text)' }}>
                            {lang === 'en' ? ly.labelEn : ly.labelZh}
                          </strong>
                          {active && <Check size={14} color="var(--navy)" />}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                          {lang === 'en' ? ly.descEn : ly.descZh}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="panel panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontWeight: 700, fontSize: 12.5 }}>
                  {t('行情页默认看盘视图', 'Default Global Markets View')}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                  {(
                    [
                      ['tv_split', 'TradingView 盯盘', 'TV Split'],
                      ['cards', '分时卡片', 'Cards'],
                      ['table', '高密列表', 'Table'],
                    ] as [WatchlistViewMode, string, string][]
                  ).map(([vm, zh, en]) => (
                    <button
                      key={vm}
                      type="button"
                      className={`btn btn-sm ${state.watchlistDefaultView === vm ? 'btn-primary' : ''}`}
                      style={{ justifyContent: 'center', fontSize: 11.5 }}
                      onClick={() => onChangeState({ ...state, watchlistDefaultView: vm })}
                    >
                      {lang === 'en' ? en : zh}
                    </button>
                  ))}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {t('提示：「TradingView 盯盘」采用左侧超大联动 K 线+分时主图 + 右侧紧凑自选列，支持 ↑↓ 键盘极速切股。', 'TV Split puts an expanded linked K-line chart on the left with a compact watchlist rail on the right.')}
                </div>
              </div>

              <div className="panel panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {!focusProMode && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <Bot size={14} color="var(--teal)" /> {t('右下角悬浮 Bot 挂件', 'Floating Mascot Widget')}
                    </span>
                    <button type="button" className="btn btn-sm" onClick={onToggleSlimeHidden}>
                      {slimeHidden ? t('已隐藏', 'Hidden') : t('显示中', 'Visible')}
                    </button>
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Palette size={14} color="var(--navy)" /> {t('工作台左上角品牌与标题', 'Workbench Brand & Title')}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      onClose();
                      onOpenBrandModal();
                    }}
                  >
                    {t('品牌定制', 'Customize')}
                  </button>
                </div>
              </div>
            </>
          )}

          {tab === 'modules' && (
            <>
              {/* 4 套一键场景预设 */}
              <div>
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
                  {t('一键套用场景预设方案', 'One-Click Workspace Presets')}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  {MODULE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="btn btn-sm"
                      style={{
                        height: 'auto',
                        padding: '7px 9px',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: 2,
                        textAlign: 'left',
                      }}
                      onClick={() => {
                        onChangeState({
                          ...state,
                          ...(preset.recommendedLayout ? { layoutId: preset.recommendedLayout } : {}),
                          enabledModules: {
                            research: [...preset.modules.research],
                            short_term: [...preset.modules.short_term],
                          },
                        });
                        onToast(`已套用「${preset.labelZh}」模块组合`, 'success');
                      }}
                    >
                      <strong style={{ fontSize: 12 }}>{lang === 'en' ? preset.labelEn : preset.labelZh}</strong>
                      <span style={{ fontSize: 10.5, color: 'var(--text-muted)', whiteSpace: 'normal', lineHeight: 1.35 }}>
                        {lang === 'en' ? preset.descEn : preset.descZh}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {/* 切换正在编辑的导航模式 */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ fontSize: 12.5 }}>
                  {t('当前导航栏已启用模块', 'Active Navigation Modules')} ({activeList.length})
                </strong>
                {!RESEARCH_ONLY_MODE && (
                  <div className="seg-tabs">
                    <button
                      type="button"
                      className={`seg-tab ${editMode === 'research' ? 'active' : ''}`}
                      style={{ padding: '2px 8px', fontSize: 11.5 }}
                      onClick={() => setEditMode('research')}
                    >
                      {t('投研模式', 'Research')}
                    </button>
                    <button
                      type="button"
                      className={`seg-tab ${editMode === 'short_term' ? 'active' : ''}`}
                      style={{ padding: '2px 8px', fontSize: 11.5 }}
                      onClick={() => setEditMode('short_term')}
                    >
                      {t('短线模式', 'Short-Term')}
                    </button>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {activeList.map((modId, idx) => {
                  const def = MODULE_MAP[modId];
                  if (!def) return null;
                  const pinned = state.pinnedModules.includes(modId);
                  return (
                    <div
                      key={modId}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        padding: '6px 9px',
                        borderRadius: 7,
                        background: 'var(--bg-soft)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                        <span style={{ color: 'var(--navy)', display: 'inline-flex', flexShrink: 0 }}>
                          <ModuleIcon iconKey={def.iconKey} size={14} />
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {lang === 'en' ? def.labelEn : def.labelZh}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: 3, color: pinned ? 'var(--navy)' : 'var(--text-muted)' }}
                          onClick={() => togglePin(modId)}
                          title={pinned ? '取消固定至极窄左轨' : '固定到 TradingView 左轨快捷区'}
                        >
                          <Pin size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: 3 }}
                          disabled={idx === 0}
                          onClick={() => moveModule(idx, -1)}
                          title="上移"
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: 3 }}
                          disabled={idx === activeList.length - 1}
                          onClick={() => moveModule(idx, 1)}
                          title="下移"
                        >
                          <ArrowDown size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: 3, color: 'var(--crimson)' }}
                          disabled={activeList.length <= 1}
                          onClick={() => updateEnabled(activeList.filter((x) => x !== modId))}
                          title="从导航栏移除（不删数据，Ctrl+K 仍可随时打开）"
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 可增添模块池 */}
              <div>
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
                  {RESEARCH_ONLY_MODE
                    ? t('可添加投研功能模块', 'Available Research Modules')
                    : t('可添加功能模块（支持跨投研/短线自由混搭）', 'Available Modules to Add (Cross-Mode Mix)')}{' '}
                  ({availableToAdd.length})
                </div>
                {availableToAdd.length === 0 ? (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '8px 10px', borderRadius: 7, border: '1px dashed var(--border)' }}>
                    {t(`全部 ${MODULE_REGISTRY.length} 个功能模块已添加到当前导航栏。`, `All ${MODULE_REGISTRY.length} modules are currently enabled.`)}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    {availableToAdd.map((def) => (
                      <div
                        key={def.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          padding: '6px 9px',
                          borderRadius: 7,
                          border: '1px dashed var(--border-strong)',
                          background: 'var(--bg-elev)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                          <span style={{ color: 'var(--text-muted)', display: 'inline-flex', flexShrink: 0 }}>
                            <ModuleIcon iconKey={def.iconKey} size={14} />
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12, fontWeight: 600 }}>
                              {lang === 'en' ? def.labelEn : def.labelZh}
                            </div>
                            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {lang === 'en' ? def.descEn : def.descZh}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: '2px 8px', fontSize: 11, flexShrink: 0 }}
                          onClick={() => updateEnabled([...activeList, def.id])}
                        >
                          <Plus size={11} /> {t('添加', 'Add')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 首页驾驶舱卡片区块显隐与排序 */}
              <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
                  {t('首页「研究总览驾驶舱」卡片显隐与排序', 'Dashboard Cockpit Widget Visibility & Order')}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {state.dashboardWidgets.map((w, idx) => {
                    const meta = DASHBOARD_WIDGET_REGISTRY.find((x) => x.id === w.id);
                    if (!meta) return null;
                    return (
                      <div
                        key={w.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                          padding: '5px 8px',
                          borderRadius: 7,
                          background: w.visible ? 'var(--bg-soft)' : 'transparent',
                          border: '1px solid var(--border)',
                          opacity: w.visible ? 1 : 0.62,
                        }}
                      >
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '2px 4px', flex: 1, justifyContent: 'flex-start', fontSize: 12 }}
                          onClick={() => toggleWidgetVisible(w.id)}
                        >
                          {w.visible ? <Eye size={13} color="var(--navy)" /> : <EyeOff size={13} color="var(--text-muted)" />}
                          <span>{lang === 'en' ? meta.labelEn : meta.labelZh}</span>
                        </button>
                        <div style={{ display: 'flex', gap: 2 }}>
                          <button type="button" className="btn btn-ghost btn-sm" style={{ padding: 3 }} disabled={idx === 0} onClick={() => moveWidget(idx, -1)}>
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ padding: 3 }}
                            disabled={idx === state.dashboardWidgets.length - 1}
                            onClick={() => moveWidget(idx, 1)}
                          >
                            <ArrowDown size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer: Export / Import JSON & Reset */}
        <div
          style={{
            padding: '10px 14px',
            borderTop: '1px solid var(--border)',
            background: 'var(--bg-sidebar)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            flexWrap: 'wrap',
          }}
        >
          <input ref={importRef} type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={handleImportJson} />
          <div style={{ display: 'flex', gap: 5 }}>
            <button type="button" className="btn btn-sm" style={{ fontSize: 11.5 }} onClick={handleExportJson}>
              <Download size={12} /> {t('导出模板', 'Export')}
            </button>
            <button type="button" className="btn btn-sm" style={{ fontSize: 11.5 }} onClick={() => importRef.current?.click()}>
              <Upload size={12} /> {t('导入模板', 'Import')}
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ fontSize: 11.5, color: 'var(--text-muted)' }}
            onClick={() => {
              onChangeState({ ...DEFAULT_UI_CUSTOMIZATION });
              onToast(t('已恢复默认外观、布局与全部功能模块', 'Restored default theme, layout & modules'), 'info');
            }}
          >
            <RotateCcw size={12} /> {t('恢复默认', 'Reset')}
          </button>
        </div>
      </div>
    </div>
  );
};
