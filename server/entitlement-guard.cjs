'use strict';

/**
 * 商业化权益门控引擎（路由级 + 能力级单一真源）
 *
 * 严格遵循《商业化总蓝图》与四档权益矩阵规范：
 * - Free 基础版：三库闭环、悬停K线迷你窗、自定义自选分组与表头、行情与数据任务中心、多指数横向总结与PDF导出、A股题材猎手、合规自定义数据源永久不拦截；
 * - Pro 专业版：多工作空间、AI 自动复盘与对账、投委会红队辩论、文献/语音/情报批量提纯、
 *   交割单 CSV/AI 解析、持久化画线预警、定时巡检/Webhook、周/月报聚合、
 *   SlimeBot L2-L3 写库与桌面挂件、品牌定制、K 线盲测回放、多图同屏、
 *   全局截面时间回溯、事后回验引擎、白盒信号矩阵历史预警回放；
 * - Max 量化版：Stage 4 Python 策略回测实验室写操作与回测执行、美股强势热点猎手与跨市场追踪；
 * - Partner 合作版：机构白标清单钩子（partner-manifest.json）；
 * - personal 开发者模式 & enforcementMode === 'permissive'（好友体验包）自动全量放行，零回归！
 */

const fs = require('node:fs');
const path = require('node:path');
const { APP_ROOT } = require('./app-paths.cjs');
const { getLicenseStatus } = require('./license-service.cjs');
const {
  ENTITLEMENT_DOMAINS,
  FREE_CORE_FEATURES,
  FEATURE_CATALOG,
} = require('./entitlement-catalog.cjs');

// 静态路由级门控映射表（对齐 Spec 2.2，除条件路由外均在此声明；注意 /api/v4/replay/dates 为启动日历只读接口，绝不静态拦截）
const STATIC_ROUTE_GUARDS = [
  { method: 'POST', path: '/api/app/workspace/switch', feature: 'multi_workspace' },
  { method: 'POST', path: '/api/app/workspace/create', feature: 'multi_workspace' },

  { method: 'POST', path: '/api/ai/daily-review/run', feature: 'ai_daily_review' },
  { method: 'POST', path: '/api/ai/daily-review/start', feature: 'ai_daily_review' },
  { method: 'POST', path: '/api/ai/reconcile/apply', feature: 'ai_daily_review' },
  { method: 'POST', path: '/api/daily-review/save-html', feature: 'ai_daily_review' },

  { method: 'POST', path: '/api/ai/judgment/start', feature: 'ic_adversarial_debate' },
  { method: 'POST', path: '/api/ai/chart-vision-analyze', feature: 'ic_adversarial_debate' },

  { method: 'POST', path: '/api/ingest/run', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/ingest/start', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/ingest/pdf-vision/analyze', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/ingest/hlg/start', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/ingest/hlg/handoff-import', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/ingest/hlg/mark-committed', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/audio/transcribe', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/intel/run', feature: 'ai_batch_ingest' },
  { method: 'POST', path: '/api/vault/import', feature: 'ai_batch_ingest' },

  { method: 'POST', path: '/api/trades/parse-csv', feature: 'trade_ledger_ai_import' },
  { method: 'POST', path: '/api/trades/parse-ai', feature: 'trade_ledger_ai_import' },

  { method: 'POST', path: '/api/chart/drawings', feature: 'custom_chart_drawings' },

  { method: 'POST', path: '/api/scheduler/config', feature: 'scheduler_webhooks' },
  { method: 'POST', path: '/api/scheduler/test-webhook', feature: 'scheduler_webhooks' },
  { method: 'POST', path: '/api/scheduler/run-scan', feature: 'scheduler_webhooks' },
  { method: 'POST', path: '/api/scheduler/run-postmarket', feature: 'scheduler_webhooks' },
  { method: 'POST', path: '/api/scheduler/run-delayed-backfill', feature: 'scheduler_webhooks' },
  { method: 'POST', path: '/api/scheduler/run-anchor-scan', feature: 'scheduler_webhooks' },

  { method: 'POST', path: '/api/periodic-review/summary', feature: 'periodic_meta_review' },
  { method: 'POST', path: '/api/periodic-review/ai', feature: 'periodic_meta_review' },
  { method: 'POST', path: '/api/periodic-review/html', feature: 'periodic_meta_review' },

  { method: 'POST', path: '/api/bot/approve', feature: 'slime_bot_autonomous' },
  { method: 'POST', path: '/api/bot/launch-desktop-pet', feature: 'slime_bot_autonomous' },

  { method: 'POST', path: '/api/brand', feature: 'brand_custom' },
  { method: 'POST', path: '/api/brand/ai-stylize', feature: 'brand_custom' },

  { method: 'POST', path: '/api/market/forward-returns', feature: 'forward_return_audit' },
  { method: 'POST', path: '/api/signals/replay', feature: 'signal_matrix_replay' },

  { method: 'POST', path: '/api/quant/env/config', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/env/setup', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/param-sweep', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/accel/benchmark', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/accel/cache/clear', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/fabric/release', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/data/sync', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/data/sync-universe', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/universe/sync', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/data/sync-fundamentals', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/data/import-csv', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/strategies', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/strategies/from-cards', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/backtest/run', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/walk-forward', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/factor-ic', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/screen', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/screen-full-market', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/published-strategies', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/published-strategies/delete', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/strategy-signals/evaluate', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/strategy-signals/batch', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/kronos/predict', feature: 'quant_backtest' },
  { method: 'POST', path: '/api/quant/screen-live', feature: 'quant_backtest' },
];

const STATIC_GUARD_INDEX = new Map(STATIC_ROUTE_GUARDS.map((r) => [`${r.method} ${r.path}`, r.feature]));
const FREE_CORE_FEATURE_KEYS = new Set(FREE_CORE_FEATURES.map((f) => f.key));

function isKnownCatalogFeatureKey(featureKey) {
  return (
    typeof featureKey === 'string' &&
    featureKey.trim() !== '' &&
    Object.prototype.hasOwnProperty.call(FEATURE_CATALOG, featureKey)
  );
}

function isFreeCoreFeatureKey(featureKey) {
  return typeof featureKey === 'string' && FREE_CORE_FEATURE_KEYS.has(featureKey);
}

function loadPartnerManifest() {
  const mp = path.join(APP_ROOT, 'partner-manifest.json');
  try {
    if (fs.existsSync(mp)) {
      const parsed = JSON.parse(fs.readFileSync(mp, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore malformed partner manifest
  }
  return null;
}

function isFeatureUnlocked(featureKey, licenseStatus = null) {
  // 永久免费基础能力显式放行
  if (isFreeCoreFeatureKey(featureKey)) return true;

  // 严格 Fail-Closed：任何未知、空值或非目录自有属性的权益键一律拒绝（无论是否 developer / permissive）
  if (!isKnownCatalogFeatureKey(featureKey)) return false;

  const lic = licenseStatus || getLicenseStatus();
  if (!lic || typeof lic !== 'object') return false;
  const meta = FEATURE_CATALOG[featureKey];

  // 开源投研精简完整版（TradeResearchOS / oss_research_lite）：已知目录能力全部放行，无付费墙
  if (lic.edition === 'open_source' && lic.enforcementMode === 'permissive') {
    return true;
  }

  // 开源社区版（Free Core）：仅开放免费基础能力，所有 Pro/Max/Partner 商业专有能力严格拦截
  if (lic.tier === 'community_oss' || lic.enforcementMode === 'open_source' || lic.edition === 'open_source') {
    return meta.requiredTier === 'free';
  }

  // personal 开发模式或 permissive（含邮箱授权全功能商业版）对已知目录能力自动放行
  if (lic.tier === 'developer' || lic.enforcementMode !== 'enforced') {
    return true;
  }

  // 检查显式特性通配符（SRW2 features 数组）
  const explicit = Array.isArray(lic.features) ? lic.features : [];
  if (
    explicit.includes('*') ||
    explicit.includes(featureKey) ||
    explicit.includes(`${meta.requiredTier}:*`)
  ) {
    return true;
  }

  if (meta.requiredTier === 'free') return true;
  if (meta.requiredTier === 'pro') return Boolean(lic.proUnlocked);
  if (meta.requiredTier === 'max') return Boolean(lic.maxUnlocked);
  if (meta.requiredTier === 'partner') return Boolean(lic.partnerUnlocked);
  // 未知档位同样严格 Fail-Closed
  return false;
}

function getNormalizedTier(licenseStatus = null) {
  const lic = licenseStatus || getLicenseStatus();
  if (!lic || typeof lic !== 'object') return 'free';
  if (lic.edition === 'open_source' && lic.enforcementMode === 'permissive') {
    return 'max';
  }
  if (lic.tier === 'community_oss' || lic.enforcementMode === 'open_source' || lic.edition === 'open_source') {
    return 'free';
  }
  if (lic.partnerUnlocked || lic.tier === 'partner') return 'partner';
  if (
    lic.maxUnlocked ||
    lic.tier === 'max_lifetime' ||
    lic.tier === 'max_annual' ||
    lic.tier === 'commercial_email' ||
    lic.tier === 'developer' ||
    lic.enforcementMode !== 'enforced'
  ) {
    return 'max';
  }
  if (lic.proUnlocked || ['pro_lifetime', 'pro_annual', 'friend_trial'].includes(lic.tier)) {
    return 'pro';
  }
  return 'free';
}

function buildFeatureTiers(requiredTier) {
  if (requiredTier === 'free') return { free: true, pro: true, max: true, partner: true };
  if (requiredTier === 'pro') return { free: false, pro: true, max: true, partner: true };
  if (requiredTier === 'max') return { free: false, pro: false, max: true, partner: true };
  if (requiredTier === 'partner') return { free: false, pro: false, max: false, partner: true };
  return { free: false, pro: false, max: false, partner: false };
}

function getEntitlementsSnapshot(licenseStatus = null) {
  const lic = licenseStatus || getLicenseStatus();
  const domainOrder = new Map(ENTITLEMENT_DOMAINS.map((d) => [d.key, d.order]));
  const features = {};
  const featureMeta = {};
  const featureMatrix = [];
  for (const [k, meta] of Object.entries(FEATURE_CATALOG)) {
    const unlocked = isFeatureUnlocked(k, lic);
    features[k] = unlocked;
    featureMeta[k] = {
      requiredTier: meta.requiredTier,
      category: meta.category,
      label: meta.label,
      labelEn: meta.labelEn,
      desc: meta.desc,
      descEn: meta.descEn,
    };
    featureMatrix.push({
      key: k,
      category: meta.category,
      requiredTier: meta.requiredTier,
      label: meta.label,
      labelEn: meta.labelEn,
      desc: meta.desc,
      descEn: meta.descEn,
      tiers: buildFeatureTiers(meta.requiredTier),
      unlocked,
    });
  }
  featureMatrix.sort((a, b) => {
    const da = domainOrder.get(a.category) ?? 99;
    const db = domainOrder.get(b.category) ?? 99;
    if (da !== db) return da - db;
    const tierOrder = { free: 0, pro: 1, max: 2, partner: 3 };
    return (tierOrder[a.requiredTier] ?? 9) - (tierOrder[b.requiredTier] ?? 9);
  });

  const unlockedTiers = ['free'];
  if (lic.proUnlocked) unlockedTiers.push('pro');
  if (lic.maxUnlocked) unlockedTiers.push('max');
  if (lic.partnerUnlocked) unlockedTiers.push('partner');

  const isPermissiveOss = lic.edition === 'open_source' && lic.enforcementMode === 'permissive';
  return {
    enforced:
      !isPermissiveOss &&
      (lic.enforcementMode === 'enforced' || lic.enforcementMode === 'open_source' || lic.edition === 'open_source') &&
      lic.tier !== 'developer',
    tier: lic.tier,
    normalizedTier: getNormalizedTier(lic),
    unlockedTiers,
    features,
    featureMeta,
    domains: ENTITLEMENT_DOMAINS,
    freeFeatures: FREE_CORE_FEATURES,
    featureMatrix,
    partnerManifest: loadPartnerManifest(),
  };
}

function buildUnknownEntitlementPayload(featureKey, licenseStatus = null) {
  const lic = licenseStatus || getLicenseStatus();
  const keyStr = typeof featureKey === 'string' ? featureKey : String(featureKey ?? '');
  return {
    ok: false,
    allowed: false,
    code: 'UNKNOWN_ENTITLEMENT_KEY',
    reason: 'unknown_entitlement_key',
    feature: keyStr,
    requiredTier: null,
    featureLabel: keyStr || '(empty)',
    machineCode: lic?.machineCode || '',
    message: `未知权益键「${keyStr || '(empty)'}」，已按默认拒绝策略（Fail-Closed）拦截。`,
  };
}

function buildUpgradeRequiredPayload(featureKey, licenseStatus = null) {
  if (!isKnownCatalogFeatureKey(featureKey)) {
    return buildUnknownEntitlementPayload(featureKey, licenseStatus);
  }
  const lic = licenseStatus || getLicenseStatus();
  const meta = FEATURE_CATALOG[featureKey];
  const tierName = meta.requiredTier === 'max' ? 'Max 量化版' : meta.requiredTier === 'partner' ? 'Partner 合作版' : 'Pro 专业版';
  const isOss = lic?.edition === 'open_source' || lic?.enforcementMode === 'open_source' || lic?.tier === 'community_oss';
  return {
    ok: false,
    allowed: false,
    code: 'UPGRADE_REQUIRED',
    reason: isOss ? 'commercial_only_in_oss' : 'upgrade_required',
    feature: featureKey,
    requiredTier: meta.requiredTier,
    featureLabel: meta.label,
    machineCode: lic.machineCode,
    message: isOss
      ? `「${meta.label}」属于全功能商业版（邮箱授权桌面安装包）专享能力；当前为开源社区版（Free Core · Apache-2.0），基础三库、看盘、温度仓位与 A 股题材猎手永久免费开放。`
      : `「${meta.label}」属于 ${tierName} 权益，请激活对应 SRW2 离线授权码后使用（当前档位：${lic.tierLabel}）。`,
  };
}

const PATTERN_ROUTE_GUARDS = [
  { method: 'POST', pattern: /^\/api\/scheduler\/run-[a-z0-9-]+$/i, feature: 'scheduler_webhooks' },
  { method: 'POST', pattern: /^\/api\/quant\/strategy-signals\/[^/]+$/i, feature: 'quant_backtest' },
  { method: 'DELETE', pattern: /^\/api\/quant\/strategies\/[^/]+$/i, feature: 'quant_backtest' },
  { method: 'DELETE', pattern: /^\/api\/quant\/runs\/[^/]+$/i, feature: 'quant_backtest' },
  { method: 'POST', pattern: /^\/api\/quant\/backtest\/[^/]+\/cancel$/i, feature: 'quant_backtest' },
  { method: '*', pattern: /^\/api\/quant\/(?:iteration-ledger|snapshots|skill|frozen-rankings|repair-symbol)(?:\/|$)/i, feature: 'quant_backtest' },
  { method: '*', pattern: /^\/api\/open\/v1(?:\/|$)/i, feature: 'open_api' },
  { method: '*', pattern: /^\/api\/im-stream(?:\/|$)/i, feature: 'im_stream_bot' },
  { method: '*', pattern: /^\/api\/industry-studio(?:\/|$)/i, feature: 'ai_batch_ingest' },
  { method: '*', pattern: /^\/api\/company(?:\/|$)/i, feature: 'ic_adversarial_debate' },
  { method: '*', pattern: /^\/api\/evidence-snapshots(?:\/|$)/i, feature: 'forward_return_audit' },
];

function checkStaticRouteFeature(method, pathname) {
  const verb = String(method || '').toUpperCase();
  const pathStr = String(pathname || '');
  const exact = STATIC_GUARD_INDEX.get(`${verb} ${pathStr}`);
  if (exact) return exact;
  for (const rule of PATTERN_ROUTE_GUARDS) {
    if ((rule.method === '*' || rule.method === verb) && rule.pattern.test(pathStr)) {
      return rule.feature;
    }
  }
  return null;
}

/**
 * 校验某功能权限；未授权或未知权益键时返回拒绝载荷（未知键严格 Fail-Closed），授权通过返回 null
 */
function checkFeatureEntitlement(featureKey, licenseStatus = null) {
  if (isFreeCoreFeatureKey(featureKey)) return null;
  if (!isKnownCatalogFeatureKey(featureKey)) {
    return buildUnknownEntitlementPayload(featureKey, licenseStatus);
  }
  const lic = licenseStatus || getLicenseStatus();
  if (isFeatureUnlocked(featureKey, lic)) return null;
  return buildUpgradeRequiredPayload(featureKey, lic);
}

/**
 * 结构化权益判定接口：返回 `{ allowed, reason, feature, requiredTier, payload }`，未知键严格返回 `{ allowed: false, reason: 'unknown_entitlement_key' }`。
 */
function evaluateFeatureEntitlement(featureKey, licenseStatus = null) {
  if (isFreeCoreFeatureKey(featureKey)) {
    return { allowed: true, reason: 'free_core_feature', feature: featureKey, requiredTier: 'free', payload: null };
  }
  if (!isKnownCatalogFeatureKey(featureKey)) {
    const payload = buildUnknownEntitlementPayload(featureKey, licenseStatus);
    return {
      allowed: false,
      reason: 'unknown_entitlement_key',
      feature: payload.feature,
      requiredTier: null,
      payload,
    };
  }
  const lic = licenseStatus || getLicenseStatus();
  const meta = FEATURE_CATALOG[featureKey];
  if (isFeatureUnlocked(featureKey, lic)) {
    return {
      allowed: true,
      reason: 'entitled',
      feature: featureKey,
      requiredTier: meta.requiredTier,
      payload: null,
    };
  }
  const payload = buildUpgradeRequiredPayload(featureKey, lic);
  return {
    allowed: false,
    reason: 'upgrade_required',
    feature: featureKey,
    requiredTier: meta.requiredTier,
    payload,
  };
}

/**
 * 合规原则：免费基础版必须永久允许用户接入自己合法购买/配置的合规数据源（POST /api/data-sources custom 模式），
 * 绝不把合规数据源接入锁进付费墙。
 */
function isCustomDataSourcePayload() {
  return false;
}

module.exports = {
  ENTITLEMENT_DOMAINS,
  FREE_CORE_FEATURES,
  FEATURE_CATALOG,
  STATIC_ROUTE_GUARDS,
  loadPartnerManifest,
  getNormalizedTier,
  isKnownCatalogFeatureKey,
  isFeatureUnlocked,
  getEntitlementsSnapshot,
  buildUnknownEntitlementPayload,
  buildUpgradeRequiredPayload,
  checkStaticRouteFeature,
  checkFeatureEntitlement,
  evaluateFeatureEntitlement,
  isCustomDataSourcePayload,
};
