interface ManualSyncResult {
  failedCount?: number;
  partialCount?: number;
  results?: { symbol: string; unverifiedRanges?: [string, string][] }[];
}

export function describeIncompleteSync(result?: ManualSyncResult | null): string {
  const failed = result?.failedCount || 0;
  const partial = result?.partialCount || 0;
  if (!failed && !partial) return '';
  const details: string[] = [];
  if (failed) details.push(`${failed} 个标的下载失败`);
  if (partial) details.push(`${partial} 个标的仍有日期待核`);
  const first = result?.results?.find((item) => item.unverifiedRanges?.length);
  const range = first?.unverifiedRanges?.[0];
  if (first && range) {
    const [from, to] = range;
    details.push(`首个待核区间为 ${first.symbol} ${from === to ? from : `${from} 至 ${to}`}`);
  }
  return `行情部分完成，${details.join('，')}。`;
}
