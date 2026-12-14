/** 旧速记使用 UTC ISO 字符串；保留绝对时刻，在所有盘中入口统一显示北京时间。 */
export function quickNoteTime(raw: string): string {
  if (!/([+-]\d{2}:?\d{2}|Z)$/i.test(raw)) return raw;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ') + ' +08:00';
}
