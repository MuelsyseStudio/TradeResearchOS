'use strict';

// Only rank already admitted spans. Normalization is for matching, never for citation offsets.
const norm = s => s.normalize('NFKC').replace(/[*_]/g, '').replace(/(?<=\d),(?=\d{3}\b)/g, '').toLowerCase();
const distinct = xs => [...new Set(xs)];
const units = /(?<![a-z\d.])(?:\d+(?:\.\d+)?)\s*(?:%|个百分点|倍|[万亿千]?(?:美元|人民币|欧元|元|股|户|台|张|片|件|颗|套|只|个|部|家|吨|人|组|卡)|万亿|[万亿]|(?:[kmgpt]?(?:b\/s|bps|w|b)|bp|khz|mhz|hz)(?![a-z]))/g;
const amounts = text => distinct(norm(text).match(units) || []).map(s => s.replace(/\s/g,''));
const tokens = text => distinct(norm(text).match(/[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*/g) || []);
const years = text => distinct([...norm(text).matchAll(/(?<![\da-z.])(?:20(\d\d)(?:年|q[1-4]|(?![\d万亿%]))|(?:fy|cy)\s*(\d\d)\b)/g)].map(m => m[1] || m[2]));
const disputed = /作废|更正前|误引|原误|错写|已撤回|撤回原|不再适用|替换前|修正前|勘误/;

function focus(q,terms) {
  const numbers = amounts(q);
  const names = tokens(q).filter(t => t.length > 1);
  const period = years(q);
  const memo = new Map();
  return s => {
    if (memo.has(s)) return memo.get(s);
    const normalized = norm(s.text);
    const tags = tokens(normalized);
    const figures = amounts(normalized);
    const date = years(normalized);
    // Distinguish an exact percent/physical unit from the same characters in a
    // price, a model identifier, a longer number or a reporting date.
    const exact = numbers.filter(n => figures.includes(n));
    const labels = names.filter(t => tags.some(k=>k===t || k.startsWith(t+'-')));
    const dated = period.filter(y => date.includes(y));
    const words = terms.filter(t => /[\u4e00-\u9fff]/.test(t) && normalized.includes(t));
    const datedForecast = dated.length && /预测|预期|展望|指引/.test(q) &&
      /预计|预测|展望|预期|指引|定价|目标/.test(s.text);
    const boost = Math.min(48, exact.length*26) + Math.min(24, labels.length*12) +
      Math.min(18, dated.length*13) + (datedForecast?9:0);
    const result = {boost, exact, labels, dated, words};
    memo.set(s,result);
    return result;
  };
}

// Greedily cover missing terms on this *same* admitted card line. A semicolon
// can separate the antecedent, the comparable measure or an explicit caveat.
// Do not join disjoint text, carry a number to its neighbour, or consult the file.
function context(primary, pool, score, q) {
  const rows = pool.filter(s => s.id !== primary.id && s.card === primary.card &&
    s.revision === primary.revision && s.section === primary.section && s.line === primary.line &&
    !s.amendment && s.text.length <= 600 && !/^(?:来源|参考资料|附注|关联卡)/.test(s.text));
  const selected = [];
  const termsOf = s => {
    const {exact,labels,dated,words}=score(s);
    return [...exact,...labels,...dated,...words];
  };
  const covered = new Set(termsOf(primary));
  const prev = rows.filter(s => s.start < primary.start).sort((a,b) => b.start-a.start)[0];
  const brokenParenthesis = prev && /[（(][^（）()]{0,45}[？！]$/.test(prev.text) &&
    /^[^（）()]{0,45}[）)]/.test(primary.text) && primary.start-prev.end<4;
  const needsSubject = /(?:^.{0,12}(?:其|该|其中|上述|单[台件套柜]|供应商|份额|订单|目标|产量|合计|单价)|显示其|预计其)/.test(primary.text);
  const comparable = /金额|数量|用量|单价|增长|增幅|百分点|相差|倍数|相减|份额/.test(q);
  const stage = /交付|量产|投产|国产|批准|获批|落地|评级|上市|验证|投运|实施|替代|短缺|价格|收入|订单|供给|紧缺|预测|构成|见顶/.test(q);
  let remaining = 1050;
  for (let i=0;i<3;i++) {
    let best, high=0;
    for (const s of rows) {
      if (selected.includes(s) || s.text.length>remaining) continue;
      const {exact,labels,dated,words}=score(s);
      const added = list => list.filter(x=>!covered.has(x)).length;
      const near = Math.max(s.start-primary.end,primary.start-s.end)<5;
      const complement = comparable && near && /[$¥￥%]|美元|亿元|金额|单价|销量|颗数|数量/.test(s.text);
      const hasQualifier = stage && /仍需|仍依赖|尚未|尚无|不代表|未能|未获|验证|预计|假设|预期|推迟|规划|送样|测算|不含|预测|取决于|目标|路径为|组成|包括|限制|待定|不保证/.test(s.text);
      const qualifier = hasQualifier && (near || words.length || labels.length || dated.length ||
        /依赖|尚未|尚无|未获|不代表/.test(s.text));
      const mechanism = /利率|敏感|相对|基准|对比/.test(q) && /利率|bp\b|回报率|杠杆率|敏感度/i.test(s.text);
      const rank = added(exact)*15 + added(labels)*7 + added(dated)*4 + added(words)*2 +
        (brokenParenthesis && s===prev?30:0) + (needsSubject && s===prev?8:0) +
        (complement?4:0) + (qualifier?4:0) + (mechanism?4:0) +
        (near && (labels.length || words.length || disputed.test(s.text))?2:0) +
        (near && /^\s*[①-⑳]?[^；]{0,35}(?:年|月|季)/.test(s.text) && /现货|定价|涨价|提价|基期/.test(q)?3:0);
      if (rank>high) { high=rank; best=s; }
    }
    if (!best || high<3) break;
    selected.push(best);
    remaining -= best.text.length;
    termsOf(best).forEach(t=>covered.add(t));
  }
  return selected.sort((a,b)=>a.start-b.start);
}

module.exports={focus,context,amounts,disputed};
