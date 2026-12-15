import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  Minus,
  ShieldCheck,
  Sparkles,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { APP_EDITION, EDITION_DISPLAY_LABEL, IS_COMMERCIAL_EDITION, IS_OPEN_SOURCE_EDITION, IS_EMAIL_APPROVAL_EDITION } from '../config/edition';
import {
  getClientEntitlementDomains,
  getClientEntitlements,
  getClientFeatureMatrix,
  getClientFreeCoreFeatures,
  getClientNormalizedTier,
  setClientEntitlements,
  type EntitlementTierKey,
  type EntitlementsSnapshotV4,
} from '../config/entitlements';
import type { EntitlementsSnapshot, LicenseStatusInfo, WorkspaceProfileInfo } from '../types';
import { ComplianceDisclaimerBanner } from './ComplianceDisclaimerBanner';

const TIER_LABEL_EN_MAP: Record<string, string> = {
  free: 'Community Free Edition',
  community_oss: 'Open-Source Community Edition',
  pro_annual: 'Pro Annual Edition',
  pro_lifetime: 'Pro Lifetime Edition',
  max_annual: 'Max Quant Annual Edition',
  max_lifetime: 'Max Quant Lifetime Edition',
  friend_trial: 'Trial / Partner Access',
  partner: 'Institutional Partner Edition',
  developer: 'Personal Dev Full Access',
};

const EDITION_LABEL_EN_MAP: Record<string, string> = {
  personal: 'Personal Dev Edition',
  open_source: 'Open-Source Edition (Apache-2.0)',
  cn_commercial: 'CN Commercial Edition',
  global_commercial: 'Global Commercial Edition',
  partner: 'Partner Edition',
};

function localizeSystemHolder(holder: string | undefined, t: (zh: string, en: string) => string): string {
  const raw = String(holder || '').trim();
  if (!raw) return '—';
  if (/未激活|社区免费/.test(raw)) return t(raw, 'Unlicensed (Community Free)');
  if (/开发者|个人自用/.test(raw)) return t(raw, 'Local Developer');
  if (/本机用户|体验用户/.test(raw)) return t(raw, 'Local User');
  return raw;
}

interface WorkspaceLicenseModalProps {
  open: boolean;
  initialTab?: 'workspace' | 'license' | 'matrix';
  workspaceProfile: WorkspaceProfileInfo | null;
  license: LicenseStatusInfo | null;
  entitlements?: EntitlementsSnapshot | null;
  onClose: () => void;
  onProfileUpdated: (profile: WorkspaceProfileInfo) => void;
  onLicenseUpdated: (license: LicenseStatusInfo, entitlements?: EntitlementsSnapshot) => void;
  onWorkspaceSwitched: (nextProfile?: WorkspaceProfileInfo) => Promise<void>;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

const MATRIX_TIER_COLUMNS: {
  key: EntitlementTierKey;
  labelZh: string;
  labelEn: string;
  subZh: string;
  subEn: string;
}[] = [
  { key: 'free', labelZh: 'Free', labelEn: 'Free', subZh: '免费基础版', subEn: 'Free Core' },
  { key: 'pro', labelZh: 'Pro', labelEn: 'Pro', subZh: '专业版', subEn: 'Pro' },
  { key: 'max', labelZh: 'Max', labelEn: 'Max', subZh: '量化版', subEn: 'Max Quant' },
  { key: 'partner', labelZh: 'Partner', labelEn: 'Partner', subZh: '机构合作版', subEn: 'Partner' },
];

export const WorkspaceLicenseModal: React.FC<WorkspaceLicenseModalProps> = ({
  open,
  initialTab = 'workspace',
  workspaceProfile,
  license,
  entitlements: entitlementsProp = null,
  onClose,
  onProfileUpdated,
  onLicenseUpdated,
  onWorkspaceSwitched,
  onToast,
}) => {
  const { t } = useI18n();
  const emailApproval = IS_EMAIL_APPROVAL_EDITION;
  const showCommercialLicensing = IS_COMMERCIAL_EDITION && !emailApproval;
  const visibleInitialTab = !showCommercialLicensing ? 'workspace' : initialTab;
  const [tab, setTab] = useState<'workspace' | 'license' | 'matrix'>(visibleInitialTab);
  const [fetchedEntitlements, setFetchedEntitlements] = useState<EntitlementsSnapshotV4 | null>(null);
  const [fetchedLicense, setFetchedLicense] = useState<LicenseStatusInfo | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileFetchError, setProfileFetchError] = useState<string | null>(null);
  const profileFetchAttemptedRef = useRef(false);
  const profileFetchSeqRef = useRef(0);

  // Create sub-workspace form
  const [newName, setNewName] = useState('');
  const [newTemplate, setNewTemplate] = useState<'starter' | 'blank'>('starter');
  const [creating, setCreating] = useState(false);

  // Mount existing directory form
  const [customPath, setCustomPath] = useState('');
  const [customLabel, setCustomLabel] = useState('');
  const [initIfMissing, setInitIfMissing] = useState(false);
  const [switchingPath, setSwitchingPath] = useState<string | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);

  // License activation form
  const [licenseInput, setLicenseInput] = useState('');
  const [activating, setActivating] = useState(false);
  const [deactivating, setDeactivating] = useState(false);
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(visibleInitialTab);
    setActionError(null);
    setActionSuccess(null);
  }, [open, visibleInitialTab]);

  useEffect(() => {
    if (!open) return;
    setActionError(null);
    setActionSuccess(null);
  }, [tab]);

  const propMatrixOk =
    Array.isArray((entitlementsProp as EntitlementsSnapshotV4 | null)?.featureMatrix) &&
    ((entitlementsProp as EntitlementsSnapshotV4).featureMatrix?.length || 0) > 0;
  const fetchedMatrixOk =
    Array.isArray(fetchedEntitlements?.featureMatrix) &&
    (fetchedEntitlements.featureMatrix?.length || 0) > 0;
  const effectiveEntitlements =
    (fetchedMatrixOk ? fetchedEntitlements : null) ||
    (propMatrixOk ? (entitlementsProp as EntitlementsSnapshotV4) : null) ||
    fetchedEntitlements ||
    (entitlementsProp as EntitlementsSnapshotV4 | null) ||
    getClientEntitlements();
  const effectiveLicense = license || fetchedLicense;

  const domains = useMemo(
    () => getClientEntitlementDomains(effectiveEntitlements),
    [effectiveEntitlements]
  );
  const freeFeatures = useMemo(
    () => getClientFreeCoreFeatures(effectiveEntitlements),
    [effectiveEntitlements]
  );
  const matrixRows = useMemo(
    () => getClientFeatureMatrix(effectiveEntitlements),
    [effectiveEntitlements]
  );
  const activeNormalizedTier = useMemo(
    () => getClientNormalizedTier(effectiveEntitlements, effectiveLicense),
    [effectiveEntitlements, effectiveLicense]
  );

  const fetchStandaloneProfile = useCallback(async () => {
    const seq = ++profileFetchSeqRef.current;
    setProfileLoading(true);
    setProfileFetchError(null);
    try {
      const res = await api.getAppProfile();
      if (seq !== profileFetchSeqRef.current) return;
      const hasMatrix =
        Array.isArray((res?.entitlements as EntitlementsSnapshotV4 | undefined)?.featureMatrix) &&
        ((res?.entitlements as EntitlementsSnapshotV4).featureMatrix?.length || 0) > 0;
      if (res?.entitlements && hasMatrix) {
        setClientEntitlements(res.entitlements, res.license?.machineCode);
        setFetchedEntitlements(res.entitlements as EntitlementsSnapshotV4);
      }
      if (res?.license) {
        setFetchedLicense(res.license);
      }
      if (!res || !hasMatrix) {
        setProfileFetchError(t('服务端未返回完整的授权与权限矩阵配置', 'Server returned incomplete license and feature matrix data'));
      }
    } catch (err: any) {
      if (seq !== profileFetchSeqRef.current) return;
      setProfileFetchError(err?.message || t('无法连接本地服务获取授权与权限矩阵', 'Failed to fetch license & feature matrix from local server'));
    } finally {
      if (seq === profileFetchSeqRef.current) {
        setProfileLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    if (!open || !showCommercialLicensing) {
      profileFetchAttemptedRef.current = false;
      profileFetchSeqRef.current += 1;
      setProfileLoading(false);
      setProfileFetchError(null);
      return;
    }
    const currentRows = getClientFeatureMatrix(effectiveEntitlements);
    if (currentRows.length > 0 && effectiveLicense) {
      setProfileFetchError(null);
      return;
    }
    if (profileFetchAttemptedRef.current) return;
    profileFetchAttemptedRef.current = true;
    void fetchStandaloneProfile();
  }, [open, showCommercialLicensing, entitlementsProp, fetchedEntitlements, effectiveLicense, fetchStandaloneProfile]);

  const effectiveMatrixRows = matrixRows;

  if (!open) return null;

  const copyPath = (text: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(
      () => onToast(t('已复制内容到剪贴板', 'Copied to clipboard'), 'success'),
      () => onToast(t('复制失败，请手动选中复制', 'Copy failed — please copy manually'), 'error')
    );
  };

  const handlePickFolder = async () => {
    if (pickingFolder) return;
    setPickingFolder(true);
    setActionError(null);
    try {
      const r = await api.pickFolder(
        t('选择本地三库或 Obsidian / Git 文件夹', 'Select Local 3-Library or Obsidian / Git Folder')
      );
      if (r.path) {
        setCustomPath(r.path);
        onToast(`${t('已选中文件夹：', 'Selected folder: ')}${r.path}`, 'success');
      } else if (r.cancelled) {
        // User cleanly cancelled native dialog — no error noise
      } else if (r.error || r.message) {
        const msg = r.error || r.message || t('无法打开目录选择器', 'Folder picker failed');
        setActionError(msg);
        onToast(msg, 'error');
      }
    } catch (err: any) {
      const msg = `${t('打开目录选择器失败：', 'Folder picker error: ')}${err.message}`;
      setActionError(msg);
      onToast(msg, 'error');
    } finally {
      setPickingFolder(false);
    }
  };

  const handleSwitch = async (
    targetDir: string,
    opts?: { label?: string; initIfMissing?: boolean; template?: 'starter' | 'blank' }
  ) => {
    setActionError(null);
    setActionSuccess(null);
    setSwitchingPath(targetDir);
    try {
      const res = await api.switchWorkspace({
        targetDir,
        label: opts?.label,
        initIfMissing: opts?.initIfMissing,
        template: opts?.template || 'starter',
      });
      onProfileUpdated(res.workspaceProfile);
      await onWorkspaceSwitched(res.workspaceProfile);
      setActionSuccess(`${t('已切换至工作空间：', 'Switched workspace to: ')}${res.workspaceProfile.activeProjectRoot}`);
      if (res.auditRecorded === false) {
        onToast(
          t(
            `工作空间已切换，但审计日志写入失败：${res.auditError || '磁盘受阻'}`,
            `Workspace switched, but audit log write failed: ${res.auditError || 'disk error'}`
          ),
          'warning'
        );
      } else {
        onToast(t('工作空间切换成功，已重新解析现行三库', 'Workspace switched and libraries reloaded'), 'success');
      }
    } catch (err: any) {
      setActionError(err.message || t('切换工作空间失败', 'Failed to switch workspace'));
    } finally {
      setSwitchingPath(null);
    }
  };

  const handleCreateWorkspace = async () => {
    if (!newName.trim()) {
      setActionError(t('请先填写新工作空间名称（如：2026实盘三库）', 'Please enter a workspace name first'));
      return;
    }
    setActionError(null);
    setActionSuccess(null);
    setCreating(true);
    try {
      const res = await api.createWorkspace({ name: newName.trim(), template: newTemplate });
      onProfileUpdated(res.workspaceProfile);
      await onWorkspaceSwitched(res.workspaceProfile);
      const createdName = newName.trim();
      setNewName('');
      setActionSuccess(`${t('已创建并切换至新空间：', 'Created and switched to: ')}${res.workspaceProfile.activeProjectRoot}`);
      if (res.auditRecorded === false) {
        onToast(
          t(
            `新空间「${createdName}」已创建，但审计日志写入失败：${res.auditError || '磁盘受阻'}`,
            `Workspace "${createdName}" created, but audit log write failed: ${res.auditError || 'disk error'}`
          ),
          'warning'
        );
      } else {
        onToast(t(`新工作空间「${createdName}」已就绪`, `Workspace "${createdName}" is ready`), 'success');
      }
    } catch (err: any) {
      setActionError(err.message || t('创建工作空间失败', 'Failed to create workspace'));
    } finally {
      setCreating(false);
    }
  };

  const handleActivateLicense = async () => {
    if (!licenseInput.trim()) {
      setActionError(t('请粘贴以 SRW2. 或 SRW1. 开头的离线授权码', 'Please paste an offline license key starting with SRW2. or SRW1.'));
      return;
    }
    setActionError(null);
    setActionSuccess(null);
    setActivating(true);
    try {
      const res = await api.activateLicense(licenseInput.trim());
      if (res.entitlements) {
        setClientEntitlements(res.entitlements, res.license?.machineCode);
        setFetchedEntitlements(res.entitlements as EntitlementsSnapshotV4);
      }
      onLicenseUpdated(res.license, res.entitlements);
      setLicenseInput('');
      const tierDisplay = t(res.license.tierLabel, TIER_LABEL_EN_MAP[res.license.tier] || res.license.tierLabel);
      setActionSuccess(
        t(
          `离线验签通过！已激活：${tierDisplay}（持有人：${localizeSystemHolder(res.license.holder, t)}）`,
          `Verified offline! Activated: ${tierDisplay} (Holder: ${localizeSystemHolder(res.license.holder, t)})`
        )
      );
      if (res.auditRecorded === false) {
        onToast(
          t(
            `授权已激活（${tierDisplay}），但审计日志写入失败：${res.auditError || '磁盘受阻'}`,
            `License activated (${tierDisplay}), but audit log write failed: ${res.auditError || 'disk error'}`
          ),
          'warning'
        );
      } else {
        onToast(`${t('授权激活成功：', 'License activated: ')}${tierDisplay}`, 'success');
      }
    } catch (err: any) {
      setActionError(err.message || t('授权码校验失败', 'License verification failed'));
    } finally {
      setActivating(false);
    }
  };

  const handleDeactivateLicense = async () => {
    setActionError(null);
    setActionSuccess(null);
    setDeactivating(true);
    try {
      const res = await api.deactivateLicense();
      if (res.entitlements) {
        setClientEntitlements(res.entitlements, res.license?.machineCode);
        setFetchedEntitlements(res.entitlements as EntitlementsSnapshotV4);
      }
      onLicenseUpdated(res.license, res.entitlements);
      setActionSuccess(t('已移除本机保存的授权码', 'Local license key removed'));
      if (res.auditRecorded === false) {
        onToast(
          t(
            `已移除授权码，但审计日志写入失败：${res.auditError || '磁盘受阻'}`,
            `License removed, but audit log write failed: ${res.auditError || 'disk error'}`
          ),
          'warning'
        );
      } else {
        onToast(t('已清除当前授权记录', 'License deactivated'), 'info');
      }
    } catch (err: any) {
      setActionError(err.message || t('清除授权失败', 'Failed to deactivate license'));
    } finally {
      setDeactivating(false);
    }
  };

  const tierTone =
    effectiveLicense?.tier === 'pro_lifetime' || effectiveLicense?.tier === 'max_lifetime' || effectiveLicense?.tier === 'developer'
      ? 'badge-emerald'
      : effectiveLicense?.tier === 'pro_annual' || effectiveLicense?.tier === 'max_annual' || effectiveLicense?.tier === 'friend_trial' || effectiveLicense?.tier === 'partner'
      ? 'badge-navy'
      : 'badge-amber';

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={showCommercialLicensing ? t('工作空间与离线授权中心', 'Workspaces & Offline Licensing') : t('本地工作空间管理', 'Local Workspaces')}
      onClick={onClose}
    >
      <div className="modal-box" style={{ maxWidth: tab === 'matrix' ? 920 : 820, width: '94vw' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Layers size={19} color="var(--navy)" />
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                {(() => {
                  const ver = workspaceProfile?.appVersion ? String(workspaceProfile.appVersion).trim() : '';
                  if (emailApproval) {
                    return ver
                      ? t(`本地工作空间与账户（v${ver}）`, `Local Workspaces & Account (v${ver})`)
                      : t('本地工作空间与账户', 'Local Workspaces & Account');
                  }
                  if (!showCommercialLicensing) {
                    return ver
                      ? t(`本地工作空间管理（v${ver}）`, `Local Workspaces (v${ver})`)
                      : t('本地工作空间管理', 'Local Workspaces');
                  }
                  return ver
                    ? t(
                        `工作空间与离线授权中心（纯本地桌面版 v${ver}）`,
                        `Workspaces & Offline Licensing (Local Desktop v${ver})`
                      )
                    : t(
                        '工作空间与离线授权中心（纯本地桌面版）',
                        'Workspaces & Offline Licensing (Local Desktop)'
                      );
                })()}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {emailApproval
                  ? t('所有三库均为纯文本 Markdown 存于本机目录 · 全功能开放，邮箱访问由管理员管理', 'All libraries stay local as Markdown · Full features enabled')
                  : !showCommercialLicensing
                  ? t(
                      '所有三库均为纯文本 Markdown 存于本机目录 · 全功能开放，支持自由新建与切换工作空间',
                      'All 3 libraries live as plain Markdown locally · All features unlocked'
                    )
                  : t(
                      '所有三库均为纯文本 Markdown 存于本机目录 · 支持自由切换空间与离线数字签名授权验证',
                      'All 3 libraries live as plain Markdown files locally · Switch workspaces & manage offline signed licenses'
                    )}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={t('关闭弹窗', 'Close dialog')}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Tab Switcher */}
          {(showCommercialLicensing || emailApproval) && (
          <div style={{ display: 'flex', gap: 8, borderBottom: '1px solid var(--border)', paddingBottom: 10 }}>
            <button
              type="button"
              className={`btn btn-sm ${tab === 'workspace' ? 'btn-primary' : ''}`}
              onClick={() => setTab('workspace')}
            >
              <FolderOpen size={14} />
              <span>
                {t('本地工作空间', 'Local Workspaces')} ({workspaceProfile?.workspaces.length || 1})
              </span>
            </button>
            {emailApproval && (
              <a className="btn btn-sm" href="/access?manage=1">
                <KeyRound size={14} />{t('管理邮箱与退出登录', 'Manage account & sign out')}
              </a>
            )}
            {showCommercialLicensing && (
              <button
                type="button"
                className={`btn btn-sm ${tab === 'license' ? 'btn-primary' : ''}`}
                onClick={() => setTab('license')}
              >
                <KeyRound size={14} />
                <span>{t('离线授权与版本', 'Offline License & Edition')}</span>
                {effectiveLicense && (
                  <span className={`badge ${tierTone}`} style={{ fontSize: 10, padding: '0 5px' }}>
                    {effectiveLicense.activated ? t('已激活', 'Active') : effectiveLicense.tier === 'developer' ? t('主理人', 'Dev') : t('体验态', 'Trial')}
                  </span>
                )}
              </button>
            )}
            {showCommercialLicensing && (
              <button
                type="button"
                className={`btn btn-sm ${tab === 'matrix' ? 'btn-primary' : ''}`}
                onClick={() => setTab('matrix')}
              >
                <Table2 size={14} />
                <span>{t('权限明细对照表', 'Feature Matrix')}</span>
              </button>
            )}
          </div>
          )}

          {profileFetchError && (
            <div
              role="alert"
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--crimson-soft)',
                border: '1px solid color-mix(in srgb, var(--crimson) 35%, transparent)',
                color: 'var(--crimson)',
                fontSize: 12.5,
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <span>
                {t('授权与权限矩阵加载失败：', 'Failed to load license & feature matrix: ')}
                {profileFetchError}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={profileLoading}
                onClick={() => {
                  void fetchStandaloneProfile();
                }}
              >
                {profileLoading ? t('重试中...', 'Retrying...') : t('重试', 'Retry')}
              </button>
            </div>
          )}

          {actionError && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--crimson-soft)',
                color: 'var(--crimson)',
                fontSize: 12.5,
                fontWeight: 600,
              }}
            >
              {actionError}
            </div>
          )}

          {actionSuccess && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--emerald-soft)',
                color: 'var(--emerald)',
                fontSize: 12.5,
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <CheckCircle2 size={15} />
              <span>{actionSuccess}</span>
            </div>
          )}

          {tab === 'workspace' && workspaceProfile && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {workspaceProfile.buildInfo && (
                <section className="panel panel-pad" aria-label={t('关于工作台', 'About the workbench')}>
                  <strong>{t('关于工作台', 'About the workbench')}</strong>
                  <p className="mono" style={{ overflowWrap: 'anywhere' }}>
                    {workspaceProfile.buildInfo.version} · {workspaceProfile.buildInfo.channel} · {workspaceProfile.buildInfo.revision?.slice(0, 12) || t('提交未知', 'Unknown revision')}
                  </p>
                  <button type="button" className="btn btn-sm" onClick={() => copyPath([
                    workspaceProfile.buildInfo?.version, workspaceProfile.buildInfo?.channel, workspaceProfile.buildInfo?.revision,
                    workspaceProfile.buildInfo?.builtAt, workspaceProfile.activeProjectRoot,
                  ].filter(Boolean).join(' · '))}>{t('复制版本与工作区', 'Copy build and workspace')}</button>
                </section>
              )}
              {/* Current Active Directory Card */}
              <div className="panel panel-pad" style={{ background: 'var(--bg-subtle)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <FolderGit2 size={16} color="var(--navy)" />
                    <span style={{ fontWeight: 700, fontSize: 13 }}>
                      {t('当前激活的现行三库目录', 'Active 3-Library Directory')}
                    </span>
                    <span className={`badge ${workspaceProfile.isPortableMode ? 'badge-emerald' : 'badge-navy'}`}>
                      {workspaceProfile.isPortableMode
                        ? t('便携独立桌面模式', 'Portable Desktop Mode')
                        : t('开发者原位模式', 'In-Place Dev Mode')}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => copyPath(workspaceProfile.activeCurrentDir)}
                  >
                    <Copy size={12} /> {t('复制路径', 'Copy Path')}
                  </button>
                </div>
                <div
                  className="mono"
                  style={{
                    marginTop: 8,
                    padding: '7px 10px',
                    borderRadius: 6,
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                    wordBreak: 'break-all',
                    color: 'var(--text-primary)',
                  }}
                >
                  {workspaceProfile.activeCurrentDir}
                </div>
                <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                  {t('状态与快照目录：', 'State & Snapshot Dir: ')}
                  <span className="mono">{workspaceProfile.stateDir}</span>{' '}
                  {t('（可用 Obsidian / VSCode / Git 直接打开同步）', '(Compatible with Obsidian / VSCode / Git)')}
                </div>
              </div>

              {/* Saved Workspaces List */}
              <div>
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8, color: 'var(--text-secondary)' }}>
                  {t('已登记工作空间（点击一键热切换，不重启服务）', 'Registered Workspaces (Hot-switch without restarting)')}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {workspaceProfile.workspaces.map((ws) => (
                    <div
                      key={ws.path}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 10,
                        padding: '9px 12px',
                        borderRadius: 8,
                        border: ws.isActive ? '1.5px solid var(--navy)' : '1px solid var(--border)',
                        background: ws.isActive ? 'var(--navy-soft)' : 'var(--bg-card)',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 700, fontSize: 13 }}>{ws.label}</span>
                          {ws.isActive && <span className="badge badge-emerald">{t('当前使用中', 'Active')}</span>}
                          {ws.isDefault && <span className="badge badge-muted">{t('默认空间', 'Default')}</span>}
                          {!ws.exists && <span className="badge badge-crimson">{t('缺少三库文件', 'Missing Files')}</span>}
                        </div>
                        <div
                          className="mono"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--text-muted)',
                            marginTop: 2,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={ws.path}
                        >
                          {ws.path}
                        </div>
                      </div>
                      {!ws.isActive && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={Boolean(switchingPath)}
                          onClick={() => handleSwitch(ws.path, { label: ws.label })}
                        >
                          {switchingPath === ws.path ? t('切换中...', 'Switching...') : t('切换到此空间', 'Switch')}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* Create New Workspace + Mount Local Folder (2 columns) */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div className="panel panel-pad">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>
                    <FolderPlus size={15} color="var(--navy)" />
                    <span>{t('新建独立三库工作空间', 'Create New Workspace')}</span>
                  </div>
                  <div className="field-group" style={{ marginBottom: 8 }}>
                    <label className="field-label">{t('空间名称', 'Workspace Name')}</label>
                    <input
                      className="input"
                      placeholder={t('例如：2026实盘主空间 / 美股科技研究', 'e.g. 2026 Live Desk / US Tech Research')}
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                  </div>
                  <div className="field-group" style={{ marginBottom: 10 }}>
                    <label className="field-label">{t('初始化模板', 'Starter Template')}</label>
                    <select
                      className="input"
                      value={newTemplate}
                      onChange={(e) => setNewTemplate(e.target.value as 'starter' | 'blank')}
                    >
                      <option value="starter">
                        {t('脱敏示例三库（12 张方法论卡 + 示例研判/复盘）', 'Sanitized Demo Library (12 Rules + Sample Notes)')}
                      </option>
                      <option value="blank">
                        {t('极简空白三库（仅含 1 张风控底线初始卡）', 'Minimal Blank Library (1 Risk Baseline Card)')}
                      </option>
                    </select>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    style={{ width: '100%', justifyContent: 'center' }}
                    disabled={creating}
                    onClick={handleCreateWorkspace}
                  >
                    <Sparkles size={13} />
                    <span>{creating ? t('正在初始化并切换...', 'Creating & switching...') : t('一键创建并切换', 'Create & Switch')}</span>
                  </button>
                </div>

                <div className="panel panel-pad">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13, marginBottom: 8 }}>
                    <FolderOpen size={15} color="var(--navy)" />
                    <span>{t('挂载本机任意目录（Obsidian / Git）', 'Mount Local Folder (Obsidian / Git)')}</span>
                  </div>
                  <div className="field-group" style={{ marginBottom: 8 }}>
                    <label className="field-label">{t('本地文件夹绝对路径', 'Absolute Local Folder Path')}</label>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="input mono"
                        style={{ fontSize: 12, flex: 1 }}
                        placeholder={t('例如：D:\\Notes\\我的投研库', 'e.g. D:\\Notes\\ResearchVault')}
                        value={customPath}
                        onChange={(e) => setCustomPath(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ flexShrink: 0 }}
                        disabled={pickingFolder}
                        onClick={handlePickFolder}
                        title={t('调用操作系统原生文件夹浏览对话框（异步不阻塞服务）', 'Open native OS folder picker (non-blocking)')}
                      >
                        {pickingFolder ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />}
                        <span>{pickingFolder ? t('选择中...', 'Picking...') : t('浏览', 'Browse')}</span>
                      </button>
                    </div>
                  </div>
                  <div className="field-group" style={{ marginBottom: 8 }}>
                    <label className="field-label">{t('显示别名（可选）', 'Display Alias (optional)')}</label>
                    <input
                      className="input"
                      placeholder={t('例如：Obsidian 同步库', 'e.g. Obsidian Sync Vault')}
                      value={customLabel}
                      onChange={(e) => setCustomLabel(e.target.value)}
                    />
                  </div>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 11.5,
                      color: 'var(--text-secondary)',
                      marginBottom: 10,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={initIfMissing}
                      onChange={(e) => setInitIfMissing(e.target.checked)}
                    />
                    <span>{t('若目录内尚无「现行三库/」，自动初始化三库模板', 'Initialize 3-library template automatically if missing')}</span>
                  </label>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ width: '100%', justifyContent: 'center' }}
                    disabled={Boolean(switchingPath) || !customPath.trim()}
                    onClick={() =>
                      handleSwitch(customPath.trim(), {
                        label: customLabel.trim() || undefined,
                        initIfMissing,
                        template: 'starter',
                      })
                    }
                  >
                    <span>{switchingPath === customPath.trim() ? t('正在挂载...', 'Mounting...') : t('挂载并切换', 'Mount & Switch')}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'license' && !effectiveLicense && (
            <div className="panel panel-pad" style={{ fontSize: 12.5, color: 'var(--text-muted)', textAlign: 'center' }}>
              {profileLoading
                ? t('正在加载当前授权状态与权限目录...', 'Loading license status & entitlements...')
                : profileFetchError
                ? t('授权状态加载失败，请点击上方「重试」按钮。', 'Failed to load license status. Please click Retry above.')
                : t('暂未获取到授权状态。', 'License status unavailable.')}
            </div>
          )}

          {tab === 'license' && effectiveLicense && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Current License Status Card */}
              <div className="panel panel-pad" style={{ background: 'var(--bg-subtle)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <ShieldCheck size={18} color="var(--emerald)" />
                      <span style={{ fontWeight: 700, fontSize: 15 }}>
                        {t(effectiveLicense.tierLabel, TIER_LABEL_EN_MAP[effectiveLicense.tier] || effectiveLicense.tierLabel)}
                      </span>
                      <span className="badge badge-navy">
                        {t(EDITION_DISPLAY_LABEL, EDITION_LABEL_EN_MAP[APP_EDITION] || EDITION_DISPLAY_LABEL)}
                      </span>
                      <span className="badge badge-muted">
                        {effectiveLicense.enforcementMode === 'enforced'
                          ? t('正式授权校验模式', 'Standard License Check')
                          : t('体验友好模式', 'Permissive Mode')}
                      </span>
                    </div>
                    <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10, fontSize: 12 }}>
                      <div>
                        <span style={{ color: 'var(--text-muted)' }}>{t('授权持有人：', 'License Holder: ')}</span>
                        <strong>{localizeSystemHolder(effectiveLicense.holder, t)}</strong>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-muted)' }}>{t('授权编号：', 'License ID: ')}</span>
                        <span className="mono">{effectiveLicense.licenseId || '—'}</span>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-muted)' }}>{t('更新 / 永久回退截止日：', 'Updates / Fallback Until: ')}</span>
                        <strong>
                          {effectiveLicense.activated
                            ? effectiveLicense.updatesUntil || effectiveLicense.expiresAt
                              ? `${effectiveLicense.updatesUntil || effectiveLicense.expiresAt}${
                                  effectiveLicense.perpetualFallback
                                    ? effectiveLicense.perpetualFallbackActive
                                      ? t(' (永久回退有效)', ' (Perpetual fallback active)')
                                      : t(' (含永久回退权)', ' (Perpetual fallback included)')
                                    : effectiveLicense.daysRemaining !== null
                                    ? t(` (剩 ${effectiveLicense.daysRemaining} 天)`, ` (${effectiveLicense.daysRemaining}d left)`)
                                    : ''
                                }`
                              : t(`永久有效 (v${effectiveLicense.fallbackMajor || 2}.x 买断)`, `Perpetual (v${effectiveLicense.fallbackMajor || 2}.x Lifetime)`)
                            : t('未绑定授权码', 'Unlicensed')}
                        </strong>
                      </div>
                    </div>
                    {effectiveLicense.machineCode && (
                      <div
                        style={{
                          marginTop: 8,
                          padding: '6px 10px',
                          borderRadius: 6,
                          background: 'var(--bg-elev)',
                          border: '1px solid var(--border)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          fontSize: 11.5,
                        }}
                      >
                        <div>
                          <span style={{ color: 'var(--text-muted)' }}>
                            {t('本机设备识别码（最多支持绑定 2 台电脑）：', 'Device Code (max 2 devices): ')}
                          </span>
                          <strong className="mono" style={{ color: 'var(--navy)', letterSpacing: '0.06em' }}>
                            {effectiveLicense.machineCode}
                          </strong>
                          {effectiveLicense.buildDate && (
                            <span className="mono" style={{ color: 'var(--text-muted)', marginLeft: 10 }}>
                              {t('构建日', 'Build')} {effectiveLicense.buildDate}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                          onClick={() => copyPath(effectiveLicense.machineCode || '')}
                        >
                          <Copy size={11} /> {t('复制设备码', 'Copy Code')}
                        </button>
                      </div>
                    )}
                    {effectiveLicense.keyPreview && (
                      <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {t(`已验签密钥 (SRW${effectiveLicense.schemaVersion || 2})：`, `Verified Key (SRW${effectiveLicense.schemaVersion || 2}): `)}
                        <span className="mono">{effectiveLicense.keyPreview}</span>
                        {effectiveLicense.boundDevicesCount
                          ? t(` · 已绑设备 ${effectiveLicense.boundDevicesCount}/${effectiveLicense.maxDevices || 2}`, ` · Bound ${effectiveLicense.boundDevicesCount}/${effectiveLicense.maxDevices || 2}`)
                          : ''}
                        {effectiveLicense.note ? ` · ${effectiveLicense.note}` : ''}
                      </div>
                    )}
                  </div>
                  {effectiveLicense.activated && (
                    confirmDeactivate ? (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ background: 'var(--crimson)', color: '#fff', borderColor: 'var(--crimson)' }}
                          disabled={deactivating}
                          onClick={() => {
                            setConfirmDeactivate(false);
                            handleDeactivateLicense();
                          }}
                        >
                          {deactivating ? t('清除中...', 'Removing...') : t('确认移除', 'Confirm')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => setConfirmDeactivate(false)}
                        >
                          {t('取消', 'Cancel')}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={deactivating}
                        onClick={() => setConfirmDeactivate(true)}
                        title={t('清除本机保存的授权文件（需二次确认）', 'Remove locally stored license')}
                      >
                        <Trash2 size={13} />
                        <span>{t('移除授权', 'Remove')}</span>
                      </button>
                    )
                  )}
                </div>
              </div>

              {/* Offline Ed25519 License Activation Input */}
              <div className="panel panel-pad">
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 4 }}>
                  {t(
                    '输入离线授权码（本地离线数字签名验证，零联网上报）',
                    'Activate Offline License Key (Local Digital Signature Verification, Zero Telemetry)'
                  )}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
                  {t(
                    '激活 3 步指引：① 复制上方 12 位本机设备码 → ② 在购买渠道提交设备码获取专属授权码 → ③ 粘贴下方授权码立即离线激活（支持 Pro 年度/买断、Max 量化版与体验授权）。',
                    '3-step activation: 1) Copy your 12-char Device Code above -> 2) Submit it at purchase to receive your key -> 3) Paste below to activate offline.'
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input mono"
                    style={{ flex: 1, fontSize: 12 }}
                    placeholder={t('请粘贴您的完整授权码（授权码示例：SRW2.xxxx...）', 'Paste your full license key (e.g. SRW2.xxxx...)')}
                    value={licenseInput}
                    onChange={(e) => setLicenseInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={activating || !licenseInput.trim()}
                    onClick={handleActivateLicense}
                  >
                    <KeyRound size={14} />
                    <span>{activating ? t('验签中...', 'Verifying...') : t('离线验签并激活', 'Verify & Activate')}</span>
                  </button>
                </div>
              </div>

              {/* Pro, Max & Partner Feature Cards (Backend Single Source of Truth) */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ fontWeight: 700, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {t(
                      `四档高阶权益总览（Pro：${effectiveLicense.proUnlocked ? '已解锁' : '未解锁'} ｜ Max：${effectiveLicense.maxUnlocked ? '已解锁' : '未解锁'} ｜ Partner：${effectiveLicense.partnerUnlocked ? '已解锁' : '未解锁'}）`,
                      `Tier Entitlements (Pro: ${effectiveLicense.proUnlocked ? 'Unlocked' : 'Locked'} | Max: ${effectiveLicense.maxUnlocked ? 'Unlocked' : 'Locked'} | Partner: ${effectiveLicense.partnerUnlocked ? 'Unlocked' : 'Locked'})`
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11.5, padding: '2px 8px' }}
                    onClick={() => setTab('matrix')}
                  >
                    <Table2 size={12} />
                    <span>{t('查看 6 域 × 4 档完整对照表', 'Open Full 4-Tier Matrix')}</span>
                  </button>
                </div>
                {effectiveMatrixRows.length === 0 ? (
                  <div className="panel panel-pad" style={{ fontSize: 12, color: 'var(--text-muted)', textAlign: 'center' }}>
                    {profileLoading
                      ? t('正在同步后端权限矩阵配置...', 'Loading feature matrix from server...')
                      : profileFetchError
                      ? t('未能获取权限矩阵，请点击上方「重试」按钮。', 'Feature matrix unavailable. Please click Retry above.')
                      : t('暂无权限矩阵条目', 'No feature matrix rows available')}
                  </div>
                ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 8 }}>
                  {effectiveMatrixRows.map((row) => {
                    const badgeClass =
                      row.requiredTier === 'partner'
                        ? 'badge-emerald'
                        : row.requiredTier === 'max'
                        ? 'badge-amber'
                        : 'badge-navy';
                    const badgeText =
                      row.requiredTier === 'partner' ? 'PARTNER' : row.requiredTier === 'max' ? 'MAX' : 'PRO';
                    return (
                      <div
                        key={row.key}
                        style={{
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-card)',
                          display: 'flex',
                          gap: 8,
                          alignItems: 'flex-start',
                        }}
                      >
                        {row.unlocked ? (
                          <CheckCircle2
                            size={15}
                            style={{ marginTop: 2, flexShrink: 0 }}
                            color="var(--emerald)"
                          />
                        ) : (
                          <Lock
                            size={14}
                            style={{ marginTop: 2, flexShrink: 0 }}
                            color="var(--text-muted)"
                          />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            <span>{t(row.label, row.labelEn)}</span>
                            <span className={`badge ${badgeClass}`} style={{ fontSize: 9.5, padding: '0 4px' }}>
                              {badgeText}
                            </span>
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 1 }}>{t(row.desc, row.descEn)}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                )}
              </div>

              {/* 产品定位、数据来源与 A 股交易执行合规免责声明 */}
              <ComplianceDisclaimerBanner variant="card" showExecutionBoundary />
            </div>
          )}

          {tab === 'matrix' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div
                className="panel panel-pad"
                style={{
                  background: 'var(--bg-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <ShieldCheck size={16} color="var(--emerald)" />
                  <span style={{ fontWeight: 700, fontSize: 13 }}>
                    {t('Free / Pro / Max / Partner 四档权益明细对照表', 'Free / Pro / Max / Partner Feature Matrix')}
                  </span>
                  <span className="badge badge-navy" style={{ fontSize: 11 }}>
                    {t('当前档位：', 'Active Tier: ')}
                    {activeNormalizedTier.toUpperCase()}
                  </span>
                  {effectiveEntitlements && !effectiveEntitlements.enforced && (
                    <span className="badge badge-emerald" style={{ fontSize: 11 }}>
                      {t('当前版本/体验态默认全量放行', 'Full Access Unlocked in Current Edition')}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  {t(
                    '覆盖 6 大功能域 · 基础三库、悬停 K 线迷你窗、自定义表头、任务中心、多指数总结与 A 股猎手永久免费',
                    '6 functional domains · Core 3-library, hover K-line peek, custom tables, data center, index summary & CN hunter stay free'
                  )}
                </div>
              </div>

              {domains.length === 0 && effectiveMatrixRows.length === 0 ? (
                <div className="panel panel-pad" style={{ fontSize: 12.5, color: 'var(--text-muted)', textAlign: 'center' }}>
                  {profileFetchError
                    ? t('后端权限矩阵加载失败，请点击上方「重试」按钮。', 'Failed to load feature matrix from server. Please click Retry above.')
                    : t('正在加载后端权限矩阵配置...', 'Loading entitlement matrix from server...')}
                </div>
              ) : (
                <div
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    overflowX: 'auto',
                    background: 'var(--bg-card)',
                  }}
                >
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, minWidth: 660 }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-subtle)' }}>
                        <th style={{ textAlign: 'left', padding: '10px 12px', fontWeight: 700, width: '44%' }}>
                          {t('功能域与能力项', 'Domain & Capability')}
                        </th>
                        {MATRIX_TIER_COLUMNS.map((col) => {
                          const isCurrent = activeNormalizedTier === col.key;
                          return (
                            <th
                              key={col.key}
                              style={{
                                textAlign: 'center',
                                padding: '8px 8px',
                                fontWeight: 700,
                                width: '14%',
                                background: isCurrent ? 'color-mix(in srgb, var(--navy) 10%, transparent)' : undefined,
                                borderLeft: '1px solid var(--border)',
                              }}
                            >
                              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                                <span style={{ color: isCurrent ? 'var(--navy)' : 'var(--text-primary)' }}>
                                  {t(col.labelZh, col.labelEn)}
                                </span>
                                <span style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--text-muted)' }}>
                                  {t(col.subZh, col.subEn)}
                                </span>
                                {isCurrent && (
                                  <span className="badge badge-navy" style={{ fontSize: 9.5, padding: '0 5px', marginTop: 1 }}>
                                    {t('当前', 'Current')}
                                  </span>
                                )}
                              </div>
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    <tbody>
                      {(domains.length > 0
                        ? domains
                        : Array.from(new Set([...freeFeatures.map((f) => f.category), ...effectiveMatrixRows.map((r) => r.category)])).map(
                            (k, idx) => ({ key: k, label: k, labelEn: k, order: idx + 1 })
                          )
                      ).map((domain) => {
                        const domainFree = freeFeatures.filter((f) => f.category === domain.key);
                        const domainPaid = effectiveMatrixRows.filter((r) => r.category === domain.key);
                        if (domainFree.length === 0 && domainPaid.length === 0) return null;
                        return (
                          <React.Fragment key={domain.key}>
                            <tr style={{ background: 'var(--bg-soft)', borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)' }}>
                              <td colSpan={5} style={{ padding: '7px 12px', fontWeight: 700, fontSize: 12, color: 'var(--navy)' }}>
                                {String(domain.order).padStart(2, '0')} · {t(domain.label, domain.labelEn)}
                              </td>
                            </tr>
                            {domainFree.map((ff) => (
                              <tr key={ff.key} style={{ borderBottom: '1px solid var(--border)' }}>
                                <td style={{ padding: '8px 12px', verticalAlign: 'top' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontWeight: 600 }}>
                                    <span>{t(ff.label, ff.labelEn)}</span>
                                    <span className="badge badge-emerald" style={{ fontSize: 9.5, padding: '0 5px' }}>
                                      {t('永久免费', 'Free')}
                                    </span>
                                  </div>
                                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                                    {t(ff.desc, ff.descEn)}
                                  </div>
                                </td>
                                {MATRIX_TIER_COLUMNS.map((col) => {
                                  const isCurrent = activeNormalizedTier === col.key;
                                  return (
                                    <td
                                      key={col.key}
                                      style={{
                                        textAlign: 'center',
                                        padding: '8px 6px',
                                        borderLeft: '1px solid var(--border)',
                                        background: isCurrent ? 'color-mix(in srgb, var(--navy) 6%, transparent)' : undefined,
                                      }}
                                    >
                                      <Check size={15} color="var(--emerald)" style={{ display: 'inline-block', verticalAlign: 'middle' }} />
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                            {domainPaid.map((row) => {
                              const badgeClass =
                                row.requiredTier === 'partner'
                                  ? 'badge-emerald'
                                  : row.requiredTier === 'max'
                                  ? 'badge-amber'
                                  : 'badge-navy';
                              const badgeText =
                                row.requiredTier === 'partner' ? 'PARTNER' : row.requiredTier === 'max' ? 'MAX' : 'PRO';
                              return (
                                <tr key={row.key} style={{ borderBottom: '1px solid var(--border)' }}>
                                  <td style={{ padding: '8px 12px', verticalAlign: 'top' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontWeight: 600 }}>
                                      <span>{t(row.label, row.labelEn)}</span>
                                      <span className={`badge ${badgeClass}`} style={{ fontSize: 9.5, padding: '0 5px' }}>
                                        {badgeText}
                                      </span>
                                      {effectiveEntitlements?.enforced && (
                                        <span
                                          style={{
                                            fontSize: 10.5,
                                            color: row.unlocked ? 'var(--emerald)' : 'var(--text-muted)',
                                            fontWeight: 600,
                                          }}
                                        >
                                          {row.unlocked ? t('· 已解锁', '· Unlocked') : t('· 未解锁', '· Locked')}
                                        </span>
                                      )}
                                    </div>
                                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                                      {t(row.desc, row.descEn)}
                                    </div>
                                  </td>
                                  {MATRIX_TIER_COLUMNS.map((col) => {
                                    const isCurrent = activeNormalizedTier === col.key;
                                    const included = Boolean(row.tiers?.[col.key]);
                                    return (
                                      <td
                                        key={col.key}
                                        style={{
                                          textAlign: 'center',
                                          padding: '8px 6px',
                                          borderLeft: '1px solid var(--border)',
                                          background: isCurrent ? 'color-mix(in srgb, var(--navy) 6%, transparent)' : undefined,
                                        }}
                                      >
                                        {included ? (
                                          <Check size={15} color="var(--emerald)" style={{ display: 'inline-block', verticalAlign: 'middle' }} />
                                        ) : (
                                          <Minus size={14} color="var(--text-muted)" style={{ display: 'inline-block', verticalAlign: 'middle', opacity: 0.55 }} />
                                        )}
                                      </td>
                                    );
                                  })}
                                </tr>
                              );
                            })}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <ComplianceDisclaimerBanner variant="card" showExecutionBoundary />
            </div>
          )}
        </div>

        <div className="modal-footer">
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {t(
              '提示：三库笔记、API Key 与交割单默认仅保存在本机；仅当你主动点击 AI 分析/交割单识别时，所选文本或图片才会直接发往你自配的 AI 服务商（本地 CSV 解析全程离线零外发）。',
              'Note: Libraries, API keys & trade records are stored locally only. Selected text or images are transmitted externally only when you explicitly invoke a remote AI provider; local CSV parsing runs 100% offline.'
            )}
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            {t('关闭', 'Close')}
          </button>
        </div>
      </div>
    </div>
  );
};
