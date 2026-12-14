'use strict';

const { createHash } = require('node:crypto');

function sourceIdentity(input, sourceName, acquiredAt = new Date().toISOString()) {
  const sourceSha256 = createHash('sha256').update(input).digest('hex');
  return { sourceSha256, sourceVersion: sourceSha256, sourceName, acquiredAt };
}

// Half-open UTF-16 ranges on the extracted text. Do not split a surrogate pair.
function planRanges(text, size = 22000, overlap = 600) {
  if (!Number.isSafeInteger(size) || size < 2 || !Number.isSafeInteger(overlap) || overlap < 0 || overlap >= size) {
    throw new RangeError('分块长度和重叠长度不合法。');
  }
  const ranges = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + size);
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    ranges.push({ start, end });
    if (end === text.length) break;
    start = Math.max(start + 1, end - overlap);
    if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
  }
  return ranges;
}

function coverageReport(text, ranges, extra = {}) {
  const omitted = [];
  let cursor = 0;
  for (const { start, end, failed } of ranges) {
    if (failed) continue;
    if (start > cursor) omitted.push({ start: cursor, end: start });
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) omitted.push({ start: cursor, end: text.length });
  return { unit: 'utf16', basis: 'extracted_text', totalChars: text.length, ranges, omitted,
    resumeAt: omitted[0]?.start ?? null,
    complete: !omitted.length && !extra.lowTextPages?.length && extra.input?.complete !== false &&
      (!extra.totalPages || extra.attemptedPages === extra.totalPages), ...extra };
}

module.exports = { sourceIdentity, planRanges, coverageReport };
