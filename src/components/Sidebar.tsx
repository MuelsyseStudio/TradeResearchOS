import React from 'react';
import {
  BookOpen,
  FolderGit2,
  Maximize2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  Sliders,
  Zap,
} from 'lucide-react';
import type { ActiveTab, AuditReport, BrandProfile, WorkbenchMode, WorkspaceData } from '../types';
import { RESEARCH_ONLY_MODE } from '../config/edition';
import { useI18n } from '../i18n';
import {
  DEFAULT_RESEARCH_MODULES,
  DEFAULT_SHORT_TERM_MODULES,
  MODULE_MAP,
} from '../config/uiCustomization';
import { BrandMark } from './BrandMark';
import { ModuleIcon } from './ModuleIcon';
import type { UserRolePreset } from './RoleOnboardingModal';

interface SidebarProps {
  workbenchMode: WorkbenchMode;
  onChangeWorkbenchMode: (mode: WorkbenchMode) => void;
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  enabledModules?: ActiveTab[];
  workspace: WorkspaceData;
  audit: AuditReport | null;
  techAlertCount?: number | null;
  intelPendingCount?: number | null;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onReload: () => void;
  reloading: boolean;
  activeWorkspaceLabel?: string;
  onOpenWorkspaceModal?: () => void;
  brandProfile?: BrandProfile | null;
  onOpenBrandModal?: () => void;
  onOpenFullscreenStock?: (secidOrQuery?: string) => void;
  onOpenCustomize?: (tab?: 'themes' | 'layouts' | 'modules') => void;
  rolePreset?: UserRolePreset;
  focusProMode?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onOpenRoleWizard?: () => void;
  onToggleFocusProMode?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  workbenchMode,
  onChangeWorkbenchMode,
  activeTab,
  onSelectTab,
  enabledModules,
  workspace,
  audit,
  techAlertCount = null,
  intelPendingCount = null,
  onReload,
  reloading,
  activeWorkspaceLabel,
  onOpenWorkspaceModal,
  brandProfile,
  onOpenBrandModal,
  onOpenFullscreenStock,
  onOpenCustomize,
  focusProMode = false,
  collapsed = false,
  onToggleCollapse,
}) => {
  const { lang, t } = useI18n();
  const issueAlertCount = (audit?.summary.errorCount || 0) + (audit?.summary.warningCount || 0);

  const visibleModules =
    enabledModules && enabledModules.length > 0
      ? enabledModules
      : workbenchMode === 'short_term'
      ? DEFAULT_SHORT_TERM_MODULES
      : DEFAULT_RESEARCH_MODULES;

  // 仅保留真实动态计数与预警数，移除所有装饰性彩色药丸标签
  const renderBadge = (id: ActiveTab) => {
    if (id === 'technical') {
      if (techAlertCount != null && techAlertCount > 0) {
        return (
          <span className="nav-badge" style={{ color: 'var(--crimson)' }}>
            {techAlertCount}
          </span>
        );
      }
      return null;
    }
    if (id === 'intel') {
      if (intelPendingCount != null && intelPendingCount > 0) {
        return (
          <span className="nav-badge" style={{ color: 'var(--crimson)' }}>
            {intelPendingCount}
          </span>
        );
      }
      return null;
    }
    if (id === 'methodology') return <span className="nav-badge">{workspace.methodology.stats.activeCount}</span>;
    if (id === 'cognition') return <span className="nav-badge">{workspace.cognition.stats.totalCount}</span>;
    if (id === 'ledger') return <span className="nav-badge">{workspace.ledger.stats.dailyReviewCount}</span>;
    if (id === 'maintenance' && issueAlertCount > 0) {
      return (
        <span
          className="nav-badge"
          style={{
            color: audit?.summary.errorCount ? 'var(--crimson)' : 'var(--amber)',
          }}
        >
          {issueAlertCount}
        </span>
      );
    }
    return null;
  };

  return (
    <aside className={`sidebar${collapsed ? ' sidebar-collapsed' : ''}`}>
      <div style={{ width: '100%' }}>
        <div className="sidebar-brand-wrap">
          <div
            className="brand-block"
            onClick={onOpenBrandModal}
            role={onOpenBrandModal ? 'button' : undefined}
            tabIndex={onOpenBrandModal ? 0 : undefined}
            title={t('点击自定义工作台左上角图标、标题与风格', 'Click to customize brand icon, title & style')}
            style={{ cursor: onOpenBrandModal ? 'pointer' : 'default', position: 'relative', flex: collapsed ? '0 0 auto' : 1, minWidth: 0 }}
          >
            <div className="brand-row" style={{ alignItems: 'center' }}>
              <BrandMark profile={brandProfile} size={collapsed ? 30 : 34} institutional={focusProMode} />
              <div className="brand-text-col" style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <div
                    className="brand-title"
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {brandProfile?.title || t('二级投研工作台', 'Alpha Research Desk')}
                  </div>
                  {onOpenBrandModal && (
                    <Pencil size={11} style={{ color: 'var(--text-muted)', opacity: 0.72, flexShrink: 0 }} />
                  )}
                </div>
                <div
                  className="brand-sub"
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {brandProfile?.subtitle || t('三库闭环 · 日常维护与复盘', '3-Library Research & Trading OS')}
                </div>
              </div>
            </div>
          </div>
          {!collapsed && onToggleCollapse && (
            <button
              type="button"
              className="btn btn-ghost btn-sm sidebar-collapse-desktop-btn"
              style={{ padding: 4, flexShrink: 0, alignSelf: 'flex-start' }}
              onClick={onToggleCollapse}
              title={t('折叠为 56px 极窄图标栏 (Alt+B)', 'Collapse sidebar to 56px rail (Alt+B)')}
            >
              <PanelLeftClose size={15} />
            </button>
          )}
        </div>

        {collapsed && onToggleCollapse && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ width: 42, justifyContent: 'center', padding: '5px 0', margin: '4px auto 6px', display: 'flex' }}
            onClick={onToggleCollapse}
            title={t('展开完整侧边导航栏 (Alt+B)', 'Expand sidebar (Alt+B)')}
          >
            <PanelLeftOpen size={15} />
          </button>
        )}

        {/* Connected Segmented Mode Switcher (hidden in Research-Only Lite edition) */}
        {!RESEARCH_ONLY_MODE && (
          <div
            className="sidebar-mode-seg"
            role="tablist"
            aria-label={t('工作台模式切换', 'Workbench Mode Switcher')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={workbenchMode === 'research'}
              className={`sidebar-mode-btn ${workbenchMode === 'research' ? 'active' : ''}`}
              onClick={() => onChangeWorkbenchMode('research')}
              title={t('切换至投研模式', 'Research Mode')}
            >
              <BookOpen size={14} /> <span className="sidebar-mode-switcher-label">{t('投研模式', 'Research')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workbenchMode === 'short_term'}
              className={`sidebar-mode-btn ${workbenchMode === 'short_term' ? 'active-short' : ''}`}
              onClick={() => onChangeWorkbenchMode('short_term')}
              title={t('切换至短线模式', 'Short-Term Mode')}
            >
              <Zap size={14} /> <span className="sidebar-mode-switcher-label">{t('短线模式', 'Short-Term')}</span>
            </button>
          </div>
        )}

        {/* Dynamic Customizable Module List */}
        <div
          className="nav-section-label"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 4 }}
        >
          <span>{workbenchMode === 'short_term' ? t('短线作战模块', 'Short-Term Modules') : t('核心投研模块', 'Research Modules')}</span>
          {onOpenCustomize && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: '2px 5px', height: 'auto', fontSize: 13, color: 'var(--navy)' }}
              onClick={() => onOpenCustomize('modules')}
              title={t('自由增添、删除或排序功能模块 (Alt+M)', 'Add, remove or reorder modules (Alt+M)')}
            >
              <Plus size={12} /> {t('增删', 'Edit')}
            </button>
          )}
        </div>

        <div className="nav-list">
          {visibleModules.map((modId) => {
            const def = MODULE_MAP[modId];
            if (!def) return null;
            return (
              <button
                key={modId}
                type="button"
                className={`nav-item ${activeTab === modId ? 'active' : ''}`}
                onClick={() => onSelectTab(modId)}
                title={lang === 'en' ? `${def.labelEn} — ${def.descEn}` : `${def.labelZh} — ${def.descZh}`}
              >
                <span className="nav-item-left">
                  <ModuleIcon iconKey={def.iconKey} size={16} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {lang === 'en' ? def.labelEn : def.labelZh}
                  </span>
                </span>
                {renderBadge(modId)}
              </button>
            );
          })}

          {onOpenFullscreenStock && (
            <button
              type="button"
              className="nav-item"
              style={{ borderTop: '1px solid var(--border)', borderRadius: 0, marginTop: 6, paddingTop: 9 }}
              onClick={() => onOpenFullscreenStock()}
              title={t('打开个股全屏 K 线与 AI 识图研股台', 'Open Fullscreen K-Line Terminal')}
            >
              <span className="nav-item-left">
                <Maximize2 size={15} color="var(--navy)" />
                <span>{t('个股全屏 K 线台', 'Fullscreen K-Line')}</span>
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="sidebar-footer">
        {onOpenCustomize && (
          <button
            type="button"
            className="btn btn-sm"
            style={{ width: '100%', justifyContent: 'center', padding: collapsed ? '6px 0' : undefined }}
            onClick={() => onOpenCustomize('themes')}
            title={t('切换风格主题、页面布局与增删模块 (Alt+M)', 'Customize themes, layouts & modules (Alt+M)')}
          >
            <Sliders size={13} color="var(--navy)" />
            <span className="sidebar-footer-label">{t('外观 · 布局 · 模块', 'Studio & Modules')}</span>
          </button>
        )}

        <div className="version-stack">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-muted)' }}>
              {t('本地三库数据', 'Local 3-Library')}
            </span>
            {onOpenWorkspaceModal && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ padding: '1px 5px', fontSize: 13, height: 'auto', gap: 3 }}
                onClick={onOpenWorkspaceModal}
                title={t('切换或新建本地工作空间', 'Switch or create local workspace')}
              >
                <FolderGit2 size={12} />
                <span style={{ maxWidth: 82, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {activeWorkspaceLabel || t('切换空间', 'Switch')}
                </span>
              </button>
            )}
          </div>
          <div className="version-row">
            <span>{t('方法论卡片库', 'Methodology')}</span>
            <span className="version-pill">{workspace.methodology.meta.version || '-'}</span>
          </div>
          <div className="version-row">
            <span>{t('行业前沿认知库', 'Cognition')}</span>
            <span className="version-pill">{workspace.cognition.meta.version || '-'}</span>
          </div>
          <div className="version-row">
            <span>{t('研判与复盘台账', 'Ledger')}</span>
            <span className="version-pill">{workspace.ledger.meta.version || '-'}</span>
          </div>
        </div>

        <button
          type="button"
          className="btn btn-sm"
          style={{ width: '100%', justifyContent: 'center', padding: collapsed ? '6px 0' : undefined }}
          onClick={onReload}
          disabled={reloading}
          title={t('刷新本地三库数据', 'Refresh local data')}
        >
          <RefreshCw size={13} className={reloading ? 'spin' : ''} />
          <span className="sidebar-footer-label">{reloading ? t('刷新中', 'Loading') : t('刷新本地数据', 'Refresh')}</span>
        </button>
      </div>
    </aside>
  );
};
