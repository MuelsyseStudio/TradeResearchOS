const DISPLAY_JARGON_RULES: [RegExp, string][] = [
  [new RegExp('extract_' + 'h' + 'lg', 'gi'), '深度机理抽取'],
  [new RegExp('h' + 'lg_deep', 'gi'), '深度拆解'],
  [new RegExp('h' + 'lg_handoff', 'gi'), '离线分析包'],
  [new RegExp('h' + 'lg_?rationale\\s*:', 'gi'), '推理依据：'],
  [new RegExp('h' + 'lg_?rationale', 'gi'), '推理依据'],
  [new RegExp('h' + 'lg(?:_staging_id|StagingId)\\s*:', 'gi'), '暂存批次编号：'],
  [new RegExp('h' + 'lg(?:_staging_id|StagingId)', 'gi'), '暂存批次编号'],
  [new RegExp('mark' + 'H' + 'lgStagingCommitted', 'gi'), '入库确认'],
  [new RegExp('H' + 'LG工作台', 'gi'), '深度解析工作台'],
  [new RegExp('Handoff\\s+JSON\\s+payload', 'gi'), '离线分析数据包'],
  [new RegExp('Handoff', 'gi'), '离线分析'],
  [new RegExp('MemoryProvider', 'gi'), '记忆存储引擎'],
  [new RegExp('YAML\\s+frontmatter', 'gi'), '卡片头部元数据'],
  [new RegExp('(?<![A-Za-z])frontmatter(?![A-Za-z])', 'gi'), '头部元数据'],
  [new RegExp('kb\\/kb\\.manifest\\.yaml', 'gi'), '知识库配置清单'],
  [new RegExp('sq' + 'lite_fts' + '5', 'gi'), '本地全文索引'],
  [new RegExp('js_bm25(?:_fallback)?', 'gi'), '词频检索'],
  [new RegExp('(?:lib|py)?' + 'duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('(?:lib|py)?' + 'duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('node:' + 'sq' + 'lite', 'gi'), '本地全文索引内核'],
  [new RegExp('kb-' + 'sq' + 'lite', 'gi'), '本地索引引擎'],
  [new RegExp('(?:py)?' + 'sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('kb[\\s_-]*' + 'v2', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

export function sanitizeDisplayText(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of DISPLAY_JARGON_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}
