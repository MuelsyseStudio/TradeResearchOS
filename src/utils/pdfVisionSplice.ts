/**
 * Shared frontend helpers for report image upload & PDF visual page splicing.
 */

const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;

export function isImageFile(file: File | { name?: string; type?: string } | null | undefined): boolean {
  if (!file) return false;
  if (file.type && /^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) return true;
  return IMAGE_EXT_RE.test(String(file.name || ''));
}

export function parsePageSpec(raw: string, maxPage?: number | null): number[] {
  const out: number[] = [];
  for (const token of String(raw || '')
    .trim()
    .split(/[,，、;\s]+/)) {
    if (!token) continue;
    if (token.includes('-')) {
      const [aStr, bStr] = token.split('-', 2);
      const a = Number(aStr);
      const b = Number(bStr);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= a && b - a <= 30) {
        for (let p = a; p <= b; p++) {
          if (!maxPage || p <= maxPage) out.push(p);
        }
      }
    } else {
      const p = Number(token);
      if (Number.isInteger(p) && p >= 1 && (!maxPage || p <= maxPage)) {
        out.push(p);
      }
    }
  }
  return [...new Set(out)].sort((a, b) => a - b).slice(0, 12);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function spliceVisionMarkdownIntoPlainText(plainText: string, pageNum: number, markdown: string): string {
  const cleanMd = String(markdown || '').trim();
  if (!cleanMd || !Number.isFinite(pageNum) || pageNum < 1) return plainText;
  if (/\[非核心装饰\/封面页|无实质产业链或数据增量\]/.test(cleanMd)) return plainText;

  const startTag = `--- [第 ${pageNum} 页 · 视觉产业链/图表解析开始] ---`;
  const endTag = `--- [第 ${pageNum} 页 · 视觉产业链/图表解析结束] ---`;
  const block = `${startTag}\n${cleanMd}\n${endTag}`;

  let text = String(plainText || '');
  const existingRe = new RegExp(`${escapeRegExp(startTag)}[\\s\\S]*?${escapeRegExp(endTag)}`, 'g');
  if (existingRe.test(text)) {
    return text.replace(existingRe, block);
  }

  const pageMarkerRe = new RegExp(`---\\s*\\[第\\s*${pageNum}\\s*页\\]\\s*---`);
  const match = pageMarkerRe.exec(text);
  if (!match) {
    const prefix = text.trim() ? '\n\n' : '';
    return `${text}${prefix}--- [第 ${pageNum} 页] ---\n${block}`;
  }

  const nextAnyMarkerRe = /---\s*\[第\s*\d+\s*页\]\s*---/g;
  nextAnyMarkerRe.lastIndex = match.index + match[0].length;
  const nextMatch = nextAnyMarkerRe.exec(text);
  const insertPos = nextMatch ? nextMatch.index : text.length;

  const before = text.slice(0, insertPos).replace(/\s+$/, '');
  const after = text.slice(insertPos).replace(/^\s+/, '');
  return after ? `${before}\n\n${block}\n\n${after}` : `${before}\n\n${block}`;
}

export function formatVisualCategoryLabel(category: string): string {
  if (category === 'industry_chain') return '产业链图';
  if (category === 'scanned_page') return '扫描页';
  if (category === 'vector_diagram') return '矢量框图';
  return '图表页';
}
