'use strict';
const { createHash } = require('node:crypto');
const { parseFrontmatter } = require('./kb-yaml.cjs');
const hash = s => createHash('sha256').update(String(s)).digest('hex');

function classify(text, section = '') {
  if (/证伪|反证|推翻|不成立|失效|反例|驳斥/.test(text + section)) return 'counterevidence';
  if (/预计|预估|有望|预测|预期|将于|目标价|\d{4}E|展望|或将|指引|(?:下(?:一)?次|后续)催化(?:锚|剂)|(?:未来|后续|待披露|待发布|待公布|尚未披露|尚未发布).{0,40}(?:公告|财报|披露|窗口)|(?:公告|财报)(?:发布|披露)?窗口/.test(text)) return 'forecast';
  if (/假设|如果|若|前提|假说/.test(text)) return 'hypothesis';
  if (/禁止|必须|不得|止损|买入|卖出|仓位|执行条件|触发|适用条件|操作规则/.test(text + section)) return 'rule';
  if (/认为|判断|含义|推断|映射|分析|可能|逻辑|观点|启示|核心论断/.test(text + section)) return 'opinion';
  return /事实|披露|发布|报告期|宣布|截至|同比|环比|公告/.test(text + section) ? 'fact' : 'opinion';
}

// A delivered bibliography, ticker mapping or counterexample is not supporting evidence.
function positiveEvidenceSpan(span) {
  if (!['fact', 'forecast', 'hypothesis', 'opinion', 'rule'].includes(span.claimType)) return false;
  const section = String(span.section || '').replace(/[*_]/g, '').trim();
  if (/^(?:卡片字段|来源|资料来源|出处|引用来源|参考文献|附注与补充字段|原文关联|历史版本|原卡更新日志|适用条件|失效|反证|反例|证伪|不适用|A\s*股映射|产业含义|行业影响|产业影响|行业含义)/i.test(section)) return false;
  const text = String(span.text || '').replace(/^[\s\-*#>_]+/, '').replace(/[*_]/g, '');
  return !!text && !/^(?:来源|资料来源|出处|引用来源|参考文献|关联方法论|关联认知卡|失效条件|反证|证伪条件|适用条件|A\s*股映射|产业含义|行业影响|产业影响|行业含义)(?:[（(]分析[）)])?\s*[：:]/i.test(text);
}

function evidenceForText(content, query = '') {
  const revision = hash(content);
  const { frontmatter: fm, body } = parseFrontmatter(content);
  const id = fm.id || 'unassigned';
  const source = fm.sources_raw || fm.source_name || '';
  const sourceVersion = { id: 'src:' + (fm.source_sha256 || hash(source || id)), family: fm.source_family || null,
    name: source, sha256: fm.source_sha256 || null, publishedAt: fm.published_at || fm.publish_date || null,
    acquiredAt: fm.acquired_at || fm.ingested_at || null, version: fm.source_version || null };
  const start = content.length - body.length;
  let line = content.slice(0, start).split('\n').length - 1;
  const claims = [], spans = [], links = [];
  const seen = new Map();
  let section = '', amendment = null;
  for (const match of body.matchAll(/[^\n]*(?:\n|$)/g)) {
    line++;
    const raw = match[0].trimEnd();
    const heading = raw.match(/^#{1,6}\s+(.+)/);
    if (heading) { section = heading[1]; amendment = null; continue; }
    if (!raw.trim() || /^[-|:\s]+$/.test(raw)) continue;
    if (/增订|校准记录|修订/.test(section) && /^\s*[-*]/.test(raw)) {
      amendment = { id: id + ':add:' + hash(raw).slice(0, 24), date: raw.match(/\d{4}-\d\d-\d\d/)?.[0] || null };
    }
    for (const part of raw.matchAll(/[^。！？；]+[。！？；]?/gu)) {
      const text = part[0].trim();
      if (!text) continue;
      const offset = start + match.index + part.index + part[0].indexOf(text);
      const claimType = classify(text, section);
      const key = hash(id + '\n' + section + '\n' + text);
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      const claimId = 'cl:' + key.slice(0, 24) + ':' + n;
      const span = { id: 'sp:' + revision.slice(0, 24) + ':' + offset, text, section, line, source,
        claimType, start: offset, end: offset + text.length, revision, card: id, amendment };
      const metric = text.match(/(?:收入|营收|净利[润]?|毛利率|增速|销量|产能|市占率|渗透率|出货量|PE|ROE|CAGR|EPS|GDP|ARR|CapEx)/i)?.[0];
      claims.push({ id: claimId, revision, type: claimType, statement: text, spanId: span.id, amendment,
        subject: fm.subject || null, metric: metric || null, basis: null,
        period: text.match(/(?:19|20)\d\d(?:[-年]\d{1,2}(?:[-月]\d{1,2})?|Q[1-4]|年|E)?/i)?.[0] || null,
        reportedGrade: text.match(/(?:证据|评级|[（(])\s*([ABCD])级/)?.[1] || null,
        grade: null, classification: 'candidate', verification: 'unverified' });
      spans.push(span);
      links.push({ claimId, spanId: span.id, kind: 'quotes_card', status: 'located',
        primary: 'missing_anchor', sourceVersionId: sourceVersion.id });
    }
  }
  const q = String(query ?? '').trim().toLowerCase();
  const terms = q.split(/[\s,，、？?]+/).filter(Boolean);
  const weight = s => (s.text.toLowerCase().includes(q) ? 1000 : 0) +
    terms.reduce((n,t) => n + Number(s.text.toLowerCase().includes(t)), 0);
  const hits = q ? spans.map(s => [s, weight(s)]).filter(([,w]) => w)
    .sort(([a,x],[b,y]) => y-x || (b.amendment?.date || '').localeCompare(a.amendment?.date || '') || a.start-b.start)
    .map(([s]) => s) : spans;
  return { id, revision, source, sourceVersion, spans: hits, claims, links,
    card: { id, title: fm.title, status: fm.status, updatedAt: fm.updated_at, validUntil: fm.valid_until,
      relations: fm.relations || [], topics: fm.topics || [], tickers: fm.tickers || [], chainNodes: fm.chain_nodes || [] } };
}

module.exports = { evidenceForText, classify, positiveEvidenceSpan, hash };
