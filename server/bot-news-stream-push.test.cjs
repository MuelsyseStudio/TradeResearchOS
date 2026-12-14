'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function setupTempWorkspace(t) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-news-push-'));
  const dataDir = path.join(tmpRoot, 'data');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const prevData = process.env.SRW_DATA_DIR;
  const prevState = process.env.SRW_STATE_DIR;
  process.env.SRW_DATA_DIR = dataDir;
  process.env.SRW_STATE_DIR = stateDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.SRW_DATA_DIR;
    else process.env.SRW_DATA_DIR = prevData;
    if (prevState === undefined) delete process.env.SRW_STATE_DIR;
    else process.env.SRW_STATE_DIR = prevState;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  return { tmpRoot, dataDir, stateDir };
}

test('news stream push: importantOnly filter, maxPushPerCycle cap, dedup, and SlimeBot alertFeed metadata', async (t) => {
  const { dataDir } = setupTempWorkspace(t);
  const botWatch = require('./bot-watch-service.cjs');
  const slimeBot = require('./slime-bot.cjs');

  botWatch.updateWatchSettings({
    enabled: true,
    newsStream: {
      enabled: true,
      sources: ['wscn_astock', 'em_important'],
      keywords: [],
      matchWatchlist: false,
      importantOnly: true,
      maxPushPerCycle: 2,
      channels: ['signal_stream'],
      resetSeen: true,
    },
  });

  const sampleCandidates = [
    {
      id: 'wscn:1',
      sourceId: 'wscn_astock',
      sourceName: '华尔街见闻·A股',
      title: '央行宣布加大科技再贷款支持力度',
      summary: '央行宣布新增科技创新和技术改造再贷款额度，支持算力与高端制造。',
      url: 'https://wallstreetcn.com/live/1',
      publishedAt: '2026-12-14 10:15',
      timestamp: Date.parse('2026-12-14T10:15:00+08:00'),
      important: true,
    },
    {
      id: 'wscn:2',
      sourceId: 'wscn_astock',
      sourceName: '华尔街见闻·A股',
      title: '普通午间市场点评',
      summary: '两市个股涨跌互现，情绪平稳。',
      url: 'javascript:alert(1)',
      publishedAt: '2026-12-14 10:14',
      timestamp: Date.parse('2026-12-14T10:14:00+08:00'),
      important: false,
    },
    {
      id: 'em:1',
      sourceId: 'em_important',
      sourceName: '东财7×24要闻',
      title: '光模块龙头披露海外大额订单进展',
      summary: '800G/1.6T 硅光模块出货加速，全年业绩预期上修。',
      url: 'https://finance.eastmoney.com/a/20261214001.html',
      publishedAt: '2026-12-14 10:12',
      timestamp: Date.parse('2026-12-14T10:12:00+08:00'),
      important: true,
    },
    {
      id: 'em:2',
      sourceId: 'em_important',
      sourceName: '东财7×24要闻',
      title: '第三条重要宏观快讯（应被单轮上限 2 条截断且标记已见）',
      summary: '工信部发布制造业数字化转型行动方案。',
      url: 'https://finance.eastmoney.com/a/20261214002.html',
      publishedAt: '2026-12-14 10:10',
      timestamp: Date.parse('2026-12-14T10:10:00+08:00'),
      important: true,
    },
  ];

  const first = await botWatch.evaluateNewsStreamPushNow({
    workspaceId: dataDir,
    force: true,
    now: '2026-12-14T10:16:00+08:00',
    fetchCandidates: async () => ({ items: sampleCandidates, errors: [] }),
    appendBotMessage: slimeBot.appendProactiveBotMessage,
  });

  assert.equal(first.ok, true);
  assert.equal(first.fetchedCount, 4);
  assert.equal(first.matchedCount, 3);
  assert.equal(first.pushed.length, 2, '单轮推送应遵守 maxPushPerCycle=2 上限');
  assert.equal(first.pushed[0].kind, 'news_stream');
  assert.equal(first.pushed[0].url, 'https://wallstreetcn.com/live/1');

  // Verify SlimeBot alertFeed received both news items with structured metadata
  const botState = slimeBot.getBotState();
  const newsAlerts = botState.alertFeed.filter((a) => a.source === 'news_stream');
  assert.equal(newsAlerts.length, 2);
  assert.equal(newsAlerts[0].sourceName, '华尔街见闻·A股');
  assert.equal(newsAlerts[0].url, 'https://wallstreetcn.com/live/1');
  assert.equal(newsAlerts[1].sourceName, '东财7×24要闻');

  // Second poll with same items must push 0 (no backlog trickle!)
  const second = await botWatch.evaluateNewsStreamPushNow({
    workspaceId: dataDir,
    force: true,
    now: '2026-12-14T10:19:00+08:00',
    fetchCandidates: async () => ({ items: sampleCandidates, errors: [] }),
    appendBotMessage: slimeBot.appendProactiveBotMessage,
  });
  assert.equal(second.pushed.length, 0, '同一批次已见条目不应重复或延迟补推');

  // Verify javascript: URL was stripped in cached recentItems
  const fullState = botWatch.getBotWatchFullState(dataDir);
  const unsafeCached = fullState.alertsStore.newsStream.recentItems.find((x) => x.id === 'wscn:2');
  assert.ok(unsafeCached);
  assert.equal(unsafeCached.url, '');
});

test('news stream push: keyword + watchlist matching, quietHours suppression, and compliance scraper guard', async (t) => {
  const { dataDir } = setupTempWorkspace(t);
  const botWatch = require('./bot-watch-service.cjs');
  const slimeBot = require('./slime-bot.cjs');

  botWatch.updateWatchSettings({
    enabled: true,
    newsStream: {
      enabled: true,
      sources: ['wscn_astock', 'em_company', 'rss'],
      keywords: '美联储, 算力',
      matchWatchlist: true,
      importantOnly: true,
      maxPushPerCycle: 5,
      channels: ['signal_stream', 'feishu'],
      quietHours: { start: '23:00', end: '07:30' },
      resetSeen: true,
    },
  });

  const externalDispatches = [];
  const res = await botWatch.evaluateNewsStreamPushNow({
    workspaceId: dataDir,
    force: true,
    now: '2026-12-14T23:45:00+08:00', // inside quiet hours 23:00-07:30
    loadWatchlistConfig: () => ({
      items: [{ name: '中际旭创', code: '300308', secid: '0.300308' }],
    }),
    fetchCandidates: async () => ({
      items: [
        {
          id: 'em:c1',
          sourceId: 'em_company',
          sourceName: '东财公司公告',
          title: '中际旭创发布年度业绩预告',
          summary: '受益于北美数据中心需求增长，净利润同比大增。',
          url: 'https://finance.eastmoney.com/a/300308.html',
          publishedAt: '2026-12-14 23:30',
          timestamp: Date.parse('2026-12-14T23:30:00+08:00'),
          important: false, // watchlist match must still pass even if important=false
        },
        {
          id: 'rss:1',
          sourceId: 'rss',
          sourceName: 'Federal Reserve',
          title: '美联储公布 FOMC 利率决议',
          summary: '联邦公开市场委员会维持利率区间不变。',
          url: 'https://www.federalreserve.gov/newsevents/pressreleases.htm',
          publishedAt: '2026-12-14 23:40',
          timestamp: Date.parse('2026-12-14T23:40:00+08:00'),
          important: true,
        },
        {
          id: 'wscn:miss',
          sourceId: 'wscn_astock',
          sourceName: '华尔街见闻·A股',
          title: '某无关消费品牌新品发布',
          summary: '推出夏季限定包装。',
          url: 'https://wallstreetcn.com/live/99',
          publishedAt: '2026-12-14 23:20',
          timestamp: Date.parse('2026-12-14T23:20:00+08:00'),
          important: true,
        },
      ],
      errors: [],
    }),
    dispatchChannel: async (ch, title) => {
      externalDispatches.push({ ch, title });
      return true;
    },
    appendBotMessage: slimeBot.appendProactiveBotMessage,
  });

  assert.equal(res.pushed.length, 2, '应仅命中自选股「中际旭创」与关键词「美联储」两条');
  assert.deepEqual(res.pushed[0].matchedKeywords, ['中际旭创']);
  assert.deepEqual(res.pushed[1].matchedKeywords, ['美联储']);
  assert.equal(externalDispatches.length, 0, '夜间静默时段应抑制飞书等外部渠道外发');
  assert.equal(res.pushed[0].quietHoursSuppressed, true);
  assert.deepEqual(res.pushed[0].suppressedChannels, ['feishu']);
  assert.deepEqual(res.pushed[0].sentChannels, ['signal_stream']);

  // Compliance check: allowCommunityScrapers=false must never call public WSCN/EM endpoints, only RSS
  let fetchCalled = false;
  let emCalled = false;
  let rssCalled = false;
  const compliant = await botWatch.fetchNewsStreamCandidates(
    { sources: ['wscn_astock', 'wscn_global', 'em_important', 'em_company', 'rss'] },
    {
      getEditionInfo: () => ({ features: { allowCommunityScrapers: false } }),
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('should not call public fetch when allowCommunityScrapers=false');
      },
      fetchEastmoneyJson: async () => {
        emCalled = true;
        throw new Error('should not call Eastmoney when allowCommunityScrapers=false');
      },
      fetchRssFeeds: async () => {
        rssCalled = true;
        return {
          items: [
            {
              itemKey: 'fed-1',
              sourceName: 'Federal Reserve',
              title: 'FOMC Statement',
              content: 'Policy update',
              url: 'https://www.federalreserve.gov/feed/1',
              publishedAt: '2026-12-14 22:00',
            },
          ],
        };
      },
    }
  );
  assert.equal(fetchCalled, false);
  assert.equal(emCalled, false);
  assert.equal(rssCalled, true);
  assert.equal(compliant.items.length, 1);
  assert.equal(compliant.items[0].sourceId, 'rss');
});
