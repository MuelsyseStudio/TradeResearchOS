/**
 * 外部链接与内嵌 SVG 客户端安全净化工具：
 * 1. `toSafeExternalHref`：严格仅放行 `http:` / `https:` 协议外链，阻断 `javascript:` / `data:` / `vbscript:` URI XSS；
 * 2. `sanitizeBrandSvgClient`：基于浏览器 `DOMParser` 与严格标签/属性白名单重建纯净 SVG，零事件/脚本/外链穿透。
 */

export function toSafeExternalHref(raw?: string | null): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || !/^https?:\/\//i.test(s)) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'defs',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'text',
  'tspan',
]);

const ALLOWED_SVG_ATTRS = new Set([
  'xmlns',
  'viewbox',
  'preserveaspectratio',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'points',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'stroke-miterlimit',
  'opacity',
  'transform',
  'gradientunits',
  'gradienttransform',
  'spreadmethod',
  'fx',
  'fy',
  'offset',
  'stop-color',
  'stop-opacity',
  'id',
  'clip-path',
  'clippathunits',
  'text-anchor',
  'dominant-baseline',
  'font-size',
  'font-weight',
  'font-family',
  'letter-spacing',
  'color',
]);

function isSafeClientSvgAttr(attrLower: string, rawVal: string): boolean {
  const val = rawVal.trim();
  if (!val || /[\0-\x08\x0B\x0C\x0E-\x1F]/.test(val)) return false;
  if (attrLower === 'xmlns') return val === 'http://www.w3.org/2000/svg';
  if (attrLower === 'id') return /^[a-zA-Z0-9_-]{1,64}$/.test(val);
  if (/(?:javascript|vbscript|data)\s*:/i.test(val) || /&#/i.test(val)) return false;
  if (/url\s*\(/i.test(val) && !/^url\(\s*#[a-zA-Z0-9_-]{1,64}\s*\)$/.test(val)) return false;
  return true;
}

export function sanitizeRasterDataUrlClient(raw?: string | null): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=\s]+$/i.test(s) ? s : null;
}

export function sanitizeBrandSvgClient(raw?: string | null): string {
  const src = typeof raw === 'string' ? raw.trim() : '';
  if (!src || typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return '';
  const match = src.match(/<svg\b[\s\S]*<\/svg>/i);
  if (!match) return '';

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(match[0], 'image/svg+xml');
    if (doc.querySelector('parsererror')) return '';
    const root = doc.documentElement;
    if (!root || root.tagName.toLowerCase() !== 'svg') return '';

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const outDoc = document.implementation.createDocument(SVG_NS, 'svg', null);

    const cloneAllowed = (srcEl: Element, isRoot = false): Element | null => {
      const tagLower = srcEl.localName ? srcEl.localName.toLowerCase() : srcEl.tagName.toLowerCase();
      if (!ALLOWED_SVG_TAGS.has(tagLower)) return null;
      if (tagLower === 'svg' && !isRoot) return null;

      const targetEl = isRoot ? outDoc.documentElement : outDoc.createElementNS(SVG_NS, srcEl.localName || srcEl.tagName);
      for (const attr of Array.from(srcEl.attributes)) {
        const attrLower = attr.name.toLowerCase();
        if (!ALLOWED_SVG_ATTRS.has(attrLower)) continue;
        if (!isSafeClientSvgAttr(attrLower, attr.value)) continue;
        if (attrLower === 'xmlns') continue;
        targetEl.setAttribute(attr.name, attr.value.trim());
      }
      if (isRoot) {
        if (!targetEl.getAttribute('viewBox')) {
          targetEl.setAttribute('viewBox', '0 0 64 64');
        }
        targetEl.setAttribute('width', '100%');
        targetEl.setAttribute('height', '100%');
      }

      for (const child of Array.from(srcEl.childNodes)) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const cleanChild = cloneAllowed(child as Element, false);
          if (cleanChild) targetEl.appendChild(cleanChild);
        } else if (child.nodeType === Node.TEXT_NODE && (tagLower === 'text' || tagLower === 'tspan')) {
          const txt = (child.nodeValue || '').replace(/[\0-\x08\x0B\x0C\x0E-\x1F]/g, '');
          if (txt) targetEl.appendChild(outDoc.createTextNode(txt));
        }
      }
      return targetEl;
    };

    const built = cloneAllowed(root, true);
    if (!built) return '';
    return new XMLSerializer().serializeToString(built).slice(0, 12000);
  } catch {
    return '';
  }
}
