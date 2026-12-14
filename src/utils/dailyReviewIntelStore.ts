/**
 * 情报中枢 -> 每日复盘参考材料持久桥接层
 *
 * 将情报中枢的「今日情绪与主线风向参考」结构化落位到「录入日度复盘」页面的当天参考区，
 * 支持自动注入 AI 每日复盘生成与一键写入手动复盘表单，刷新页面不丢失。
 */

export interface DailyReviewIntelHighlight {
  sourceName: string;
  count: number;
  latestTitle: string;
  latestDate: string;
  excerpt: string;
  url?: string;
}

export interface DailyReviewIntelRef {
  workspaceRoot: string;
  reviewDate: string;
  id: string;
  batchId: string;
  date: string;
  importedAt: string;
  hotThemes: { kw: string; hits: number }[];
  sourceHighlights: DailyReviewIntelHighlight[];
  formattedText: string;
}

function storageKey(root: string, day: string) {
  return root && /^\d{4}-\d{2}-\d{2}$/.test(day)
    ? `srw:daily-review-intel:v2:${encodeURIComponent(root)}:${day}` : '';
}

export function formatIntelRefText(input: {
  date: string;
  hotThemes: { kw: string; hits: number }[];
  sourceHighlights: DailyReviewIntelHighlight[];
}): string {
  const lines = [
    `【情报中枢 · 今日情绪与主线风向参考 (${input.date})】`,
    `高频共识主题：${input.hotThemes.map((ht) => `${ht.kw}(×${ht.hits})`).join('、') || '暂无'}`,
  ];
  for (const h of input.sourceHighlights) {
    lines.push(
      `- ${h.sourceName}（${h.latestDate}，${h.count} 篇/条）：《${h.latestTitle}》${h.excerpt ? ` ${h.excerpt}` : ''}`
    );
  }
  lines.push('【/情报中枢参考】');
  return lines.join('\n');
}

export function buildDailyReviewIntelRef(params: {
  workspaceRoot: string;
  batchId: string;
  date: string;
  hotThemes: { kw: string; hits: number }[];
  sourceHighlights: DailyReviewIntelHighlight[];
}): DailyReviewIntelRef {
  const cleanThemes = Array.isArray(params.hotThemes) ? params.hotThemes.slice(0, 16) : [];
  const cleanHighlights = Array.isArray(params.sourceHighlights) ? params.sourceHighlights.slice(0, 12) : [];
  return {
    workspaceRoot: params.workspaceRoot,
    reviewDate: params.date,
    id: `intel-ref-${params.batchId}-${Date.now().toString(36)}`,
    batchId: params.batchId,
    date: params.date,
    importedAt: new Date().toISOString(),
    hotThemes: cleanThemes,
    sourceHighlights: cleanHighlights,
    formattedText: formatIntelRefText({
      date: params.date,
      hotThemes: cleanThemes,
      sourceHighlights: cleanHighlights,
    }),
  };
}

export function saveDailyReviewIntelRef(root: string, day: string, ref: DailyReviewIntelRef | null): void {
  const key = storageKey(root, day);
  if (!key || (ref && (ref.workspaceRoot !== root || ref.reviewDate !== day))) return;
  try {
    if (!ref) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify(ref));
  } catch {
    // ignore storage quota errors
  }
}

export function loadDailyReviewIntelRef(root: string, day: string): DailyReviewIntelRef | null {
  try {
    const raw = localStorage.getItem(storageKey(root, day));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.workspaceRoot !== root || parsed.reviewDate !== day || !parsed.formattedText ||
        !Array.isArray(parsed.hotThemes) || !Array.isArray(parsed.sourceHighlights)) return null;
    return parsed as DailyReviewIntelRef;
  } catch {
    return null;
  }
}
