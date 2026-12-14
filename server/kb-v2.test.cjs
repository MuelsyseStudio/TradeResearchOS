'use strict';

/**
 * 三库 v2（kb-v2）核心后端回归与契约验证套件（node server/kb-v2.test.cjs）
 *
 * 严格隔离在系统临时目录运行，严禁修改真实 现行三库/ 目录！
 * 覆盖：
 * 1. isNativeSqliteAvailable() 探针与 YAML 往返
 * 2. templates/starter-workspace 无损 v1→v2 迁移 + 双模 loadWorkspace() 全字段对等 + 质检零报错
 * 3. 只读抽样/全量验证 现行三库/（若存在）无损迁移、C:040←C:096 反证图谱、688809 实体检索、同义词检索、时效巡检、时间轴与逆向单文件编译（且验证原件 SHA-256 100% 零变动）
 * 4. 单卡原子写库（preview/baseHashes/commit/409乐观锁/review-log.jsonl 追加/batch 事务/台账联动/backup 回滚恢复 + SQLite 联动）
 * 5. saveTopicConsensusSummary() 活视图共识摘要落盘与 SQLite 同步
 * 6. 纯 v2 空间识别（无 现行三库/ 时 detectKbMode & hasThreeLibraries 均正确放行）
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-kb-v2-test-'));
const realSampleTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-kb-v2-real-ro-'));
const pureV2TmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-kb-v2-pure-'));

process.env.SRW_DATA_DIR = tmpDir;
process.env.SRW_STATE_DIR = tmpDir;

const {
  PATHS,
  detectKbMode,
  hasThreeLibraries,
  initializeWorkspaceDir,
  getWorkspaceProfileInfo,
} = require('./app-paths.cjs');
initializeWorkspaceDir(tmpDir, 'starter');

assert.ok(
  path.resolve(PATHS.currentDir).startsWith(path.resolve(tmpDir)),
  `SAFETY GUARD: PATHS.currentDir (${PATHS.currentDir}) must reside inside tmpDir (${tmpDir})`
);

const kb = require('./kb/index.cjs');
const store = require('./knowledge-store.cjs');
const { parseMethodology, parseCognition, sha256 } = require('./parser.cjs');
const { runQualityAudit } = require('./auditor.cjs');
const { buildMutationPlan, commitMutationPlan, restoreBackup } = require('./writer.cjs');

function fileSha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// 记录真实 现行三库/ 哈希（如存在）以确保整个测试全程严格只读、字节级零变动
const realCurrentDir = path.resolve(process.env.SRW_TEST_LEGACY_DIR || tmpDir);
const realMethodPath = path.join(realCurrentDir, '方法论卡片库.md');
const realCogPath = path.join(realCurrentDir, '行业前沿认知库.md');
const realLedgerPath = path.join(realCurrentDir, '研判与复盘台账.md');
const hasRealSample =
  !!process.env.SRW_TEST_LEGACY_DIR && fs.existsSync(realMethodPath) && fs.existsSync(realCogPath) && fs.existsSync(realLedgerPath);
if (process.env.SRW_TEST_LEGACY_DIR && !hasRealSample) {
  throw new Error('SRW_TEST_LEGACY_DIR 必须包含三个完整的只读历史文件。');
}

const realHashesBefore = hasRealSample
  ? {
      methodology: fileSha256(realMethodPath),
      cognition: fileSha256(realCogPath),
      ledger: fileSha256(realLedgerPath),
    }
  : null;

let assertions = 0;
function check(cond, msg) {
  assert.ok(cond, msg);
  assertions++;
}

try {
  // -------------------------------------------------------------------------
  // 1. 运行时探针与 YAML Frontmatter 往返
  // -------------------------------------------------------------------------
  const probe = kb.getSqliteProbeInfo();
  check(typeof kb.isNativeSqliteAvailable() === 'boolean', 'isNativeSqliteAvailable() 应返回布尔值');
  check(probe.available === kb.isNativeSqliteAvailable(), 'getSqliteProbeInfo().available 应与探针一致');
  check(kb.isNativeSqliteAvailable() === true, `当前 Node ${process.version} 应支持原生 node:sqlite`);

  const yamlSample = {
    id: 'C:001',
    num: 1,
    title: '测试：含"引号"、冒号:与括号（2026）',
    active: true,
    score: 0.85,
    emptyArr: [],
    tags: ['ai.optical', 'semi.memory'],
    nested: { score: 0.8, flag: false },
    relations: [{ type: 'conflicts_with', target: 'CF:01', note: '示例冲突' }],
  };
  const yamlMd = kb.stringifyFrontmatter(yamlSample, '## 核心论断\n正文\n  - 缩进子行');
  const yamlParsed = kb.parseFrontmatter(yamlMd);
  assert.deepEqual(yamlParsed.frontmatter, yamlSample);
  check(yamlParsed.body.includes('缩进子行'), 'YAML 往返应完整保留正文与缩进子行');

  // -------------------------------------------------------------------------
  // 2. 起步模板 v1 基线加载 → 无损迁移至 v2 → 双模 loadWorkspace() 对等性验证
  // -------------------------------------------------------------------------
  check(detectKbMode(tmpDir) === 'v1', '迁移前 detectKbMode 应为 v1');
  check(PATHS.kbMode === 'v1', '迁移前 PATHS.kbMode 应为 v1');
  const profileV1 = getWorkspaceProfileInfo();
  check(profileV1.kbMode === 'v1', '迁移前 WorkspaceProfileInfo.kbMode 应为 v1');

  const wsV1 = store.loadWorkspace();
  check(wsV1.kbMode === 'v1', 'v1 模式 loadWorkspace() 必须带 kbMode="v1"');
  check(wsV1.methodology.cards.length === 12, 'starter 模板应包含 12 张方法论卡');
  check(wsV1.methodology.conflicts.length === 2, 'starter 模板应包含 2 条冲突矩阵');
  check(wsV1.cognition.cards.length === 4, 'starter 模板应包含 4 张认知卡');

  const migRes = store.migrateCurrentWorkspaceToV2();
  check(migRes.ok === true, 'starter 模板 v1→v2 迁移必须成功');
  check(migRes.lossless.ok === true, 'starter 模板迁移字符级无损核验必须 100% 通过');
  check(migRes.originalsUnchanged === true, '迁移后原件 SHA-256 必须零变动');
  check(PATHS.kbMode === 'v2', '迁移后 PATHS.kbMode 应自动切换为 v2');
  check(getWorkspaceProfileInfo().kbMode === 'v2', '迁移后 WorkspaceProfileInfo.kbMode 应为 v2');

  // 重复迁移无 force 必须安全拒绝
  const dupMig = store.migrateCurrentWorkspaceToV2();
  check(dupMig.ok === false && dupMig.alreadyExists === true, '未传 force 重复迁移应安全返回 alreadyExists');

  const wsV2 = store.loadWorkspace();
  check(wsV2.kbMode === 'v2', 'v2 模式 loadWorkspace() 必须返回 kbMode="v2"');
  assert.equal(wsV2.methodology.cards.length, wsV1.methodology.cards.length, 'v1/v2 方法论卡数必须一致');
  assert.equal(wsV2.methodology.conflicts.length, wsV1.methodology.conflicts.length, 'v1/v2 冲突数必须一致');
  assert.equal(wsV2.cognition.cards.length, wsV1.cognition.cards.length, 'v1/v2 认知卡数必须一致');
  assert.equal(wsV2.ledger.dailyReviews.length, wsV1.ledger.dailyReviews.length, 'v1/v2 台账日度复盘数必须一致');
  assert.equal(wsV2.highFreqCards.length, wsV1.highFreqCards.length, 'v1/v2 高频复盘卡数必须一致');
  assert.deepEqual(wsV2.methodology.stats.reservedMissing, [], 'starter 模板不得包含硬编码私库保留号 150');

  // 校验 v2 扩展结构
  check(wsV2.kbSummary && wsV2.kbSummary.nodeCount === 18, 'kbSummary.nodeCount 应等于 12+4+2=18');
  check(wsV2.kbSummary.sqliteAvailable === true, 'kbSummary.sqliteAvailable 应为 true');
  check(Array.isArray(wsV2.topics) && wsV2.topics.length === 8, 'topics 应包含 8 个活视图专题');
  check(wsV2.staleReport && typeof wsV2.staleReport.activeTotal === 'number', 'staleReport 必须存在');
  const m001 = wsV2.methodology.cards.find((c) => c.id === '001');
  check(m001 && m001.v2Meta && m001.v2Meta.kbId === 'M:001', '方法论卡必须附带 v2Meta.kbId');
  check(Array.isArray(m001.v2Meta.domains) && m001.v2Meta.domains.length > 0, '方法论卡 v2Meta.domains 必须非空');
  check(m001.v2Meta.reviewEventCount === 1, 'starter 模板 M:001 应剥离 1 条复盘事件');
  const c001 = wsV2.cognition.cards.find((c) => c.id === '001');
  check(c001 && c001.v2Meta && c001.v2Meta.kbId === 'C:001', '认知卡必须附带 v2Meta.kbId');
  check(Array.isArray(c001.v2Meta.chainNodes) && c001.v2Meta.chainNodes.length > 0, '认知卡 v2Meta.chainNodes 必须非空');
  check(typeof c001.v2Meta.isExpired === 'boolean' && typeof c001.v2Meta.isCheckDue === 'boolean', '认知卡 v2Meta 应含时效布尔标记');

  // 质检引擎在 v2 WorkspaceData 上运行零 error
  const v2Audit = runQualityAudit(wsV2);
  assert.equal(v2Audit.summary.errorCount, 0, `v2 starter 模板质检应为 0 error，实际：${JSON.stringify(v2Audit.issues)}`);
  assertions++;

  // -------------------------------------------------------------------------
  // 3. 混合检索、AI 真相编译器、时效巡检、单卡时间轴与活视图共识保存
  // -------------------------------------------------------------------------
  const searchRes = store.getKbSearch({ q: '光模块 CPO 1.6T', limit: 10 });
  check(searchRes.ok === true && searchRes.results.length > 0, 'hybridSearch 应命中 starter 光互联认知卡');
  check(searchRes.results.some((r) => r.id === 'C:001'), '搜索光模块/CPO 应通过同义词/BM25 命中 C:001');

  const aiCtx = store.compileAiContextForActiveWorkspace({
    mode: 'judgment',
    query: '光模块 800G 1.6T 海外映射 MA5 乖离',
    charBudget: 8000,
  });
  check(aiCtx && aiCtx.promptText.includes('AI 真相编译上下文包'), 'compileAiContext 应生成结构化上下文包');
  check(aiCtx.charLength <= 8100, 'compileAiContext 应遵守 charBudget 预算');

  const historic = store.compileAiContextForActiveWorkspace({
    mode:'judgment', query:'光模块 CPO 1.6T', asOfDate:'2000-01-01', replayCutoff:'2000-01-01T10:00:00+08:00',
  });
  assert.equal(historic.searchMeta.results.length, 0, 'replay must exclude cards published after the cutoff');
  assert.equal(historic.topicCount + historic.refuterCount + historic.conflictCount, 0);

  const staleFuture = store.getKbStale('2027-06-01');
  check(staleFuture.ok === true && staleFuture.expiredCount === 4, '在未来日期 2027-06-01 巡检应全部标为过期');

  const timeline001 = store.getKbCardTimeline('M:001');
  check(timeline001.ok === true && timeline001.events.length === 1, 'getKbCardTimeline(M:001) 应返回 1 条复盘事件');
  const cf01InEdge = timeline001.edges.in.find((e) => e.sourceId === 'CF:01');
  check(
    Boolean(cf01InEdge && cf01InEdge.direction === 'in' && cf01InEdge.type === 'conflicts_with' && cf01InEdge.source === 'CF:01' && cf01InEdge.target === 'M:001'),
    'M:001 入边应包含 CF:01 且完整导出 direction/type/source/target 字段'
  );

  // 活视图共识摘要保存与 SQLite 同步
  const savedTopic = store.saveTopicConsensusSummary(
    'T:ai-optical',
    '## 一、当前核心共识与多空张力\n\n- **核心共识**：800G 放量与 1.6T 导入同步加速。\n- **关键分歧**：CPO 渗透节奏与可插拔周期长度。',
    { expectedTargetSha256: fileSha256(path.join(PATHS.kbTopicsDir, 'T-ai-optical.md')) }
  );
  check(savedTopic.ok === true && savedTopic.status === 'synced', 'saveTopicConsensusSummary 必须将状态更新为 synced');
  check(Boolean(savedTopic.lastSynthesizedAt), 'saveTopicConsensusSummary 必须写入 last_synthesized_at');
  const topicFileRaw = fs.readFileSync(path.join(PATHS.kbTopicsDir, 'T-ai-optical.md'), 'utf8');
  check(topicFileRaw.includes('<!-- AUTO-GENERATED:START -->'), '保存共识摘要不得破坏 AUTO-GENERATED 区块');
  check(topicFileRaw.includes('800G 放量与 1.6T 导入同步加速'), '保存共识摘要内容必须写入磁盘');
  const refreshedTopics = store.getKbTopics().topics;
  const opticalTopic = refreshedTopics.find((t) => t.id === 'T:ai-optical');
  check(opticalTopic && opticalTopic.status === 'synced' && opticalTopic.consensusSummary.includes('1.6T'), 'SQLite topics 表必须即时同步新摘要');

  // -------------------------------------------------------------------------
  // 4. 单卡原子写库（preview/commit/409乐观锁/JSONL追加/backup回滚 + SQLite联动）
  // -------------------------------------------------------------------------
  // 4a. 新增单卡 M-013 + 校验单卡 Diff + 提交 + 回滚删除
  const createPlan = buildMutationPlan('methodology.createCard', {
    system: '风控体系',
    topic: 'v2 单卡原子写入验证',
    coreThesis: '单卡写入仅改动目标单卡 MD，不重写大文件。',
    invalidationSignals: '若改动波及非目标卡片即视为失效。',
    source: 'kb-v2.test.cjs',
    credibility: 0.75,
    date: '2026-11-25',
  });
  check(createPlan.ok === true, 'v2 methodology.createCard 校验应通过');
  const createFileKeys = Object.keys(createPlan.files);
  assert.equal(createFileKeys.length, 1, '新增单卡仅应产生 1 个单卡文件变更');
  const newCardEntry = createPlan.files[createFileKeys[0]];
  check(newCardEntry.label === 'kb/cards/methodology/M-013.md', '新增单卡标签应为 kb/cards/methodology/M-013.md');
  check(newCardEntry.existedBefore === false, '新建单卡 existedBefore 应为 false');

  const createCommit = commitMutationPlan(createPlan, { actor: 'kb_v2_test' });
  check(createCommit.committed === true && createCommit.kbSync?.ok === true, '提交后应自动触发 SQLite 同步');
  check(fs.existsSync(path.join(PATHS.kbDir, 'cards', 'methodology', 'M-013.md')), 'M-013.md 必须已落盘');
  check(store.loadWorkspace().methodology.cards.some((c) => c.id === '013'), '提交后 loadWorkspace() 应包含卡片 013');

  // 回滚创建快照 -> M-013.md 必须被干净删除且 SQLite 移除 M:013
  const undoCreate = restoreBackup(createCommit.backupId, { actor: 'kb_v2_test' });
  check(undoCreate.committed === true, 'restoreBackup 回滚新建单卡必须成功');
  check(!fs.existsSync(path.join(PATHS.kbDir, 'cards', 'methodology', 'M-013.md')), '回滚后 M-013.md 必须被移除');
  check(!store.loadWorkspace().methodology.cards.some((c) => c.id === '013'), '回滚后 SQLite 与 loadWorkspace() 不得残留 013');

  // 4b. 可信度复盘调整（M-001.md + events/review-log.jsonl）+ 乐观锁 409 + 回滚还原
  const beforeM001 = fs.readFileSync(path.join(PATHS.kbDir, 'cards', 'methodology', 'M-001.md'), 'utf8');
  const beforeLog = fs.readFileSync(path.join(PATHS.kbEventsDir, 'review-log.jsonl'), 'utf8');

  const stalePlan = buildMutationPlan('methodology.adjustCredibility', {
    cardId: '001',
    delta: 0.05,
    reason: '模拟并发冲突前的旧预览',
    date: '2026-11-25',
  });
  const adjPlan = buildMutationPlan('methodology.adjustCredibility', {
    cardId: '001',
    delta: 0.05,
    reason: '实盘突破趋势线并回踩确认，验证为真',
    date: '2026-11-25',
  });
  check(adjPlan.ok === true && Object.keys(adjPlan.files).length === 2, '可信度调整应精准修改 M-001.md 与 review-log.jsonl');
  const adjCommit = commitMutationPlan(adjPlan, { actor: 'kb_v2_test' });
  check(adjCommit.committed === true, '可信度复盘调整提交应成功');

  // 用先前生成的 stalePlan 提交必须抛出 HTTP 409 乐观锁冲突
  assert.throws(
    () => commitMutationPlan(stalePlan, { actor: 'kb_v2_test' }),
    (err) => err && err.statusCode === 409,
    '并发修改后使用旧计划提交必须触发 409 乐观锁冲突'
  );
  assertions++;

  const timelineAfterAdj = store.getKbCardTimeline('M:001');
  check(timelineAfterAdj.events.length === 2, '追加复盘后 M:001 时间轴应为 2 条事件');
  check(timelineAfterAdj.card.legacyScore === 0.9, 'M:001 可信度应更新为 0.9');

  const undoAdj = restoreBackup(adjCommit.backupId, { actor: 'kb_v2_test' });
  check(undoAdj.committed === true, '回滚可信度调整快照必须成功');
  assert.equal(
    fs.readFileSync(path.join(PATHS.kbDir, 'cards', 'methodology', 'M-001.md'), 'utf8'),
    beforeM001,
    '回滚后 M-001.md 内容必须字节级还原'
  );
  assert.equal(
    fs.readFileSync(path.join(PATHS.kbEventsDir, 'review-log.jsonl'), 'utf8'),
    beforeLog,
    '回滚后 review-log.jsonl 内容必须字节级还原'
  );
  check(store.getKbCardTimeline('M:001').events.length === 1, '回滚后 SQLite 时间轴应恢复为 1 条');

  // 4c. 批量事务（新增认知卡 + 增订方法论卡 + 冲突卡）& 台账联动
  const batchPlan = buildMutationPlan('batch.commitOperations', {
    date: '2026-11-25',
    operations: [
      {
        action: 'cognition.createCard',
        payload: {
          title: '测试：AI 光模块 1.6T 批量交付加速',
          facts: '海外头部云厂 1.6T 光模块进入量产爬坡阶段。',
          evidenceLevel: 'A级（公开财报与供应链订单）',
          invalidationConditions: '云厂资本开支连续两季下修。',
          source: 'kb-v2.test.cjs',
          relatedMethodIds: '008',
        },
      },
      {
        action: 'methodology.appendAmendment',
        payload: {
          cardId: '002',
          content: '补充：极端流动性枯竭时配合单股上限 20%。',
          batchNote: 'v2单卡增订测试',
        },
      },
      {
        action: 'methodology.createConflict',
        payload: {
          title: '测试冲突：趋势持有 vs 乖离减仓',
          sides: '卡片 001 与卡片 006',
          conflictPoint: '趋势未破但短线乖离偏大',
          resolution: '保留底仓、高抛浮仓',
        },
      },
    ],
  });
  check(batchPlan.ok === true && Object.keys(batchPlan.files).length === 3, 'batch.commitOperations 应合并为 3 个单卡文件变更');
  const batchCommit = commitMutationPlan(batchPlan, { actor: 'kb_v2_test' });
  check(batchCommit.committed === true, 'batch.commitOperations 提交应成功');
  check(fs.existsSync(path.join(PATHS.kbDir, 'cards', 'cognition', 'C-005.md')), '批量新建应落盘 C-005.md');
  check(fs.existsSync(path.join(PATHS.kbDir, 'cards', 'conflicts', 'CF-03.md')), '批量新建应落盘 CF-03.md');

  // 台账日度复盘联动更新单卡 + review-log.jsonl
  const dailyPlan = buildMutationPlan('ledger.createDailyReview', {
    date: '2026-11-25',
    headline: '测试复盘：光互联领涨结构性轮动',
    marketFacts: '两市成交 1.4 万亿，光互联方向领涨。',
    score: 7.2,
    credibilityAdjustments: [{ cardId: '006', delta: 0.02, reason: 'MA5 乖离纪律有效避免追高回撤' }],
  });
  check(dailyPlan.ok === true, 'v2 ledger.createDailyReview 计划应通过校验');
  check(Boolean(dailyPlan.files.ledger), '日度复盘应写入 研判与复盘台账.md');
  check(Boolean(dailyPlan.files.kb_review_log), '日度复盘联动应追加 kb/events/review-log.jsonl');
  const dailyCommit = commitMutationPlan(dailyPlan, { actor: 'kb_v2_test' });
  check(dailyCommit.committed === true, 'v2 日度复盘提交应成功');

  // -------------------------------------------------------------------------
  // 5. 逆向单文件编译导出验证（starter workspace）
  // -------------------------------------------------------------------------
  const exported = store.exportKbMonolithSnapshots();
  check(exported.ok === true, 'exportKbMonolithSnapshots() 必须成功');
  check(fs.existsSync(exported.methodologySnapshot.path), '应生成 方法论卡片库.compiled.md');
  check(fs.existsSync(exported.cognitionSnapshot.path), '应生成 行业前沿认知库.compiled.md');
  const compiledM = parseMethodology(fs.readFileSync(exported.methodologySnapshot.path, 'utf8'));
  const compiledC = parseCognition(fs.readFileSync(exported.cognitionSnapshot.path, 'utf8'));
  assert.equal(compiledM.cards.length, 12, '逆向编译方法论卡数应精确匹配');
  assert.equal(compiledM.conflicts.length, 3, '逆向编译冲突数应包含新增 CF-03 共 3 项');
  assert.equal(compiledC.cards.length, 5, '逆向编译认知卡数应包含新增 C-005 共 5 张');
  assertions += 3;

  // -------------------------------------------------------------------------
  // 6. 纯 v2 空间识别（无 现行三库/ 时）
  // -------------------------------------------------------------------------
  fs.cpSync(PATHS.kbDir, path.join(pureV2TmpDir, 'kb'), { recursive: true });
  check(detectKbMode(pureV2TmpDir) === 'v2', '纯 v2 目录 detectKbMode 必须返回 v2');
  check(hasThreeLibraries(pureV2TmpDir) === true, '纯 v2 目录（无 现行三库/）hasThreeLibraries 必须返回 true');
  const pureWs = store.loadKbV2Workspace(path.join(pureV2TmpDir, 'kb'), pureV2TmpDir);
  check(pureWs.kbMode === 'v2' && pureWs.methodology.cards.length === 12 && pureWs.ledger.dailyReviews.length === 0, '纯 v2 目录无台账时应安全加载空台账');

  // -------------------------------------------------------------------------
  // 6b. P2-DEC-02（证据等级提取防误抽）与 P2-DEC-06（高频截面短 TTL 制度规则）
  // -------------------------------------------------------------------------
  const protoMigratorPath = process.env.SRW_TEST_PROTOTYPE_MIGRATOR;
  const migratorFnsList = [{ label: 'workbench', mod: kb }];
  if (protoMigratorPath) {
    migratorFnsList.push({ label: 'prototype', mod: require(path.resolve(protoMigratorPath)) });
  }

  for (const { label, mod } of migratorFnsList) {
    // P2-DEC-02: C:138 括号排除子句不得误抽 A/B
    const g138 = mod.extractEvidenceGrades(
      'C（资深晶圆制造产业人士自下而上独立模型，已剔除被后续A/B级事实覆盖的存储时间节点）。'
    );
    assert.deepEqual(g138, ['C'], `[${label}] C:138 括号排除项不得误抽 A/B`);
    assert.equal(g138[0], 'C', `[${label}] C:138 primaryGrade 必须为 C`);

    // P2-DEC-02: C:135 并列多源必须准确抽出 A/B
    const g135 = mod.extractEvidenceGrades(
      'A（FormFactor FY26H1财报、强一股份招股书产能/针数/均价/毛利率）；B（Yole/TechInsights历史市场规模、东吴远期TAM模型，已标注激进产能假设边界）。'
    );
    assert.deepEqual(g135, ['A', 'B'], `[${label}] C:135 多源 A/B 必须完整保留`);
    assert.equal(g135[0], 'A', `[${label}] C:135 primaryGrade 必须为 A`);

    // P2-DEC-02: C:097 144A 债券与 A股/B200/C-096 等非等级标识符不得误抽
    const g097 = mod.extractEvidenceGrades(
      'B（SOTP/测算为MS模型；SpaceX财务为估计口径；MS承销SpaceX 144A发行=利益冲突披露）'
    );
    assert.deepEqual(g097, ['B'], `[${label}] C:097 144A 不得误抽为 A 级`);
    const gNoise = mod.extractEvidenceGrades('B（各A股公司调研，参考C-096与B200报价，非A级财报）');
    assert.deepEqual(gNoise, ['B'], `[${label}] A股/C-096/B200/非A级均不得误抽`);

    // P2-DEC-02: C:040 显式下调箭头以修订后等级为准，且保留 C:029/C:079/C:128 括号内有效多源子等级
    const g040 = mod.extractEvidenceGrades(
      'A/B →**下调为B/C（被096部分证伪：搁浅口径含大量"预防性立法覆盖但无在建项目"的虚量）**'
    );
    assert.deepEqual(g040, ['B', 'C'], `[${label}] C:040 显式下调后应为 B/C`);
    assert.deepEqual(
      mod.extractEvidenceGrades('B（权威媒体多方信源；"12台产量"单一信源B-；蔡司镜头二级市场说法接近C+）'),
      ['B', 'C'],
      `[${label}] C:029 括号内合法子等级 B-/C+ 应保留`
    );
    assert.deepEqual(
      mod.extractEvidenceGrades('B（卖方预测）；预售售罄为媒体可核事实（A-）'),
      ['A', 'B'],
      `[${label}] C:128 末尾括号内 A- 应保留`
    );

    // P2-DEC-06: 高频截面卡短 TTL 规则（事件日历 / 周频快照 / 月度截面 / 常规 A+fact / 非 A 默认）
    const ttlEvent = mod.computeCognitionTtl({
      title: 'FOMC前瞻情景矩阵（9-17凌晨决议）',
      facts: '本周四凌晨决议四种情景定价',
      claimType: 'event_calendar',
      primaryGrade: 'A',
    });
    assert.equal(ttlEvent.ttlDays, 7, `[${label}] event_calendar ttlDays 应为 7`);
    assert.equal(ttlEvent.checkDays, 3, `[${label}] event_calendar checkDays 应为 3`);

    const ttlWeekly = mod.computeCognitionTtl({
      title: 'JPM Retail Radar 单周散户流向与期权拥挤度快照',
      facts: '散户单周净买入$6.2B，期权交易份额99.6%ile历史极值',
      claimType: 'fact',
      primaryGrade: 'A',
      batchTitle: '美股资金流跟踪',
    });
    assert.equal(ttlWeekly.ttlDays, 21, `[${label}] 周频快照 ttlDays 应为 21`);
    assert.equal(ttlWeekly.checkDays, 14, `[${label}] 周频快照 checkDays 应为 14`);

    const ttlMonthlyGold = mod.computeCognitionTtl({
      title: '券商9月金股共识：AI算力+资源品+创新药',
      facts: '44家券商369条金股推荐覆盖259只标的',
      claimType: 'fact',
      primaryGrade: 'A',
    });
    assert.equal(ttlMonthlyGold.ttlDays, 60, `[${label}] 9月券商金股共识 ttlDays 应为 60`);
    assert.equal(ttlMonthlyGold.checkDays, 30, `[${label}] 9月券商金股共识 checkDays 应为 30`);

    const ttlMonthlyMau = mod.computeCognitionTtl({
      title: '国内AI应用MAU分化（8月）：豆包3.14亿/千问2.72亿',
      facts: '2026年8月月活数据统计',
      claimType: 'fact',
      primaryGrade: 'A',
    });
    assert.equal(ttlMonthlyMau.ttlDays, 60, `[${label}] 月度 MAU 截面 ttlDays 应为 60`);
    assert.equal(ttlMonthlyMau.checkDays, 30, `[${label}] 月度 MAU 截面 checkDays 应为 30`);

    const ttlMonthlyFms = mod.computeCognitionTtl({
      title: 'BofA亚洲FMS 9月：中国低配-15%',
      facts: '基金经理调查显示80%要求看到AI货币化实证',
      claimType: 'fact',
      primaryGrade: 'A',
    });
    assert.equal(ttlMonthlyFms.ttlDays, 60, `[${label}] 月度 FMS 调查 ttlDays 应为 60`);
    assert.equal(ttlMonthlyFms.checkDays, 30, `[${label}] 月度 FMS 调查 checkDays 应为 30`);

    const ttlEarnings = mod.computeCognitionTtl({
      title: '企业AI需求实证（戴尔财报）',
      facts: '公司官方财报与新闻稿披露AI服务器订单同比翻倍',
      claimType: 'fact',
      primaryGrade: 'A',
      batchTitle: '第八批入库（2026-09-15，图片组：存储扩产/材料含量/应用MAU/宏观三连）',
    });
    assert.equal(ttlEarnings.ttlDays, 180, `[${label}] 常规 A+fact 财报卡应保持 180 天且不受多主题批次名污染`);
    assert.equal(ttlEarnings.checkDays, 60, `[${label}] 常规 A+fact 财报卡 checkDays 应保持 60 天`);

    const ttlDefaultB = mod.computeCognitionTtl({
      title: '光模块需求量级预测（1.6T接棒）',
      facts: '卖方模型预计明年出货倍增',
      claimType: 'forecast',
      primaryGrade: 'B',
    });
    assert.equal(ttlDefaultB.ttlDays, 90, `[${label}] 常规 B+forecast 卡应保持 90 天`);
    assert.equal(ttlDefaultB.checkDays, 60, `[${label}] 常规 B+forecast 卡 checkDays 应保持 60 天`);
    assertions += 18;
  }

  // kb-writer.cjs cognition.createCard 集成校验（P2-DEC-02 + P2-DEC-06 + 显式参数优先）
  const c138CreatePlan = buildMutationPlan('cognition.createCard', {
    date: '2026-11-28',
    title: '单测：产业人士自下而上物理底稿',
    facts: '7nm逻辑物理产能模型推演。',
    evidenceLevel: 'C（资深晶圆制造产业人士自下而上独立模型，已剔除被后续A/B级事实覆盖的存储时间节点）。',
    invalidationConditions: '中芯季报证伪。',
    source: 'kb-v2.test.cjs',
  });
  check(c138CreatePlan.ok === true, 'cognition.createCard 应对 C:138 风格证据等级校验通过');
  const c138Entry = Object.values(c138CreatePlan.files)[0];
  const c138Fm = kb.parseFrontmatter(c138Entry.after).frontmatter;
  assert.deepEqual(c138Fm.evidence_grades, ['C'], 'kb-writer 写入 C:138 风格证据等级必须仅含 ["C"]');
  assert.equal(c138Fm.primary_grade, 'C', 'kb-writer 写入 C:138 风格主等级必须为 C');

  const weeklyCreatePlan = buildMutationPlan('cognition.createCard', {
    date: '2026-11-28',
    title: 'JPM Retail Radar 单周散户流向快照',
    facts: '本周美股散户净买入$6.2B，期权拥挤度达99%分位。',
    evidenceLevel: 'A（JPM订单流统计）',
    invalidationConditions: '下周周报发布后失效。',
    source: 'JPM Retail Radar 2026-11-28',
  });
  check(weeklyCreatePlan.ok === true, 'cognition.createCard 周频快照计划应通过');
  const weeklyFm = kb.parseFrontmatter(Object.values(weeklyCreatePlan.files)[0].after).frontmatter;
  assert.equal(weeklyFm.valid_until, '2026-12-19', '周频快照 valid_until 应为 2026-11-28 + 21d');
  assert.equal(weeklyFm.next_check_date, '2026-12-12', '周频快照 next_check_date 应为 2026-11-28 + 14d');

  const monthlyCreatePlan = buildMutationPlan('cognition.createCard', {
    date: '2026-11-28',
    title: '券商12月金股共识：AI算力+资源品',
    facts: '44家券商月度金股推荐统计。',
    evidenceLevel: 'A（Wind数据统计）',
    invalidationConditions: '月度换仓后失效。',
    source: '券商金股月度汇总',
  });
  check(monthlyCreatePlan.ok === true, 'cognition.createCard 月度截面计划应通过');
  const monthlyFm = kb.parseFrontmatter(Object.values(monthlyCreatePlan.files)[0].after).frontmatter;
  assert.equal(monthlyFm.valid_until, '2027-01-27', '月度截面 valid_until 应为 2026-11-28 + 60d');
  assert.equal(monthlyFm.next_check_date, '2026-12-28', '月度截面 next_check_date 应为 2026-11-28 + 30d');

  const explicitOverridePlan = buildMutationPlan('cognition.createCard', {
    date: '2026-11-28',
    title: 'JPM Retail Radar 单周散户流向（显式覆盖日期）',
    facts: '本周美股散户净买入$6.2B。',
    evidenceLevel: 'A（JPM订单流统计）',
    invalidationConditions: '下周周报发布后失效。',
    source: 'JPM Retail Radar',
    validUntil: '2026-12-10',
    nextCheckDate: '2026-12-05',
  });
  check(explicitOverridePlan.ok === true, '显式传参 validUntil/nextCheckDate 应通过校验');
  const overrideFm = kb.parseFrontmatter(Object.values(explicitOverridePlan.files)[0].after).frontmatter;
  assert.equal(overrideFm.valid_until, '2026-12-10', '显式传入 validUntil 时必须尊重调用方参数');
  assert.equal(overrideFm.next_check_date, '2026-12-05', '显式传入 nextCheckDate 时必须尊重调用方参数');

  const regularAFactPlan = buildMutationPlan('cognition.createCard', {
    date: '2026-11-28',
    title: '英伟达2026Q3官方财报实证',
    facts: '数据中心营收创历史新高。',
    evidenceLevel: 'A（公司官方财报新闻稿）',
    invalidationConditions: '下季财报指引下修。',
    source: 'NVIDIA Q3 FY27 Earnings Release',
  });
  check(regularAFactPlan.ok === true, '常规 A+fact 财报卡计划应通过');
  const regularAFactFm = kb.parseFrontmatter(Object.values(regularAFactPlan.files)[0].after).frontmatter;
  assert.equal(regularAFactFm.valid_until, '2027-05-27', '常规 A+fact 卡 valid_until 应保持 2026-11-28 + 180d');
  assert.equal(regularAFactFm.next_check_date, '2027-01-27', '常规 A+fact 卡 next_check_date 应保持 2026-11-28 + 60d');
  assertions += 10;

  // -------------------------------------------------------------------------
  // 7. 只读真实 现行三库/ 抽样迁移与图谱真相验证（严禁触碰原件！）
  // -------------------------------------------------------------------------
  if (hasRealSample) {
    const realKbDir = path.join(realSampleTmpDir, 'kb');
    const realMig = kb.runMigration({
      methodPath: realMethodPath,
      cognitionPath: realCogPath,
      targetKbDir: realKbDir,
    });
    const realSync = kb.syncKbToSqlite(realKbDir, { forceRebuild: true, refreshTopics: true });
    const realLossless = kb.verifyLosslessMigration({
      kbDir: realKbDir,
      methodPath: realMethodPath,
      cognitionPath: realCogPath,
    });
    check(realLossless.ok === true, `真实 现行三库 无损核验必须 100% 通过：${JSON.stringify(realLossless)}`);
    check(realSync.ok === true && realSync.totals.reviewEvents >= 300, '真实三库应剥离完整逐日复盘流水');

    // 二次增量对账幂等性验证
    const secondSync = kb.syncKbToSqlite(realKbDir, { forceRebuild: false, refreshTopics: false });
    check(secondSync.insertedOrUpdated === 0, '二次增量对账应 0 重解析');

    const realV2Ws = store.loadKbV2Workspace(realKbDir, realSampleTmpDir);
    const origM = parseMethodology(fs.readFileSync(realMethodPath, 'utf8'));
    const origC = parseCognition(fs.readFileSync(realCogPath, 'utf8'));
    assert.equal(realV2Ws.methodology.cards.length, origM.cards.length, '真实三库方法论卡数必须 100% 对齐');
    assert.equal(realV2Ws.methodology.conflicts.length, origM.conflicts.length, '真实三库冲突数必须 100% 对齐');
    assert.equal(realV2Ws.cognition.cards.length, origC.cards.length, '真实三库认知卡数必须 100% 对齐');
    if (origM.stats.reservedMissing.length > 0) {
      assert.deepEqual(realV2Ws.methodology.stats.reservedMissing, origM.stats.reservedMissing, '真实三库声明缺号必须完整保留');
      assertions++;
    }

    // 若样本库包含带部分证伪互引的认知卡（如 C:040 ← C:096），验证反证图谱挂载
    const c040 = realV2Ws.cognition.cards.find((c) => c.id === '040');
    const c096 = realV2Ws.cognition.cards.find((c) => c.id === '096');
    if (c040 && c096 && /040/.test(c096.rawHeading || '')) {
      check(c040.v2Meta.refuters.some((r) => r.id === 'C:096'), 'C:040 必须挂载反证卡 C:096');
    }

    // 验证 P2-DEC-02 & P2-DEC-06 在真实 139 张认知卡（含 v1.5 归档语义）全量迁移中的精确落地
    const diffDaysISO = (fromIso, toIso) =>
      Math.round((new Date(`${toIso}T00:00:00Z`) - new Date(`${fromIso}T00:00:00Z`)) / 86400000);
    const readRealCogFm = (numStr) =>
      kb.parseFrontmatter(fs.readFileSync(path.join(realKbDir, 'cards', 'cognition', `C-${numStr}.md`), 'utf8')).frontmatter;

    const c138 = realV2Ws.cognition.cards.find((c) => c.id === '138');
    const c135 = realV2Ws.cognition.cards.find((c) => c.id === '135');
    const c097 = realV2Ws.cognition.cards.find((c) => c.id === '097');
    const c063 = realV2Ws.cognition.cards.find((c) => c.id === '063');
    const c068 = realV2Ws.cognition.cards.find((c) => c.id === '068');
    const c030 = realV2Ws.cognition.cards.find((c) => c.id === '030');
    const c085 = realV2Ws.cognition.cards.find((c) => c.id === '085');
    const c088 = realV2Ws.cognition.cards.find((c) => c.id === '088');
    const c001Real = realV2Ws.cognition.cards.find((c) => c.id === '001');

    if (c138) {
      assert.deepEqual(c138.evidenceGrades, ['C'], '真实样本迁移后 C:138 evidenceGrades 必须为 ["C"]');
      assert.equal(c138.primaryGrade, 'C', '真实样本迁移后 C:138 primaryGrade 必须为 C');
      assertions += 2;
    }
    if (c135) {
      assert.deepEqual(c135.evidenceGrades, ['A', 'B'], '真实样本迁移后 C:135 evidenceGrades 必须保持 ["A", "B"]');
      assert.equal(c135.primaryGrade, 'A', '真实样本迁移后 C:135 primaryGrade 必须保持 A');
      assertions += 2;
    }
    if (c097) {
      assert.deepEqual(c097.evidenceGrades, ['B'], '真实样本迁移后 C:097 (144A) evidenceGrades 必须为 ["B"]');
      assert.equal(c097.primaryGrade, 'B', '真实样本迁移后 C:097 primaryGrade 必须为 B');
      assertions += 2;
    }
    if (c040) {
      assert.deepEqual(c040.evidenceGrades, ['B', 'C'], '真实样本迁移后 C:040 显式下调后 evidenceGrades 必须为 ["B", "C"]');
      assert.equal(c040.primaryGrade, 'B', '真实样本迁移后 C:040 primaryGrade 必须为 B');
      assertions += 2;
    }
    // v1.5 已归档高频快照（C:063 / C:068）应落为 archived 且不分配活跃 TTL（周频 21d/14d 规则由上方独立单测与 writer 单测覆盖）
    for (const archivedCard of [c063, c068].filter(Boolean)) {
      const fm = readRealCogFm(archivedCard.id);
      if (archivedCard.isArchived) {
        assert.equal(fm.status, 'archived', `真实样本 v1.5 已归档卡 C:${archivedCard.id} status 必须为 archived`);
        assert.equal(fm.valid_until, null, `真实样本已归档卡 C:${archivedCard.id} valid_until 应为 null`);
        assert.equal(fm.next_check_date, null, `真实样本已归档卡 C:${archivedCard.id} next_check_date 应为 null`);
        assertions += 3;
      }
    }
    // 仍活跃的月度截面卡（C:030 外资月度资金流、C:085 月度 MAU、C:088 月度亚洲 FMS）迁移后应精准落入 60d/30d 短 TTL
    for (const monthlyCard of [c030, c085, c088].filter((c) => c && !c.isArchived)) {
      const fm = readRealCogFm(monthlyCard.id);
      const baseDate = fm.updated_at || fm.ingested_at;
      assert.equal(diffDaysISO(baseDate, fm.valid_until), 60, `真实样本月度截面卡 C:${monthlyCard.id} valid_until 应为基准日 + 60d`);
      assert.equal(diffDaysISO(baseDate, fm.next_check_date), 30, `真实样本月度截面卡 C:${monthlyCard.id} next_check_date 应为基准日 + 30d`);
      assertions += 2;
    }
    if (c001Real && !c001Real.isArchived) {
      const c001Fm = readRealCogFm('001');
      const baseDate = c001Fm.updated_at || c001Fm.ingested_at;
      assert.equal(diffDaysISO(baseDate, c001Fm.valid_until), 180, '真实样本 C:001 常规 A+fact 官方新闻稿应保持 180d');
      assert.equal(diffDaysISO(baseDate, c001Fm.next_check_date), 60, '真实样本 C:001 常规 A+fact 复核日应保持 60d');
      assertions += 2;
    }

    // 若样本库含 688809 标的，验证实体精确检索路由
    if (origC.cards.some((c) => (c.rawMarkdown || '').includes('688809'))) {
      const tkSearch = kb.hybridSearch(realKbDir, { ticker: '688809', query: '探针卡 MEMS', asOfDate: '2026-11-25' });
      check(tkSearch.results.length > 0 && tkSearch.detectedEntities.some((e) => e.code === '688809.SH'), '688809 实体路由必须命中');
    }

    // 验证时效巡检
    const realStale = kb.checkStaleCognition(realKbDir, '2026-11-25');
    check(typeof realStale.activeTotal === 'number', '真实三库时效巡检应正常返回结构化结果');

    // 验证逆向编译单文件与旧 parser 100% 同构
    const realCompiled = kb.compileMonolithSnapshots(realKbDir);
    const compM = parseMethodology(fs.readFileSync(realCompiled.methodologySnapshot.path, 'utf8'));
    const compC = parseCognition(fs.readFileSync(realCompiled.cognitionSnapshot.path, 'utf8'));
    assert.equal(compM.stats.totalTitles, origM.stats.totalTitles, '逆向编译方法论总标题数必须一致');
    assert.equal(compM.stats.activeCount, origM.stats.activeCount, '逆向编译方法论活跃数必须一致');
    assert.equal(compC.stats.totalCount, origC.stats.totalCount, '逆向编译认知卡总数必须一致');
    assertions += 3;

    // 最终铁律验证：真实 现行三库/ 三大文件 SHA-256 100% 未被触碰
    assert.equal(fileSha256(realMethodPath), realHashesBefore.methodology, '严禁修改现行方法论卡片库原件');
    assert.equal(fileSha256(realCogPath), realHashesBefore.cognition, '严禁修改现行认知库原件');
    assert.equal(fileSha256(realLedgerPath), realHashesBefore.ledger, '严禁修改现行台账原件');
    assertions += 3;
  }

  console.log(`TEST_KB_V2_CORE_ALL_PASSED (${assertions} assertions, realSample=${hasRealSample})`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(realSampleTmpDir, { recursive: true, force: true });
  fs.rmSync(pureV2TmpDir, { recursive: true, force: true });
}
