'use strict';

/**
 * 渐进式披露量化策略 Skill 加载器（skills/quant-workbench/）
 *
 * 按策略范式、市场与用户补充要求，动态拼装最小且完整的参考上下文：
 * - 始终加载：SKILL.md 路由红线 + references/context-api.md + assets/strategy-template.py
 * - 按需加载：references/strategy-patterns.md（按 trend / cross_section / mean_reversion 裁切对应范式）
 * - 按需加载：references/risk-and-pit.md（CN 市场、风控、情绪周期、卡片174 或多标的必载）
 */

const fs = require('node:fs');
const path = require('node:path');

const SKILL_ROOT = path.resolve(__dirname, '..', 'skills', 'quant-workbench');

const STRATEGY_STYLES = {
  auto: { id: 'auto', label: '自动推断范式', desc: '根据所选卡片与补充要求自动匹配趋势/轮动/均值回归范式' },
  trend: { id: 'trend', label: '趋势跟踪与突破', desc: '均线/突破/乖离过滤/2N 移动止损' },
  cross_section: { id: 'cross_section', label: '横截面多标的轮动', desc: '多股统一打分、先卖后买、停牌过滤与调仓容忍带' },
  mean_reversion: { id: 'mean_reversion', label: '均值回归与波段反抽', desc: '布林/RSI 企稳反抽 + 大趋势保护与硬止损' },
};

function safeReadSkillFile(relPath) {
  const target = path.resolve(SKILL_ROOT, relPath);
  const rel = path.relative(SKILL_ROOT, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Invalid skill path: ${relPath}`);
  }
  if (!fs.existsSync(target)) return '';
  return fs.readFileSync(target, 'utf8').trim();
}

function normalizeStrategyStyle(rawStyle, hintText = '') {
  const key = String(rawStyle || '').trim().toLowerCase();
  if (key && key !== 'auto' && Object.prototype.hasOwnProperty.call(STRATEGY_STYLES, key)) {
    return key;
  }
  const text = String(hintText || '');
  if (/横截面|轮动|多标的|选股|排名|top[\s_-]?k|因子|板块轮动|cross.?section|rotation/i.test(text)) {
    return 'cross_section';
  }
  if (/均值回归|超卖|反抽|布林下轨|rsi|均值|回调低吸|mean.?reversion/i.test(text)) {
    return 'mean_reversion';
  }
  return 'trend';
}

function extractPatternSection(fullPatternsMd, style) {
  if (!fullPatternsMd) return '';
  const headingByStyle = {
    trend: '## 范式一：',
    cross_section: '## 范式二：',
    mean_reversion: '## 范式三：',
  };
  const marker = headingByStyle[style];
  if (!marker) return fullPatternsMd;
  const start = fullPatternsMd.indexOf(marker);
  if (start < 0) return fullPatternsMd;
  const next = fullPatternsMd.indexOf('\n## 范式', start + marker.length);
  return (next > start ? fullPatternsMd.slice(start, next) : fullPatternsMd.slice(start)).trim();
}

function getQuantSkillManifest() {
  const files = [
    { relPath: 'SKILL.md', role: 'router' },
    { relPath: 'references/context-api.md', role: 'api' },
    { relPath: 'references/strategy-patterns.md', role: 'patterns' },
    { relPath: 'references/risk-and-pit.md', role: 'risk_and_pit' },
    { relPath: 'references/iteration-ledger.md', role: 'iteration_ledger' },
    { relPath: 'assets/strategy-template.py', role: 'template' },
  ].map((entry) => {
    const absPath = path.join(SKILL_ROOT, entry.relPath);
    const exists = fs.existsSync(absPath);
    const bytes = exists ? fs.statSync(absPath).size : 0;
    return { ...entry, exists, bytes };
  });

  return {
    ok: true,
    name: 'quant-workbench',
    rootDir: SKILL_ROOT,
    styles: Object.values(STRATEGY_STYLES),
    files,
    ready: files.every((f) => f.exists),
  };
}

function buildQuantSkillPromptContext({
  strategyStyle = 'auto',
  market = 'CN',
  cardText = '',
  extraRequirements = '',
} = {}) {
  const combinedHint = `${extraRequirements}\n${cardText}`;
  const resolvedStyle = normalizeStrategyStyle(strategyStyle, combinedHint);
  const loadedRefs = [];
  const sections = [];

  const contextApi = safeReadSkillFile('references/context-api.md');
  if (contextApi) {
    loadedRefs.push('references/context-api.md');
    sections.push(`【Skill 参考 1：SDK 与指标 API 契约】\n${contextApi}`);
  }

  const patternsAll = safeReadSkillFile('references/strategy-patterns.md');
  const patternSlice = extractPatternSection(patternsAll, resolvedStyle);
  if (patternSlice) {
    loadedRefs.push(`references/strategy-patterns.md#${resolvedStyle}`);
    sections.push(`【Skill 参考 2：命中策略范式（${STRATEGY_STYLES[resolvedStyle]?.label || resolvedStyle}）】\n${patternSlice}`);
  }

  const needRiskDoc =
    String(market || 'CN').toUpperCase() === 'CN' ||
    resolvedStyle === 'cross_section' ||
    /风控|止损|回撤|集中度|熔断|174|情绪|容忍带|T\+1|涨跌停|未来函数|pit/i.test(combinedHint);
  if (needRiskDoc) {
    const riskDoc = safeReadSkillFile('references/risk-and-pit.md');
    if (riskDoc) {
      loadedRefs.push('references/risk-and-pit.md');
      sections.push(`【Skill 参考 3：风控检查链、市场规则与 PIT 避坑】\n${riskDoc}`);
    }
  }

  const needIterationDoc =
    /留出集|迭代台账|策略家族|过拟合|样本外|holdout|iteration.?ledger|walk.?forward|wfo|负知识|validate.?strategy/i.test(
      combinedHint
    );
  if (needIterationDoc) {
    const iterDoc = safeReadSkillFile('references/iteration-ledger.md');
    if (iterDoc) {
      loadedRefs.push('references/iteration-ledger.md');
      sections.push(`【Skill 参考 4：严格留出集迭代台账与 AST 防穿越规范】\n${iterDoc}`);
    }
  }

  const templatePy = safeReadSkillFile('assets/strategy-template.py');
  if (templatePy) {
    loadedRefs.push('assets/strategy-template.py');
    sections.push(`【Skill 参考 ${needIterationDoc ? 5 : 4}：标准策略模板骨架】\n\`\`\`python\n${templatePy}\n\`\`\``);
  }

  const promptBlock = sections.join('\n\n---\n\n');
  return {
    skillName: 'quant-workbench',
    requestedStyle: strategyStyle || 'auto',
    resolvedStyle,
    resolvedStyleLabel: STRATEGY_STYLES[resolvedStyle]?.label || resolvedStyle,
    loadedRefs,
    charCount: promptBlock.length,
    promptBlock,
  };
}

module.exports = {
  SKILL_ROOT,
  STRATEGY_STYLES,
  normalizeStrategyStyle,
  getQuantSkillManifest,
  buildQuantSkillPromptContext,
};
