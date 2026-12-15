'use strict';

/**
 * SRW Agent Memory System 离线全链路回归测试（100% 临时沙箱隔离，绝不触碰真实现行三库）
 *
 * 覆盖核心不变量：
 * 1. GET / 只读接口 100% 零写盘保证（空空间不生成 .md / .jsonl / .sqlite / config）
 * 2. CRUD + 双时态 SUPERSEDE 演化链 + 人类可读 MEMORY.md 真源同步
 * 3. node:sqlite FTS5 检索 + 金融同义词扩展（光模块 <-> CPO）+ 指数时间衰减半衰期
 * 4. 分级防污染审批门（隐式风控红线必须先入 pending_approval，审批后才进 Prompt）
 * 5. 零幻觉实盘行为硬事实画像（多币种分币种聚合、卡片胜率、错因成本、硬止损覆盖率）
 * 6. 多工作空间物理隔离（切换工作空间零串味）
 * 7. 多智能体只读注入隔离（日度复盘 + 个股研判 Prompt 均含严格客观事实隔离边界）
 * 8. 备份 ZIP 导出/还原防泄密（外部 Provider API Key 强脱敏、MEMORY.md 不落入 现行三库/、还原后自动重建索引）
 * 9. SlimeBot getBotState() 附带 memoryBadge 且无运行时异常
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-agent-memory-test-'));
const wsADir = path.join(sandboxRoot, 'workspace-a');
const wsBDir = path.join(sandboxRoot, 'workspace-b');
const stateDir = path.join(sandboxRoot, 'state');

process.env.SRW_DATA_DIR = wsADir;
process.env.SRW_STATE_DIR = stateDir;

const {
  PATHS,
  initializeWorkspaceDir,
  switchActiveWorkspace,
  workspaceStateFile,
} = require('./app-paths.cjs');
const memory = require('./memory/index.cjs');
const { computeDecayFactor } = require('./memory/memory-schema.cjs');
const { loadMemoryConfigRaw, localProvider } = require('./memory/provider-registry.cjs');
const { buildDailyReviewPrompt } = require('./ai-reviewer.cjs');
const { buildJudgmentPrompt } = require('./ai-judgment.cjs');
const { exportFullBackupZip, importFullBackupZip, parseZipBuffer } = require('./backup-zip-service.cjs');
const { addTrades } = require('./trade-ledger.cjs');
const { getBotState } = require('./slime-bot.cjs');

let total = 0;
let passed = 0;
async function runTest(name, fn) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(err);
    throw err;
  }
}

async function main() {
  console.log('=== SRW Agent Memory System Offline Regression Suite ===');
  initializeWorkspaceDir(wsADir, 'blank');
  initializeWorkspaceDir(wsBDir, 'blank');

  try {
    // -------------------------------------------------------------------------
    // Test 1: Pure-read GET guarantee on fresh workspace
    // -------------------------------------------------------------------------
    await runTest('1. Pure-read GET guarantee (zero disk writes on empty workspace)', async () => {
      const paths = memory.getMemoryPaths('read');
      const ov = await memory.getMemoryOverview();
      assert.equal(ov.ok, true);
      assert.equal(ov.stats.activeCount, 0);
      assert.equal(ov.stats.pendingCount, 0);

      const sr = await memory.searchMemories({ query: '光模块' });
      assert.equal(sr.ok, true);
      assert.equal(sr.results.length, 0);

      const md = memory.readCoreMemoryMarkdown();
      assert.ok(md.includes('Agent Memory') && md.includes('MEMORY.md'), 'Fallback MEMORY.md should render in memory');

      const ctx = await memory.compileAgentMemoryContext({ agent: 'slime_bot', query: '光模块' });
      assert.equal(ctx.enabled, false);
      assert.equal(ctx.promptText, '');

      const badge = memory.getMemoryBadgeSummary();
      assert.equal(badge.activeCount, 0);

      const safeCfg = memory.getSafeMemoryConfig();
      assert.equal(safeCfg.providerId, 'local_markdown_sqlite');

      // Assert zero memory files were created on disk!
      assert.equal(fs.existsSync(paths.coreMdPath), false, 'GET must not create agent-memory-core.md');
      assert.equal(fs.existsSync(paths.episodesPath), false, 'GET must not create agent-memory-episodes.jsonl');
      assert.equal(fs.existsSync(paths.sqlitePath), false, 'GET must not create agent-memory-index.sqlite');
      assert.equal(fs.existsSync(paths.configPath), false, 'GET must not create agent-memory-config.local.json');
    });

    // -------------------------------------------------------------------------
    // Test 2: CRUD + Bi-temporal SUPERSEDE chain + MEMORY.md canonical sync
    // -------------------------------------------------------------------------
    let activeStyleId = '';
    await runTest('2. CRUD + Bi-temporal SUPERSEDE chain + canonical MEMORY.md rendering', async () => {
      const r1 = await memory.rememberMemory({
        category: 'trading_style',
        content: '偏好主板连板接力打板策略',
        source: 'explicit_user',
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.entry.status, 'active');

      const r2 = await memory.rememberMemory({
        category: 'trading_style',
        content: '转向趋势中军低吸，不再参与一字板缩量接力',
        source: 'explicit_user',
        supersedeTargetId: r1.entry.id,
        supersedeReason: '实盘风格进化升级',
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.entry.status, 'active');
      activeStyleId = r2.entry.id;

      const ov = await memory.getMemoryOverview();
      assert.equal(ov.stats.activeCount, 1);
      assert.equal(ov.stats.supersededCount, 1);
      assert.equal(ov.supersededEntries[0].id, r1.entry.id);
      assert.equal(ov.supersededEntries[0].supersededBy, r2.entry.id);
      assert.ok(ov.supersededEntries[0].supersededAt);

      const md = memory.readCoreMemoryMarkdown();
      assert.ok(md.includes('转向趋势中军低吸'), 'MEMORY.md must contain active entry');
      assert.ok(md.includes('近期演化历史') && md.includes('偏好主板连板接力打板策略'), 'MEMORY.md must retain evolution trail');

      // Active prompt context must NOT contain superseded old style
      const ctx = await memory.compileAgentMemoryContext({ agent: 'slime_bot' });
      assert.ok(ctx.promptText.includes('转向趋势中军低吸'));
      assert.ok(!ctx.promptText.includes('偏好主板连板接力打板策略'));

      // Pin & edit
      const upd = memory.updateMemoryEntry(activeStyleId, { pinned: true });
      assert.equal(upd.ok, true);
      assert.equal(upd.entry.pinned, true);

      // Soft forget a temp item
      const tmp = await memory.rememberMemory({
        category: 'interaction_pref',
        content: '临时测试偏好条目标记删除',
        source: 'manual_ui',
      });
      const delRes = memory.forgetMemoryEntry({ id: tmp.entry.id });
      assert.equal(delRes.ok, true);
      assert.equal(delRes.removed.id, tmp.entry.id);
    });

    // -------------------------------------------------------------------------
    // Test 3: FTS5 search + financial synonym expansion + temporal decay
    // -------------------------------------------------------------------------
    await runTest('3. FTS5 search + financial synonym expansion (光模块 <-> CPO) + exponential decay', async () => {
      const freshFocus = await memory.rememberMemory({
        category: 'focus_radar',
        content: '近期重点跟踪 CPO 高速光通信与算力链龙头催化',
        source: 'explicit_user',
        tags: ['CPO', '算力'],
      });
      assert.equal(freshFocus.ok, true);

      // Search using synonym '光模块' should hit entry mentioning 'CPO'!
      const sr = await memory.searchMemories({ query: '光模块', limit: 10 });
      assert.equal(sr.ok, true);
      assert.ok(sr.results.length >= 1, `Expected synonym match for 光模块 -> CPO, got ${sr.results.length}`);
      assert.ok(sr.results.some((x) => x.id === freshFocus.entry.id), 'Fresh CPO focus entry must be recalled by 光模块');

      // Temporal decay math verification
      const nowMs = Date.now();
      const dFresh = computeDecayFactor(
        { category: 'focus_radar', pinned: false, updatedAt: new Date(nowMs).toISOString() },
        { focusHalfLifeDays: 21, nowMs }
      );
      const d60d = computeDecayFactor(
        { category: 'focus_radar', pinned: false, updatedAt: new Date(nowMs - 60 * 86400 * 1000).toISOString() },
        { focusHalfLifeDays: 21, nowMs }
      );
      const dPinnedOld = computeDecayFactor(
        { category: 'focus_radar', pinned: true, updatedAt: new Date(nowMs - 120 * 86400 * 1000).toISOString() },
        { focusHalfLifeDays: 21, nowMs }
      );
      const dRedlineOld = computeDecayFactor(
        { category: 'risk_redline', pinned: false, updatedAt: new Date(nowMs - 180 * 86400 * 1000).toISOString() },
        { focusHalfLifeDays: 21, nowMs }
      );

      assert.ok(dFresh >= 0.99, `Fresh decay should be ~1.0, got ${dFresh}`);
      assert.ok(d60d < 0.25 && d60d >= 0.15, `60d focus_radar decay should be in [0.15, 0.25), got ${d60d}`);
      assert.equal(dPinnedOld, 1.0, 'Pinned entry must never decay');
      assert.equal(dRedlineOld, 1.0, 'Evergreen risk_redline must never decay');
    });

    // -------------------------------------------------------------------------
    // Test 4: Tiered anti-pollution approval gate for implicit risk_redline
    // -------------------------------------------------------------------------
    let approvedRedlineId = '';
    await runTest('4. Tiered anti-pollution gate (implicit risk_redline -> pending_approval -> approve)', async () => {
      const distRes = await memory.consolidateConversationMemories({
        source: 'auto_distill',
        skipLlm: true,
        messages: [
          { role: 'user', content: '记住以后我单票仓位绝不超过 15%，跌破 MA20 必须无条件止损' },
          { role: 'assistant', content: '明白，已记录你的仓位与止损原则。' },
          { role: 'user', content: '以后回复我简洁一点，先说结论再列证伪点，别太啰嗦' },
          { role: 'assistant', content: '好的，后续回复保持精简并结论先行。' },
        ],
      });
      assert.equal(distRes.ok, true);
      assert.ok(distRes.pendingProposals.length >= 1, 'Implicit risk_redline MUST enter pending_approval');
      assert.ok(distRes.committed.length >= 1, 'Soft interaction_pref should auto-commit');

      const pendingRedline = distRes.pendingProposals[0];
      assert.equal(pendingRedline.category, 'risk_redline');
      assert.equal(pendingRedline.status, 'pending_approval');

      // Pending redline MUST NOT leak into AI Prompt before user approval!
      const ctxBefore = await memory.compileAgentMemoryContext({ agent: 'judgment', query: '仓位' });
      assert.ok(
        !ctxBefore.promptText.includes('单票仓位绝不超过 15%'),
        'Unapproved risk_redline must NEVER be injected into prompts'
      );

      // Approve it
      const appRes = memory.updateMemoryEntry(pendingRedline.id, { action: 'approve' });
      assert.equal(appRes.ok, true);
      assert.equal(appRes.entry.status, 'active');
      approvedRedlineId = pendingRedline.id;

      // Now it MUST appear in AI Prompt
      const ctxAfter = await memory.compileAgentMemoryContext({ agent: 'judgment', query: '仓位' });
      assert.ok(
        ctxAfter.promptText.includes('单票仓位绝不超过 15%'),
        'Approved risk_redline must immediately enter prompt context'
      );
    });

    // -------------------------------------------------------------------------
    await runTest('4b. All seven confirmed risk limits must fit or the call stops', async () => {
      const ids = [];
      for (let i = 2; i <= 7; i++) {
        const item = await memory.rememberMemory({ category:'risk_redline', source:'explicit_user',
          content:'第' + i + '条独立风控红线，执行前核查样本' + i });
        ids.push(item.entry.id);
      }
      const ctx = await memory.compileAgentMemoryContext({ agent:'judgment',query:'第7条独立风控红线' });
      assert.ok(ctx.promptText.includes('第7条独立风控红线'));
      assert.equal(ctx.references.filter(e => e.category === 'risk_redline').length,7);
      await assert.rejects(memory.compileAgentMemoryContext({ agent:'judgment',charBudget:50 }),
        { code:'MEMORY_REDLINE_BLOCKED' });
      for (const id of ids) await memory.forgetMemoryEntry({ id });
    });

    // Test 5: Zero-hallucination deterministic Behavioral Hard-Fact Profile
    // -------------------------------------------------------------------------
    await runTest('5. Deterministic zero-hallucination Behavioral Hard-Fact Profile (multi-currency safe)', async () => {
      const wlPath = workspaceStateFile('watchlist.local.json');
      const vetoPath = workspaceStateFile('veto-ledger.local.json');

      addTrades([
        {
          accountType: 'real',
          date: '2026-11-01',
          time: '10:00',
          code: '300308',
          name: '中际旭创',
          marketKind: 'CN',
          side: 'BUY',
          price: 120,
          quantity: 100,
          stopLossPrice: 112,
          cardIds: ['015'],
          emotionTag: '按计划执行',
        },
        {
          accountType: 'real',
          date: '2026-11-10',
          time: '14:30',
          code: '300308',
          name: '中际旭创',
          marketKind: 'CN',
          side: 'SELL',
          price: 144,
          quantity: 100,
          cardIds: ['015'],
          emotionTag: '按计划执行',
        },
        {
          accountType: 'real',
          date: '2026-11-05',
          time: '10:00',
          code: 'NVDA',
          name: '英伟达',
          marketKind: 'US',
          side: 'BUY',
          price: 140,
          quantity: 10,
          stopLossPrice: 132,
          cardIds: ['015'],
          emotionTag: 'FOMO追高',
        },
        {
          accountType: 'real',
          date: '2026-11-12',
          time: '14:30',
          code: 'NVDA',
          name: '英伟达',
          marketKind: 'US',
          side: 'SELL',
          price: 130,
          quantity: 10,
          cardIds: ['015'],
          emotionTag: 'FOMO追高',
        },
        {
          accountType: 'real',
          date: '2026-11-20',
          time: '10:15',
          code: '600519',
          name: '贵州茅台',
          marketKind: 'CN',
          side: 'BUY',
          price: 1500,
          quantity: 100,
          stopLossPrice: 1420,
          cardIds: ['015'],
          emotionTag: '按计划执行',
        },
      ]);

      fs.writeFileSync(
        wlPath,
        JSON.stringify(
          {
            items: [
              { secid: '0.300308', code: '300308', name: '中际旭创', group: 'AI算力' },
              { secid: '105.NVDA', code: 'NVDA', name: '英伟达', group: 'AI算力' },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      fs.writeFileSync(
        vetoPath,
        JSON.stringify(
          {
            items: [{ code: '000001', name: '样本否决股', reason: '毛利率拐点向下且大股东减持' }],
          },
          null,
          2
        ),
        'utf8'
      );

      const profile = await memory.computeBehavioralHardProfile({ forceRefresh: true });
      assert.equal(profile.hasHardStats, true);
      assert.equal(profile.tradeSummary.available, true);
      assert.equal(profile.tradeSummary.totalTrades, 5);
      assert.equal(profile.tradeSummary.closedCount, 2);
      assert.equal(profile.tradeSummary.openHoldingsCount, 1);
      assert.equal(profile.tradeSummary.stopCoveragePct, 100);
      assert.equal(profile.tradeSummary.hasMixedCurrencies, true);
      assert.ok(profile.tradeSummary.topCards.some((c) => c.cardId === '015'));
      assert.ok(profile.tradeSummary.topMistakes.some((m) => m.tag === 'FOMO追高'));
      assert.equal(profile.watchlistFocus.totalCount, 2);
      assert.equal(profile.watchlistFocus.topGroups[0].name, 'AI算力');
      assert.equal(profile.reviewTrend.vetoCount, 1);
      assert.ok(profile.promptSummary.includes('卡015'));
      assert.ok(profile.promptSummary.includes('FOMO追高'));
    });

    // -------------------------------------------------------------------------
    // Test 6: Multi-workspace physical isolation
    // -------------------------------------------------------------------------
    await runTest('6. Multi-workspace physical isolation (workspace A vs workspace B)', async () => {
      switchActiveWorkspace({ targetDir: wsBDir, label: 'WS-B', initIfMissing: true, template: 'blank' });

      const ovB0 = await memory.getMemoryOverview({ forceRefreshProfile: true });
      assert.equal(ovB0.stats.activeCount, 0, 'Workspace B must start clean with 0 memories from Workspace A');
      assert.equal(ovB0.behavioralProfile.hasHardStats, false, 'Workspace B behavioral profile must not leak Workspace A trades');

      await memory.rememberMemory({
        category: 'focus_radar',
        content: '空间B专属关注：美股半导体设备周期',
        source: 'explicit_user',
      });
      const ovB1 = await memory.getMemoryOverview();
      assert.equal(ovB1.stats.activeCount, 1);

      // Switch back to Workspace A
      switchActiveWorkspace({ targetDir: wsADir, label: 'WS-A', initIfMissing: false });
      const ovA = await memory.getMemoryOverview();
      assert.ok(ovA.activeEntries.some((e) => e.id === approvedRedlineId));
      assert.ok(!ovA.activeEntries.some((e) => e.content.includes('空间B专属关注')), 'Workspace B memory must never leak into Workspace A');
    });

    // -------------------------------------------------------------------------
    // Test 7: Multi-agent read-only prompt injection & fact isolation boundary
    // -------------------------------------------------------------------------
    await runTest('7. Multi-agent prompt injection isolation (Daily Review & Stock Judgment)', async () => {
      const mockWs = {
        highFreqCards: [],
        methodology: { cards: [], conflicts: [], stats: { activeCount: 0 } },
        cognition: { cards: [], stats: { totalCount: 0 } },
        ledger: { dailyReviews: [], judgments: [], stats: { nextJudgmentKey: 'J-001' } },
      };
      const mockPacket = {
        actualTradeDate: '2026-11-27',
        fetchedAt: '2026-11-27T15:10:00+08:00',
        totalIntradayBars: 240,
        dateMismatchWarning: null,
        marketSummary: {
          twoMarketAmtYi: 15800,
          prevTwoMarketAmtYi: 14200,
          volDeltaYi: 1600,
          volDeltaPct: 11.3,
          breadth: { ok: true, up: 3600, down: 1400, flat: 100, total: 5100, redRatePct: 70.6, shAmtYi: 6500, szAmtYi: 9300, bjAmtYi: 200 },
        },
        indices: [{ name: '上证指数', code: '000001', dailyAuth: { close: 3350, pct: 0.85 }, intraday: { available: false } }],
        limitPools: { ok: false, error: 'mock' },
        watchStocks: [],
      };

      const drMem = await memory.compileAgentMemoryContext({ agent: 'daily_review', query: '光模块', workspace: mockWs });
      assert.equal(drMem.enabled, true);
      // Current memory is only visible on a historical packet in explicit post-hoc mode.
      const drPrompts = buildDailyReviewPrompt(mockWs, mockPacket, '关注光模块主线', drMem, { reviewMode: 'retrospective' });
      if (drPrompts?.commercialOnly) {
        assert.equal(drPrompts.code, 'UPGRADE_REQUIRED');
        assert.ok(JSON.stringify(drMem).includes('单票仓位绝不超过 15%'));
      } else {
        assert.ok(drPrompts.systemPrompt.includes('USER_TRADER_PROFILE_AND_HABITS'), 'Daily review systemPrompt must include isolation rule');
        assert.ok(drPrompts.userPrompt.includes('USER_TRADER_PROFILE_AND_HABITS'), 'Daily review userPrompt must include memory block');
        assert.ok(drPrompts.userPrompt.includes('单票仓位绝不超过 15%'));
      }

      const jgMem = await memory.compileAgentMemoryContext({ agent: 'judgment', query: '中际旭创 光模块', workspace: mockWs });
      assert.equal(jgMem.enabled, true);
      const jgPrompts = buildJudgmentPrompt(mockWs, '测试公司公告摘要', { name: '中际旭创', code: '300308' }, null, null, jgMem);
      if (jgPrompts?.commercialOnly) {
        assert.equal(jgPrompts.code, 'UPGRADE_REQUIRED');
        assert.ok(JSON.stringify(jgMem).includes('单票仓位绝不超过 15%'));
      } else {
        assert.ok(jgPrompts.systemPrompt.includes('USER_TRADER_PROFILE_AND_HABITS'), 'Judgment systemPrompt must include isolation rule');
        assert.ok(jgPrompts.userPrompt.includes('USER_TRADER_PROFILE_AND_HABITS'), 'Judgment userPrompt must include memory block');
        assert.ok(jgPrompts.userPrompt.includes('单票仓位绝不超过 15%'));
      }

      // Toggle injectIntoDailyReview off -> prompt must not inject
      memory.saveMemoryConfig({ injectIntoDailyReview: false });
      const drDisabled = await memory.compileAgentMemoryContext({ agent: 'daily_review', query: '光模块', workspace: mockWs });
      assert.equal(drDisabled.enabled, false);
      memory.saveMemoryConfig({ injectIntoDailyReview: true });
    });

    // -------------------------------------------------------------------------
    // Test 8: Backup ZIP fail-closed API key redaction & restore path isolation
    // -------------------------------------------------------------------------
    await runTest('8. Backup ZIP export/restore fail-closed redaction & path safety', async () => {
      const secretToken = 'mem0-super-secret-token-9999';
      memory.saveMemoryConfig({
        providerId: 'external_http_mem0',
        externalHttp: {
          enabled: false,
          baseUrl: 'http://127.0.0.1:18765',
          apiKey: secretToken,
          userId: 'trader-alpha',
        },
      });
      assert.equal(loadMemoryConfigRaw().externalHttp.apiKey, secretToken, 'Local encrypted apiKey should round-trip');

      const exported = exportFullBackupZip();
      const entries = parseZipBuffer(exported.buffer);
      const names = entries.map((e) => e.name);

      assert.ok(names.includes('state/agent-memory-core.md'), 'ZIP must include state/agent-memory-core.md');
      assert.ok(names.includes('state/agent-memory-episodes.jsonl'), 'ZIP must include state/agent-memory-episodes.jsonl');
      assert.ok(names.includes('state/agent-memory-config.local.json'), 'ZIP must include portable memory config');
      assert.ok(!names.some((n) => n.endsWith('.sqlite')), 'ZIP must exclude disposable sqlite index');

      const cfgEntry = entries.find((e) => e.name === 'state/agent-memory-config.local.json');
      const cfgText = cfgEntry.content.toString('utf8');
      assert.ok(!cfgText.includes(secretToken), 'Exported ZIP MUST NEVER contain external memory apiKey!');
      const cfgParsed = JSON.parse(cfgText);
      assert.equal(cfgParsed.externalHttp.apiKey, '');

      // Delete memory files (keep config so local secret preservation is also verified)
      const paths = memory.getMemoryPaths('read');
      if (fs.existsSync(paths.coreMdPath)) fs.unlinkSync(paths.coreMdPath);
      if (fs.existsSync(paths.episodesPath)) fs.unlinkSync(paths.episodesPath);
      if (fs.existsSync(paths.sqlitePath)) fs.unlinkSync(paths.sqlitePath);

      const restored = importFullBackupZip(exported.buffer);
      assert.equal(restored.ok, true);
      assert.ok(restored.restoredState.includes('agent-memory-core.md'));
      assert.ok(restored.restoredState.includes('agent-memory-episodes.jsonl'));
      assert.equal(
        fs.existsSync(path.join(PATHS.currentDir, 'agent-memory-core.md')),
        false,
        'agent-memory-core.md MUST NEVER be restored into 现行三库/'
      );

      // Restored entries + FTS5 index + preserved local API key all intact
      const ovAfter = await memory.getMemoryOverview();
      assert.ok(ovAfter.activeEntries.some((e) => e.id === approvedRedlineId));
      const searchAfter = await memory.searchMemories({ query: '光模块' });
      assert.ok(searchAfter.results.length >= 1, 'FTS5 index must work immediately after ZIP restore');
      assert.equal(
        loadMemoryConfigRaw().externalHttp.apiKey,
        secretToken,
        'Local encrypted external apiKey must be preserved across portable ZIP restore'
      );

      // Reset back to default local provider
      memory.saveMemoryConfig({ providerId: 'local_markdown_sqlite' });
    });

    // -------------------------------------------------------------------------
    // Test 9: SlimeBot getBotState() integration & memoryBadge accuracy
    // -------------------------------------------------------------------------
    await runTest('9. SlimeBot getBotState() exposes accurate memoryBadge & local rebuild', async () => {
      const rebuild = localProvider.rebuildIndex();
      assert.equal(rebuild.ok, true);

      const state = getBotState();
      assert.equal(state.ok, true);
      assert.ok(state.memoryBadge && typeof state.memoryBadge.activeCount === 'number');
      assert.ok(state.memoryBadge.activeCount >= 3, `Expected >=3 active memories, got ${state.memoryBadge.activeCount}`);
      assert.equal(state.memoryBadge.pendingCount, 0);
    });

    await runTest('10. Rebuilding the index preserves original memory files and reads legacy entries', async () => {
      const targetDir = path.join(sandboxRoot, 'workspace-rebuild');
      switchActiveWorkspace({ targetDir, label: 'Index QA', initIfMissing: true, template: 'blank' });
      const { episodesPath, coreMdPath, sqlitePath } = memory.getMemoryPaths('read');
      assert.equal(localProvider.rebuildIndex().entryCount, 0);
      assert.equal(fs.existsSync(episodesPath), false);
      assert.equal(fs.existsSync(coreMdPath), false);

      const legacy = { id: 'legacy-17', content: '核对在建产能', category: 'focus_radar' };
      const retired = { id: 'legacy-18', content: '旧备注', status: 'deleted' };
      const original = '\uFEFF ' + JSON.stringify(legacy) + '\r\n\r\n' + JSON.stringify(retired) + '\r\n';
      fs.writeFileSync(episodesPath, original);
      fs.writeFileSync(coreMdPath, '# 人工保留的原文\r\n');
      const result = localProvider.rebuildIndex();
      assert.equal(result.entryCount, 2);
      assert.equal(fs.readFileSync(episodesPath, 'utf8'), original);
      assert.equal(fs.readFileSync(coreMdPath, 'utf8'), '# 人工保留的原文\r\n');
      if (result.sqliteUsed) {
        assert.equal(result.indexedCount, 1);
        const db = new (require('node:sqlite').DatabaseSync)(sqlitePath, { readOnly: true });
        try {
          const sourceSha = require('node:crypto').createHash('sha256').update(original).digest('hex').slice(0, 16);
          assert.equal(db.prepare("SELECT value FROM memory_meta WHERE key = 'source_sha'").get().value, sourceSha);
        } finally {
          db.close();
        }
      }
      const found = localProvider.search({ query: '在建产能' });
      assert.equal(found.results[0]?.id, legacy.id);
      if (result.sqliteUsed) assert.equal(found.results[0]?.matchSource, 'sqlite_fts5');
      localProvider.updateEntry(legacy.id, { content: '核对动力电池价格' });
      assert.equal(localProvider.search({ query: '动力电池' }).results[0]?.id, legacy.id);
      localProvider.forgetEntry({ id: legacy.id });
      assert.equal(localProvider.search({ query: '动力电池' }).results.length, 0);
    });

    await runTest('11. Incomplete or unreadable source prevents full rewrites and index rebuilds', async () => {
      const { episodesPath, coreMdPath } = memory.getMemoryPaths('read');
      const entry = { id: 'intact', content: '完整偏好' };
      const goodLine = JSON.stringify(entry);
      const originalCore = fs.readFileSync(coreMdPath);
      const operations = [
        () => localProvider.upsertEntry({ content: '新偏好' }),
        () => localProvider.updateEntry(entry.id, { content: '修改偏好' }),
        () => localProvider.forgetEntry({ id: entry.id }),
        () => localProvider.applyDistilledOperations([{ op: 'ADD', content: '候选偏好' }]),
        () => localProvider.rebuildIndex(),
      ];
      for (const invalid of ['{"id":', '{}', 'null', '{"id":"bad","content":{}}', '{"id":"bad","content":"记录","status":"unknown"}']) {
        const raw = goodLine + '\n\n' + invalid + '\n';
        fs.writeFileSync(episodesPath, raw);
        assert.ok(localProvider.listEntries().some((e) => e.id === entry.id));
        for (const operate of operations) assert.throws(operate, /第 3 行无效/);
        assert.equal(fs.readFileSync(episodesPath, 'utf8'), raw);
        assert.deepEqual(fs.readFileSync(coreMdPath), originalCore);
      }
      const malformedBytes = Buffer.concat([Buffer.from(goodLine + '\n'), Buffer.from([0xc3, 0x28])]);
      fs.writeFileSync(episodesPath, malformedBytes);
      assert.throws(() => localProvider.rebuildIndex(), /UTF-8/);
      assert.deepEqual(fs.readFileSync(episodesPath), malformedBytes);
      const originalRead = fs.readFileSync;
      try {
        fs.readFileSync = function (file, ...args) {
          if (file === episodesPath) throw Object.assign(new Error('synthetic read failure'), { code: 'EACCES' });
          return originalRead.call(this, file, ...args);
        };
        for (const operate of operations) assert.throws(operate, /EACCES/);
      } finally {
        fs.readFileSync = originalRead;
      }
      assert.deepEqual(fs.readFileSync(episodesPath), malformedBytes);
      assert.deepEqual(fs.readFileSync(coreMdPath), originalCore);
    });

    console.log(`\nALL ${passed}/${total} SRW AGENT MEMORY TESTS PASSED!`);
  } finally {
    try {
      fs.rmSync(sandboxRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors on Windows
    }
  }
}

main().catch((err) => {
  console.error('\nSRW Agent Memory Test Suite FAILED:', err?.message || err);
  process.exit(1);
});
