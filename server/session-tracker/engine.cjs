'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { checkEvidenceRecord } = require('../evidence-checker.cjs');
const { calendarDate, cleanText } = require('../peer-compare-engine.cjs');
const { SESSION_RECIPES, FUND_CALIBER_NOTE, getSessionRecipe, validateFundCaliberText } = require('./recipes.cjs');
const {
  appendSnapshot,
  getDay,
  getHypothesesAtCutoff,
  filterHypothesesAtCutoff,
  resolveWorkspaceContext,
  resolveDate,
  requestError,
} = require('./store.cjs');

const GAP_TEXT = '—（数据缺口）';
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const LATER_STEPS = { auction: 'hypothesis_auction_check', midday: 'hypothesis_midday_check', close: 'hypothesis_close_verdict' };

function timestamp(value) {
  return typeof value === 'string' && TIMESTAMP_PATTERN.test(value) && calendarDate(value.slice(0, 10))
    ? Date.parse(value) : NaN;
}

function cutoffFor(date, input) {
  const cutoff = typeof input === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input)
    ? date + 'T' + input + ':00+08:00' : input;
  const time = timestamp(cutoff);
  if (!Number.isFinite(time) || time < Date.parse(date + 'T00:00:00+08:00')) {
    throw requestError(400, '截止点须为有效的带时区时间，且位于追踪日期当天或之后。');
  }
  const local = new Date(time + 8 * 60 * 60 * 1000).toISOString();
  return local.slice(0, time % 1000 ? 23 : 19) + '+08:00';
}

function gateEvidence(date, cutoff, facts) {
  const checked = checkEvidenceRecord({ review_date: date, mode: 'daily', cutoff, facts });
  const byId = new Map();
  for (const fact of facts) {
    if (typeof fact?.id === 'string') byId.set(fact.id, byId.has(fact.id) ? null : fact);
  }
  const blocked = new Map();
  const cutoffTime = timestamp(cutoff);
  for (const fact of facts) {
    if (!fact || typeof fact !== 'object') continue;
    if (calendarDate(fact.date) && fact.date > date) {
      blocked.set(fact, '证据日期晚于追踪日期。');
    } else if (timestamp(fact.available_at) > cutoffTime) {
      blocked.set(fact, '该证据的首次可得时间晚于截止点。');
    }
  }

  let changed;
  do {
    changed = false;
    const blockedIds = new Set([...blocked.keys()].map(fact => fact.id).filter(id => typeof id === 'string'));
    for (const fact of facts) {
      if (Array.isArray(fact?.subtract_pp) && !blocked.has(fact) && fact.subtract_pp.some(id => blockedIds.has(id))) {
        blocked.set(fact, '复算所需的证据晚于截止点。');
        changed = true;
      }
    }
  } while (changed);

  function dependencies(root) {
    const collected = new Set();
    const visiting = new Set();
    function visit(fact) {
      if (!fact || visiting.has(fact) || blocked.has(fact) || byId.get(fact.id) !== fact) return false;
      if (collected.has(fact)) return true;
      visiting.add(fact);
      if (Array.isArray(fact.subtract_pp) && !fact.subtract_pp.every(id => visit(byId.get(id)))) return false;
      visiting.delete(fact);
      collected.add(fact);
      return true;
    }
    return visit(root) ? [...collected] : null;
  }

  const passedFacts = [];
  let invalidCount = 0;
  for (const fact of facts) {
    if (blocked.has(fact)) continue;
    const subset = dependencies(fact);
    if (!subset || !checkEvidenceRecord({ review_date: date, mode: 'daily', cutoff, facts: subset }).ok) {
      invalidCount++;
      continue;
    }
    if (fact.state === 'observed') passedFacts.push(fact);
  }
  const blockedItems = facts.filter(fact => blocked.has(fact)).map(fact => ({
    id: cleanText(fact.id) || '未登记编号',
    metric: cleanText(fact.metric) || '未登记指标',
    availableAt: Number.isFinite(timestamp(fact.available_at)) ? fact.available_at : null,
    cutoff,
    reason: blocked.get(fact),
  }));
  const errors = [];
  if (!facts.length) errors.push('本时段未登记证据。');
  if (blockedItems.length) errors.push('含晚于截止点或追踪日期的证据，相关观察及依赖复算已排除。');
  if (invalidCount || (!checked.ok && !errors.length)) errors.push('部分证据的出处、时点或复算关系无法核对。');
  return {
    passedFacts,
    blockedFacts: [...blocked.keys()],
    summary: {
      totalFacts: facts.length, passedCount: passedFacts.length,
      missingCount: facts.length - passedFacts.length - blockedItems.length,
      blockedFutureCount: blockedItems.length, checkOk: checked.ok && !blockedItems.length && !invalidCount,
      blockedItems, errors,
    },
  };
}

function evaluateEvidenceAtCutoff(date, cutoff, facts) {
  date = resolveDate(date);
  cutoff = cutoffFor(date, cutoff);
  if (!Array.isArray(facts)) throw requestError(400, '证据须为列表。');
  return gateEvidence(date, cutoff, facts).summary;
}

function evidenceRecordOf(packet) {
  if (!packet || typeof packet !== 'object') return packet;
  if (Object.prototype.hasOwnProperty.call(packet, 'evidenceRecord') && packet.evidenceRecord !== undefined) {
    return packet.evidenceRecord;
  }
  if (Object.prototype.hasOwnProperty.call(packet, 'evidence_record') && packet.evidence_record !== undefined) {
    return packet.evidence_record;
  }
  return packet;
}

function inspectMarketPacketAtCutoff(packet, cutoff) {
  const record = evidenceRecordOf(packet);
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw requestError(422, '本地行情包证据格式无效。');
  }
  const date = record?.review_date ?? packet?.requestedDate ?? packet?.actualTradeDate;
  if (!calendarDate(date)) throw requestError(422, '行情包缺少有效的追踪日期。');
  if (Object.prototype.hasOwnProperty.call(record, 'facts') && !Array.isArray(record.facts)) {
    throw requestError(422, '本地行情包证据格式无效。');
  }
  return evaluateEvidenceAtCutoff(date, cutoff, record.facts ?? []);
}

function packetMatchesWorkspace(packet, ctx) {
  if (!packet || typeof packet !== 'object') return false;
  const pktWs = typeof packet.workspaceId === 'string' && packet.workspaceId.trim() ? packet.workspaceId.trim() : null;
  if (pktWs) {
    return path.resolve(pktWs).toLowerCase() === path.resolve(ctx.workspaceId).toLowerCase();
  }
  // Unmarked legacy packets are ONLY accepted in the default workspace — never in a switched non-default workspace!
  return Boolean(ctx.isDefaultWorkspace);
}

async function loadWorkspacePacketFacts(date, recipe, cutoff, params, opts, ctx) {
  let packet = opts.marketPacket ?? opts.packet ?? params.marketPacket ?? params.packet;
  let workspaceRejected = false;
  if (!packet && typeof opts.loadMarketPacket === 'function') {
    packet = await opts.loadMarketPacket(date, recipe.id, cutoff, {
      workspaceId: ctx.workspaceId,
      packetsDir: ctx.packetsDir,
    });
  }
  if (!packet && !opts.loadMarketPacket) {
    try {
      const file = path.join(ctx.packetsDir, date + '_intraday_packet.json');
      const parsed = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw requestError(422, '本地行情包证据格式无效。');
      }
      if (packetMatchesWorkspace(parsed, ctx)) packet = parsed;
      else workspaceRejected = true;
    } catch (error) {
      if (error.statusCode) throw error;
      if (error.code !== 'ENOENT') throw requestError(503, '本地行情包暂不可读。');
    }
  } else if (packet && !packetMatchesWorkspace(packet, ctx)) {
    packet = null;
    workspaceRejected = true;
  }
  const record = evidenceRecordOf(packet);
  if (packet != null && (!record || typeof record !== 'object' || Array.isArray(record))) {
    throw requestError(422, '本地行情包证据格式无效。');
  }
  const hasExplicitFacts = record != null && Object.prototype.hasOwnProperty.call(record, 'facts');
  if (hasExplicitFacts && !Array.isArray(record.facts)) {
    throw requestError(422, '本地行情包证据格式无效。');
  }
  return {
    facts: hasExplicitFacts ? record.facts : [],
    stepFacts: opts.stepFacts ?? params.stepFacts,
    workspaceRejected,
  };
}

function requiredStepCoverage(recipe, date, cutoff, facts, stepFacts) {
  const gate = gateEvidence(date, cutoff, facts);
  const eligible = gate.passedFacts.filter(fact => matchesPolicy(fact, date, recipe, stepFacts));
  const reqSteps = recipe.steps.filter(step => step.required);
  let okRequiredCount = 0;
  let coreCoveredCount = 0;
  let requiredPassedFacts = 0;
  for (const step of reqSteps) {
    const stepEligible = eligible.filter(fact => factStep(fact, recipe, stepFacts) === step.id);
    const res = renderStep(step, eligible, gate.blockedFacts, [], recipe, stepFacts);
    if (res.status === 'ok') okRequiredCount++;
    if (step.id === 'midday_breadth_vol') {
      coreCoveredCount += 3 - checkMiddayCoreCoverage(stepEligible).length;
    } else if (stepEligible.length > 0) {
      coreCoveredCount += 1;
    }
    requiredPassedFacts += stepEligible.length;
  }
  return { gate, totalRequired: reqSteps.length, okRequiredCount, coreCoveredCount, requiredPassedFacts };
}

async function loadFacts(date, recipe, cutoff, params, opts, ctx) {
  const provided = opts.facts ?? params.facts;
  if (provided != null) return { facts: provided, stepFacts: opts.stepFacts ?? params.stepFacts };

  if (typeof opts.loadFacts === 'function') {
    const loaded = await opts.loadFacts({
      date, sessionId: recipe.id, cutoff, note: cleanText(params.note),
      workspaceId: ctx.workspaceId, packetsDir: ctx.packetsDir,
    });
    if (Array.isArray(loaded)) return { facts: loaded, stepFacts: opts.stepFacts ?? params.stepFacts };
    if (loaded && typeof loaded === 'object' && Array.isArray(loaded.facts)) {
      return { facts: loaded.facts, stepFacts: loaded.stepFacts ?? opts.stepFacts ?? params.stepFacts };
    }
    return { facts: loaded, stepFacts: opts.stepFacts ?? params.stepFacts };
  }

  let liveFacts = null;
  let liveStepFacts = opts.stepFacts ?? params.stepFacts;
  if (typeof opts.collectLiveEvidence === 'function') {
    try {
      const collected = await opts.collectLiveEvidence(recipe.id, date, cutoff, {
        workspaceId: ctx.workspaceId,
        packetsDir: ctx.packetsDir,
        note: cleanText(params.note),
      });
      if (Array.isArray(collected)) {
        liveFacts = collected;
      } else if (collected && typeof collected === 'object' && Array.isArray(collected.facts)) {
        liveFacts = collected.facts;
        liveStepFacts = collected.stepFacts ?? liveStepFacts;
      }
    } catch {
      // Fall back to workspace market packet cleanly when live collector fails.
    }
  }
  const liveHasObserved = Array.isArray(liveFacts) && liveFacts.some(item => item && item.state === 'observed');
  if (liveHasObserved) {
    const liveCov = requiredStepCoverage(recipe, date, cutoff, liveFacts, liveStepFacts);
    if (liveCov.okRequiredCount === liveCov.totalRequired && liveCov.totalRequired > 0) {
      return { facts: liveFacts, stepFacts: liveStepFacts };
    }
    // Even if auxiliary facts passed, when required steps lack complete cutoff-valid coverage, safely probe frozen workspace local archive.
    try {
      const archive = await loadWorkspacePacketFacts(date, recipe, cutoff, params, opts, ctx);
      if (Array.isArray(archive?.facts) && archive.facts.length > 0) {
        const archCov = requiredStepCoverage(recipe, date, cutoff, archive.facts, archive.stepFacts);
        const archiveBetter = archCov.okRequiredCount > liveCov.okRequiredCount
          || (archCov.okRequiredCount === liveCov.okRequiredCount && archCov.coreCoveredCount > liveCov.coreCoveredCount)
          || (archCov.okRequiredCount === liveCov.okRequiredCount && archCov.coreCoveredCount === liveCov.coreCoveredCount && archCov.requiredPassedFacts > liveCov.requiredPassedFacts);
        if (archiveBetter) {
          const blockedN = liveCov.gate.summary.blockedFutureCount;
          const liveFallbackNote = blockedN > 0
            ? `实时采集有 ${blockedN} 条观测晚于截止点已被拦截且必选步骤未就绪，已自动回退使用当前工作区截止点前的本地档案。`
            : '实时采集未补齐本时段必选步骤的核心观测，已自动回退使用当前工作区本地档案。';
          return { ...archive, liveFallbackNote };
        }
      }
    } catch {
      return {
        facts: liveFacts,
        stepFacts: liveStepFacts,
        liveFallbackNote: '本地行情包解析失败或格式损坏，已保留本次实时采集批次。',
      };
    }
    return { facts: liveFacts, stepFacts: liveStepFacts };
  }

  if (Array.isArray(liveFacts) && liveFacts.length > 0) {
    try {
      const archive = await loadWorkspacePacketFacts(date, recipe, cutoff, params, opts, ctx);
      if (Array.isArray(archive?.facts) && archive.facts.length > 0) {
        return archive;
      }
      return { facts: liveFacts, stepFacts: liveStepFacts, workspaceRejected: archive?.workspaceRejected };
    } catch {
      return {
        facts: liveFacts,
        stepFacts: liveStepFacts,
        liveFallbackNote: '本地行情包解析失败或格式损坏，已保留本次实时采集批次。',
      };
    }
  }

  const archive = await loadWorkspacePacketFacts(date, recipe, cutoff, params, opts, ctx);
  if (Array.isArray(archive?.facts) && archive.facts.length > 0) {
    return archive;
  }
  return { facts: Array.isArray(liveFacts) ? liveFacts : [], stepFacts: liveStepFacts, workspaceRejected: archive?.workspaceRejected };
}

function factStep(fact, recipe, stepFacts) {
  const explicit = fact.stepId ?? fact.step_id ?? fact.recipeStep;
  if (typeof explicit === 'string') return explicit;
  const assigned = recipe.steps.find(step => Array.isArray(stepFacts?.[step.id]) &&
    stepFacts[step.id].includes(fact.id));
  if (assigned) return assigned.id;
  const label = [fact.metric, fact.scope, fact.id].filter(Boolean).join(' ');
  if (/\bETF\b/i.test(label) && /官方份额|份额披露|清算/.test(label)) return 'etf_official_note';
  if (/午盘|半日|上午/.test(label)) {
    return /资金|大单|主力|ETF/i.test(label) ? 'midday_fund_proxy' : 'midday_breadth_vol';
  }
  if (/竞价/.test(label)) return 'auction_pulse';
  if (/隔夜.*(?:情报|线索)|intel_overnight/.test(label)) return 'intel_overnight';
  if (/隔夜|外围|宏观锚点|overnight_global/.test(label)) return 'overnight_global';
  if (/盘前风险|异动红线|前日温度|premarket_risk/.test(label)) return 'premarket_risk';
  if (/收盘|全天|涨跌停|涨停|跌停|连板|封板|当日成交额|红盘率|剪刀差/.test(label)) return 'close_market_summary';
  return null;
}

function matchesPolicy(fact, date, recipe, stepFacts) {
  const stepId = factStep(fact, recipe, stepFacts);
  if (stepId && !recipe.steps.some(step => step.id === stepId)) return false;
  const label = [fact.metric, fact.scope].filter(Boolean).join(' ');
  if (recipe.id === 'pre_market' && fact.date === date && /日K|日线|当日收盘|全天成交/i.test(label)) return false;
  if (recipe.id === 'midday' && stepId === 'midday_fund_proxy') {
    return validateFundCaliberText(label) && !/官方份额|一级申赎数据/.test(label);
  }
  if (recipe.id === 'midday' && !stepId && /大单.*净流|主力.*净流|\bETF\b/i.test(label)) return false;
  return true;
}

const inline = value => (cleanText(value) || '').replace(/\s+/gu, ' ').replace(/[\\*_\[\]<>]/g, '\\$&');

function renderFact(fact) {
  return inline(fact.metric) + '：' + fact.value + (fact.unit === '%' ? '%' : ' ' + inline(fact.unit));
}

function classifyMiddayCoreFact(fact) {
  // Classify STRICTLY from fact.metric / fact.id (NEVER fact.scope description text) into at most ONE core category!
  const metric = cleanText(fact?.metric) || '';
  const id = cleanText(fact?.id) || '';
  const isVol = /成交额|成交量|量能/.test(metric) || /(?:^|[_-])(?:vol|amt|turnover)(?:$|[_-])/i.test(id);
  const isBreadth = /红盘率|红盘|广度|涨跌家数|涨跌比|上涨家数/.test(metric) || /(?:^|[_-])(?:breadth|red_?rate)(?:$|[_-])/i.test(id);
  const isTemp = /温度|情绪分|盘面情绪/.test(metric) || /(?:^|[_-])(?:temp|temperature|sentiment)(?:$|[_-])/i.test(id);
  const hits = [];
  if (isVol) hits.push('成交额/量能');
  if (isBreadth) hits.push('市场广度');
  if (isTemp) hits.push('盘面温度');
  return hits.length === 1 ? hits[0] : null;
}

function checkMiddayCoreCoverage(matched) {
  const requiredCategories = ['成交额/量能', '市场广度', '盘面温度'];
  const covered = new Set();
  for (const fact of matched) {
    const cat = classifyMiddayCoreFact(fact);
    if (cat) covered.add(cat);
  }
  return requiredCategories.filter(cat => !covered.has(cat));
}

function renderStep(step, passed, blocked, hypotheses, recipe, stepFacts) {
  const matched = passed.filter(fact => factStep(fact, recipe, stepFacts) === step.id);
  const hasBlock = blocked.some(fact => factStep(fact, recipe, stepFacts) === step.id);
  const base = {
    stepId: step.id, stepName: step.name, required: step.required,
    status: 'missing', summary: GAP_TEXT, reason: '缺少在截止点可核对的证据。', source: null, asOf: null,
  };
  if (step.dependsOn.includes('pre_market.hypotheses') && !hypotheses.length) {
    return { ...base, status: 'skipped_dependency', reason: '缺少截至本时段截止点已确认的盘前假设。' };
  }
  if (step.id === 'hypothesis_seed' && hypotheses.length) {
    return { ...base, status: 'ok', summary: '已登记盘前假设。', reason: null };
  }
  if (matched.length) {
    base.summary = matched.map(renderFact).join('；');
    base.source = [...new Set(matched.map(fact => cleanText(fact.source)).filter(Boolean))].join(' / ') || null;
    base.asOf = matched.map(fact => fact.available_at).sort((a, b) => timestamp(a) - timestamp(b)).at(-1);
    if (step.id === 'midday_fund_proxy') base.summary += '。' + FUND_CALIBER_NOTE;
  }
  if (hasBlock) return { ...base, status: 'blocked_future', reason: '该步骤含晚于截止点的证据。' };
  if (step.id === 'midday_breadth_vol' && matched.length) {
    const missingCategories = checkMiddayCoreCoverage(matched);
    if (missingCategories.length > 0) {
      return {
        ...base,
        status: 'missing',
        reason: '午盘核心观测缺少：' + missingCategories.join('、') + '。',
      };
    }
  }
  if (matched.length) return { ...base, status: 'ok', reason: null };
  return base;
}

async function orderFacts(passed, hypotheses, { sessionId, date, cutoff }, params, opts) {
  if (params.useAi !== true || typeof opts.summarizeWithAi !== 'function' || !passed.length) return passed;
  const confirmed = hypotheses.filter(item => item.confirmedByUser);
  let timer;
  try {
    const candidate = await Promise.race([
      Promise.resolve().then(() => opts.summarizeWithAi({
        sessionId,
        date,
        cutoff,
        facts: passed.map(fact => ({ id: cleanText(fact.id), metric: cleanText(fact.metric), value: fact.value, unit: cleanText(fact.unit) })),
        hypothesisIds: confirmed.map(item => item.hypothesisId),
        hypotheses: confirmed,
      })),
      new Promise(resolve => { timer = setTimeout(resolve, 2500); }),
    ]);
    if (!Array.isArray(candidate?.factIds)) return passed;
    const validIds = new Set(passed.map(fact => cleanText(fact.id)));
    const dedupIds = [];
    for (const rawId of candidate.factIds) {
      const id = cleanText(rawId);
      if (id && validIds.has(id) && !dedupIds.includes(id)) dedupIds.push(id);
    }
    const suggested = new Map(dedupIds.map((id, i) => [id, i]));
    return [...passed].sort((a, b) => (suggested.get(cleanText(a.id)) ?? Infinity) - (suggested.get(cleanText(b.id)) ?? Infinity));
  } catch {
    return passed;
  } finally {
    clearTimeout(timer);
  }
}

async function runSessionRecipe(params = {}, opts = {}) {
  const recipe = getSessionRecipe(params.sessionId);
  if (!recipe) throw requestError(400, '请选择有效的追踪时段。');
  const ctx = resolveWorkspaceContext(opts);
  const frozenOpts = { ...opts, _frozenWorkspaceContext: ctx };
  const date = resolveDate(params.date, frozenOpts);
  const defaultCutoff = cutoffFor(date, recipe.cutoffHHMM);
  const cutoff = cutoffFor(date, params.cutoffOverride ?? defaultCutoff);
  if (recipe.id !== 'close' && timestamp(cutoff) > timestamp(defaultCutoff)) {
    throw requestError(400, '该时段的截止点须早于或等于配方截止点。');
  }
  const { facts, stepFacts, workspaceRejected, liveFallbackNote } = await loadFacts(date, recipe, cutoff, params, frozenOpts, ctx);
  if (!Array.isArray(facts)) throw requestError(422, '行情证据须为列表。');
  const gate = gateEvidence(date, cutoff, facts);
  if (workspaceRejected) {
    gate.summary.errors.push('行情包工作区归属不匹配或缺少归属标记，已按工作区隔离跳过。');
  }
  if (liveFallbackNote) {
    gate.summary.errors.push(liveFallbackNote);
  }

  const readHypothesesAtCutoff = () => filterHypothesesAtCutoff(getDay(date, frozenOpts).hypotheses, cutoff)
    .filter(item => recipe.id === 'pre_market' || item.confirmedByUser);

  const eligible = gate.passedFacts.filter(fact => matchesPolicy(fact, date, recipe, stepFacts));
  const passed = params.useAi === true && typeof frozenOpts.summarizeWithAi === 'function'
    ? await orderFacts(eligible, readHypothesesAtCutoff(), { sessionId: recipe.id, date, cutoff }, params, frozenOpts)
    : eligible;
  const hypotheses = readHypothesesAtCutoff();
  const stepResults = recipe.steps.map(step => renderStep(step, passed, gate.blockedFacts, hypotheses, recipe, stepFacts));
  const notReady = stepResults.some(step => step.required && step.status !== 'ok');
  const selected = passed.filter(fact => factStep(fact, recipe, stepFacts) === 'overnight_global');
  const seed = recipe.id === 'pre_market' && !notReady && !hypotheses.length && selected.length ? {
    fact: renderFact(selected[0]), source: selected[0].source,
    implication: '隔夜变化是否延续仍待当日行情核对。',
    aShareTransmission: '观察竞价与午盘的相关行业相对基准强弱，确认是否出现同向传导。',
    falsifyCondition: '若相关行业相对基准未呈现同向变化，或收盘数据不可核对，则记录反证或数据缺口。',
    benchmark: '沪深300', expiryNote: '当日收盘复核。',
  } : null;
  if (seed) {
    const seedStep = stepResults.find(step => step.stepId === 'hypothesis_seed');
    Object.assign(seedStep, { status: 'ok', summary: '已生成待确认的盘前假设。', reason: null });
  }
  const partial = stepResults.some(step => step.status !== 'ok') || !gate.summary.checkOk;
  const status = notReady ? 'not_ready' : partial ? 'partial' : 'ready';
  const statusReason = notReady ? '数据未就绪，已保留其他可核对的观察。'
    : partial ? '核心步骤已就绪，部分观察仍有缺口或待核对。' : null;
  const observations = [];
  if (LATER_STEPS[recipe.id]) {
    for (const fact of passed.filter(item => factStep(item, recipe, stepFacts) === LATER_STEPS[recipe.id])) {
      const hypothesisId = fact.hypothesisId ?? fact.hypothesis_id;
      if (hypotheses.some(item => item.hypothesisId === hypothesisId)) {
        observations.push({ hypothesisId, observation: renderFact(fact), evidenceNote: fact.source });
      }
    }
  }
  const summaryLines = ['## ' + recipe.name, ...stepResults.map(step => '- ' + step.stepName + '：' + step.summary)];
  const other = passed.filter(fact => factStep(fact, recipe, stepFacts) === null);
  if (other.length) summaryLines.push('### 其他已核对事实', ...other.map(fact => '- ' + renderFact(fact)));
  if (recipe.id === 'midday') summaryLines.push('', FUND_CALIBER_NOTE);
  const snapshot = appendSnapshot({
    date, sessionId: recipe.id, cutoff, status, statusReason, experimental: recipe.experimental, stepResults,
    evidenceSummary: gate.summary, linkedHypothesisIds: hypotheses.map(item => item.hypothesisId),
    summaryMarkdown: summaryLines.join('\n'),
  }, frozenOpts, { seed, observations });
  return { ok: true, snapshot };
}

function getSessionTrackerDay(date, opts = {}) {
  const ctx = resolveWorkspaceContext(opts);
  const frozenOpts = { ...opts, _frozenWorkspaceContext: ctx };
  date = resolveDate(date, frozenOpts);
  const day = getDay(date, frozenOpts);
  let hypotheses = day.hypotheses;
  let snapshots = day.snapshots;
  if (opts.cutoff != null && String(opts.cutoff).trim() !== '') {
    const effCutoff = cutoffFor(date, opts.cutoff);
    const cutoffMs = timestamp(effCutoff);
    hypotheses = filterHypothesesAtCutoff(day.hypotheses, effCutoff);
    snapshots = day.snapshots.filter(s => {
      const createdMs = Date.parse(s.createdAt);
      const snapCutMs = timestamp(s.cutoff);
      return (Number.isFinite(snapCutMs) ? snapCutMs <= cutoffMs : true) &&
        (Number.isFinite(createdMs) ? createdMs <= cutoffMs : true);
    });
  }
  return { ok: true, date, recipes: SESSION_RECIPES, hypotheses, snapshots, fundCaliberNote: FUND_CALIBER_NOTE };
}

function codeSpan(value) {
  return '`' + (cleanText(value) || '').replace(/[\r\n`]+/g, ' ').trim() + '`';
}

function formatAlertUpdateForHandoff(update, opts = {}) {
  const recipeName = getSessionRecipe(update.sessionId)?.name || update.sessionId;
  const ae = update.alertEvidence;
  if (!ae) {
    return (
      recipeName +
      '：' +
      inline(update.observation) +
      (update.evidenceNote ? '（依据：' + inline(update.evidenceNote) + '）' : '')
    );
  }

  const parts = [`${recipeName}（预警证据 ${codeSpan(ae.alertId)} · 来源 ${codeSpan(ae.source)}）：${inline(ae.name)}(${inline(ae.code)}) · ${inline(ae.signalLabel)}`];
  if (ae.ruleCondition) {
    parts.push(`条件 ${codeSpan(ae.ruleCondition)}${ae.threshold != null ? ` / 阈值 ${inline(String(ae.threshold))}` : ''}`);
  } else if (ae.threshold != null) {
    parts.push(`阈值 ${inline(String(ae.threshold))}`);
  } else if (ae.note) {
    parts.push(`说明 ${inline(ae.note)}`);
  }

  if (ae.triggerPrice != null) {
    parts.push(
      `触发价 ${ae.triggerPrice}${ae.triggerPct != null ? `（${ae.triggerPct >= 0 ? '+' : ''}${ae.triggerPct}%）` : ''}`
    );
  } else if (ae.triggerPct != null) {
    parts.push(`触发涨跌幅 ${ae.triggerPct >= 0 ? '+' : ''}${ae.triggerPct}%`);
  }

  const closeMap = opts.closePriceMap && typeof opts.closePriceMap === 'object' ? opts.closePriceMap : null;
  const review = update.closeReview;
  const rawClose = review?.price ?? ae.closePrice ?? closeMap?.[ae.secid] ?? closeMap?.[ae.code] ?? null;
  const closePrice = rawClose != null && Number.isFinite(Number(rawClose)) ? Number(rawClose) : null;
  if (closePrice != null) {
    if (ae.triggerPrice != null && Number(ae.triggerPrice) > 0) {
      const diffPct = (((closePrice - Number(ae.triggerPrice)) / Number(ae.triggerPrice)) * 100).toFixed(2);
      parts.push(`收盘价 ${closePrice}（较触发价 ${Number(diffPct) >= 0 ? '+' : ''}${diffPct}%）`);
    } else {
      parts.push(`收盘价 ${closePrice}`);
    }
  } else {
    parts.push('收盘价待补');
  }

  if (review) parts.push(`${review.note}〔${review.date} · ${codeSpan(review.source)}〕`);
  const barTimeLabel = ae.barTime ? `行情时点 ${inline(ae.barTime)}` : '行情时点未知';
  parts.push(`${barTimeLabel} / 触发 ${inline(ae.triggeredAt)} / 挂载 ${inline(update.recordedAt)}`);
  if (update.userJudgmentNote) {
    parts.push(`研判备注：${inline(update.userJudgmentNote)}`);
  }
  return parts.join('；');
}

const ALERT_CLOSE_VERDICTS = { held: '成立', lost: '证伪', unassessable: '未获得，不判定' };

function alertCloseChecks(hypotheses) {
  const rows = [];
  for (const hypothesis of hypotheses) {
    for (const update of hypothesis.updates || []) {
      const alert = update.alertEvidence;
      if (!alert) continue;
      const status = update.closeReview?.status;
      rows.push({
        anchor: hypothesis.hypothesisId + ' / ' + alert.alertId,
        preset: alert.name + ' · ' + (alert.ruleCondition || alert.signalLabel) +
          (alert.threshold == null ? '' : ' · 阈值 ' + alert.threshold),
        evidence: formatAlertUpdateForHandoff(update),
        verdict: ALERT_CLOSE_VERDICTS[status] || '待核',
      });
    }
  }
  return rows;
}

function getRecordedAlertCloseChecks(date, opts = {}) {
  const ctx = resolveWorkspaceContext(opts);
  const bound = { ...opts, _frozenWorkspaceContext: ctx };
  date = resolveDate(date, bound);
  const hypotheses = opts.cutoff ? getHypothesesAtCutoff(date, cutoffFor(date, opts.cutoff), bound) : getDay(date, bound).hypotheses;
  return { ok: true, date, workspaceId: ctx.workspaceId, anchorChecks: alertCloseChecks(hypotheses) };
}

// A generated review receives the recorded checks locally, after model output, at the packet's evidence cutoff.
function recordedAlertChecksForPacket(workspace, packet) {
  const workspaceId = workspace?.paths?.projectRoot;
  const day = packet?.actualTradeDate;
  if (!workspaceId || !calendarDate(day) || packet.isDemoPacket) return [];
  const context = resolveWorkspaceContext({ workspaceId });
  if (!packetMatchesWorkspace(packet, context)) return [];
  const times = [packet.fetchedAt, packet.evidenceRecord?.cutoff].filter(Boolean).map(timestamp);
  if (!times.length || times.some(time => !Number.isFinite(time))) return [];
  const cutoff = new Date(Math.min(...times)).toISOString();
  return alertCloseChecks(getHypothesesAtCutoff(day, cutoff, { _frozenWorkspaceContext: context }));
}

function buildDailyReviewHandoff(date, opts = {}) {
  const ctx = resolveWorkspaceContext(opts);
  const frozenOpts = { ...opts, _frozenWorkspaceContext: ctx };
  date = resolveDate(date, frozenOpts);
  const rawHypotheses = getDay(date, frozenOpts).hypotheses;
  const cutoff = opts.cutoff != null && String(opts.cutoff).trim() !== '' ? cutoffFor(date, opts.cutoff) : null;
  const scoped = cutoff ? filterHypothesesAtCutoff(rawHypotheses, cutoff) : rawHypotheses;
  const hypotheses = scoped.filter(hypothesis => hypothesis.confirmedByUser);
  const markdown = ['## 分时假设复核'];
  const anchorChecks = [];
  for (const hypothesis of hypotheses) {
    const observations = hypothesis.updates.map(update => formatAlertUpdateForHandoff(update, frozenOpts));
    const verdict = hypothesis.finalVerdict ?? '数据不足或环境不适用';
    const verdictNote = hypothesis.verdictNote || (hypothesis.finalVerdict === null ? '尚待人工判定。' : '');
    const source = hypothesis.source ? '（来源：' + inline(hypothesis.source) + '）' : '';
    markdown.push(
      '', '### ' + hypothesis.hypothesisId,
      '- 盘前事实：' + inline(hypothesis.fact) + source,
      '- ' + inline(hypothesis.implication),
      '- A 股传导：' + inline(hypothesis.aShareTransmission),
      '- 反证条件：' + inline(hypothesis.falsifyCondition),
    );
    if (hypothesis.compareBasket.length) markdown.push('- 对比篮子：' + hypothesis.compareBasket.map(inline).join('、'));
    if (hypothesis.benchmark) markdown.push('- 比较基准：' + inline(hypothesis.benchmark));
    if (hypothesis.expiryNote) markdown.push('- 观察期限：' + inline(hypothesis.expiryNote));
    for (const observation of observations) markdown.push('- ' + observation);
    markdown.push('- 收盘判定：' + verdict + (verdictNote ? '（' + inline(verdictNote) + '）' : ''));
    anchorChecks.push({
      anchor: hypothesis.hypothesisId, preset: hypothesis.falsifyCondition,
      evidence: [hypothesis.fact + source, ...observations, verdictNote].filter(Boolean).join('\n'),
      verdict,
    });
  }
  const draftAlerts = alertCloseChecks(scoped.filter(h => !h.confirmedByUser));
  if (draftAlerts.length) {
    markdown.push('', '### 未确认预案的预警收盘核对');
    for (const row of draftAlerts) markdown.push('- ' + row.anchor + '：' + row.evidence);
  }
  anchorChecks.push(...alertCloseChecks(hypotheses), ...draftAlerts);
  if (!hypotheses.length && !draftAlerts.length) markdown.push('', '本日暂无已确认的盘前假设。');
  return { ok: true, date, workspaceId: ctx.workspaceId, cutoff, markdownSummary: markdown.join('\n'), anchorChecks,
    hypothesisIds: hypotheses.map(item => item.hypothesisId) };
}

module.exports = {
  evaluateEvidenceAtCutoff,
  inspectMarketPacketAtCutoff,
  runSessionRecipe,
  buildDailyReviewHandoff,
  recordedAlertChecksForPacket,
  getRecordedAlertCloseChecks,
  getSessionTrackerDay,
  filterHypothesesAtCutoff,
  getHypothesesAtCutoff,
  resolveWorkspaceContext,
};
