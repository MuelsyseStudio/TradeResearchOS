import type { EntitlementsSnapshot, LicenseStatusInfo, UpgradeRequiredEventDetail } from '../types';

export type EntitlementTierKey = 'free' | 'pro' | 'max' | 'partner';

export interface EntitlementDomainMeta {
  key: string;
  label: string;
  labelEn: string;
  order: number;
}

export interface FreeCoreFeatureMeta {
  key: string;
  category: string;
  label: string;
  labelEn: string;
  desc: string;
  descEn: string;
}

export interface EntitlementFeatureMatrixRow {
  key: string;
  category: string;
  requiredTier: EntitlementTierKey;
  label: string;
  labelEn: string;
  desc: string;
  descEn: string;
  tiers: { free: boolean; pro: boolean; max: boolean; partner: boolean };
  unlocked: boolean;
}

export interface EntitlementsFeatureMetaEntry {
  requiredTier: string;
  label: string;
  desc: string;
  category?: string;
  labelEn?: string;
  descEn?: string;
}

export interface EntitlementsSnapshotV4 extends EntitlementsSnapshot {
  normalizedTier?: EntitlementTierKey;
  domains?: EntitlementDomainMeta[];
  freeFeatures?: FreeCoreFeatureMeta[];
  featureMatrix?: EntitlementFeatureMatrixRow[];
  featureMeta?: Record<string, EntitlementsFeatureMetaEntry>;
}

export interface LicenseStatusInfoV4 extends LicenseStatusInfo {
  partnerFeatures?: string[];
}

let currentEntitlements: EntitlementsSnapshotV4 | null = null;
let currentMachineCode = '';

export function setClientEntitlements(entitlements?: EntitlementsSnapshot | null, machineCode?: string) {
  if (entitlements) currentEntitlements = entitlements as EntitlementsSnapshotV4;
  if (typeof machineCode === 'string') currentMachineCode = machineCode;
}

export function getClientEntitlements(): EntitlementsSnapshotV4 | null {
  return currentEntitlements;
}

export function getClientEntitlementDomains(snapshot?: EntitlementsSnapshot | null): EntitlementDomainMeta[] {
  const snap = (snapshot ?? currentEntitlements) as EntitlementsSnapshotV4 | null;
  if (!Array.isArray(snap?.domains)) return [];
  return [...snap.domains].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
}

export function getClientFreeCoreFeatures(snapshot?: EntitlementsSnapshot | null): FreeCoreFeatureMeta[] {
  const snap = (snapshot ?? currentEntitlements) as EntitlementsSnapshotV4 | null;
  return Array.isArray(snap?.freeFeatures) ? snap.freeFeatures : [];
}

export function getClientFeatureMatrix(snapshot?: EntitlementsSnapshot | null): EntitlementFeatureMatrixRow[] {
  const snap = (snapshot ?? currentEntitlements) as EntitlementsSnapshotV4 | null;
  return Array.isArray(snap?.featureMatrix) ? snap.featureMatrix : [];
}

export function getClientNormalizedTier(
  snapshot?: EntitlementsSnapshot | null,
  license?: LicenseStatusInfo | null
): EntitlementTierKey {
  const snap = (snapshot ?? currentEntitlements) as EntitlementsSnapshotV4 | null;
  if (snap?.normalizedTier === 'free' || snap?.normalizedTier === 'pro' || snap?.normalizedTier === 'max' || snap?.normalizedTier === 'partner') {
    return snap.normalizedTier;
  }
  if (license?.partnerUnlocked || license?.tier === 'partner' || snap?.unlockedTiers?.includes('partner')) {
    return 'partner';
  }
  if (
    license?.maxUnlocked ||
    snap?.unlockedTiers?.includes('max') ||
    (snap && !snap.enforced)
  ) {
    return 'max';
  }
  if (license?.proUnlocked || snap?.unlockedTiers?.includes('pro')) {
    return 'pro';
  }
  return 'free';
}

export function isClientFeatureUnlocked(featureKey: string): boolean {
  if (!currentEntitlements || !currentEntitlements.enforced) return true;
  if (typeof currentEntitlements.features?.[featureKey] === 'boolean') {
    return currentEntitlements.features[featureKey];
  }
  return true;
}

export function triggerUpgradeGate(featureKey: string): void {
  const meta = currentEntitlements?.featureMeta?.[featureKey];
  const matrixRow = currentEntitlements?.featureMatrix?.find((r) => r.key === featureKey);
  const requiredTier = (meta?.requiredTier || matrixRow?.requiredTier || 'pro') as 'pro' | 'max' | 'partner';
  const featureLabel = meta?.label || matrixRow?.label || featureKey;
  const tierName = requiredTier === 'max' ? 'Max 量化版' : requiredTier === 'partner' ? 'Partner 合作版' : 'Pro 专业版';
  const detail: UpgradeRequiredEventDetail = {
    ok: false,
    code: 'UPGRADE_REQUIRED',
    feature: featureKey,
    requiredTier,
    featureLabel,
    machineCode: currentMachineCode,
    message: `「${featureLabel}」属于 ${tierName} 权益，请激活对应 SRW2 离线授权码后使用。`,
  };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('srw-upgrade-required', { detail }));
  }
}

export function requireClientFeature(featureKey: string): boolean {
  if (isClientFeatureUnlocked(featureKey)) return true;
  triggerUpgradeGate(featureKey);
  return false;
}
