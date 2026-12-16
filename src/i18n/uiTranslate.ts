/**
 * English display for built-in Chinese UI text.
 *
 * Most of the interface was written with Chinese string literals. New code should keep using
 * `t(zh, en)`; for the existing literals, `en-ui-dictionary.json` maps each built-in Chinese
 * string to English. Keys are the literal with whitespace collapsed. A key with `{0}`, `{1}`…
 * is a template: the placeholders stand for the `${…}` parts of a template literal, and the
 * English value may use them in any order.
 *
 * This module is pure (no DOM), so it can be tested in Node. `domTranslator.ts` applies it to
 * the rendered page.
 */

export type UiDictionary = Record<string, string>;

const CJK = /[一-鿿]/;
const PLACEHOLDER = /\{(\d+)\}/g;

interface CompiledTemplate {
  re: RegExp;
  en: string;
  literalLength: number;
}

export interface UiTranslator {
  /** English for one piece of text, or null when the text has no known translation. */
  translate: (text: string) => string | null;
  size: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasCjk(text: string | null | undefined): boolean {
  return !!text && CJK.test(text);
}

export function normalizeKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Split separators that the UI uses to join several labels into one line. */
const JOINERS = [' · ', ' / ', ' | ', '｜', '、', ' → ', '：', ': ', '，', '。'];

export function createUiTranslator(dict: UiDictionary): UiTranslator {
  const exact = new Map<string, string>();
  const byFirstChar = new Map<string, CompiledTemplate[]>();
  const leadingPlaceholder: CompiledTemplate[] = [];

  for (const [rawKey, en] of Object.entries(dict)) {
    if (typeof en !== 'string') continue; // '' drops a fragment such as a lone 第 or 页
    const key = normalizeKey(rawKey);
    if (!/\{\d+\}/.test(key)) {
      exact.set(key, en);
      continue;
    }
    const parts = key.split(/(\{\d+\})/);
    let source = '^';
    let literalLength = 0;
    const order: number[] = [];
    for (const part of parts) {
      const m = /^\{(\d+)\}$/.exec(part);
      if (m) {
        order.push(Number(m[1]));
        source += '([\\s\\S]*?)';
      } else {
        literalLength += part.length;
        source += escapeRegExp(part).replace(/ /g, '\\s*');
      }
    }
    source += '$';
    // Map capture groups back to placeholder numbers.
    const en2 = en.replace(PLACEHOLDER, (_, n) => {
      const idx = order.indexOf(Number(n));
      return idx >= 0 ? `{#${idx}}` : `{${n}}`;
    });
    if (literalLength === 0) continue; // a template that is only placeholders would match anything
    const tpl: CompiledTemplate = { re: new RegExp(source), en: en2, literalLength };
    if (parts[0] === '') leadingPlaceholder.push(tpl);
    else {
      const first = parts[0][0];
      const list = byFirstChar.get(first) || [];
      list.push(tpl);
      byFirstChar.set(first, list);
    }
  }
  // Prefer the most specific template (the one with the most fixed text).
  for (const list of byFirstChar.values()) list.sort((a, b) => b.literalLength - a.literalLength);
  leadingPlaceholder.sort((a, b) => b.literalLength - a.literalLength);

  const cache = new Map<string, string | null>();

  const translateCore = (key: string, depth: number): string | null => {
    const hit = exact.get(key);
    if (hit !== undefined) return hit;
    const candidates = [...(byFirstChar.get(key[0]) || []), ...leadingPlaceholder];
    for (const tpl of candidates) {
      const m = tpl.re.exec(key);
      if (!m) continue;
      return tpl.en.replace(/\{#(\d+)\}/g, (_, i) => {
        const value = m[Number(i) + 1] ?? '';
        if (depth < 2 && hasCjk(value)) {
          const inner = translateCore(normalizeKey(value), depth + 1);
          if (inner !== null) return inner;
        }
        return value;
      });
    }
    if (depth < 2) {
      // A line built by joining labels: translate each part when every part is known.
      for (const joiner of JOINERS) {
        if (!key.includes(joiner)) continue;
        const pieces = key.split(joiner);
        if (pieces.length < 2) continue;
        let ok = true;
        const out = pieces.map((piece) => {
          const p = normalizeKey(piece);
          if (!hasCjk(p)) return p;
          const tr = translateCore(p, depth + 1);
          if (tr === null) ok = false;
          return tr ?? p;
        });
        if (ok) {
          const englishJoiner = joiner === '｜' ? ' | ' : joiner === '、' ? ', ' : joiner === '：' ? ': ' : joiner === '，' ? ', ' : joiner === '。' ? '. ' : joiner;
          return out.join(englishJoiner).trim();
        }
      }
    }
    return null;
  };

  const translate = (text: string): string | null => {
    if (!hasCjk(text)) return null;
    const lead = /^\s*/.exec(text)?.[0] ?? '';
    const trail = /\s*$/.exec(text)?.[0] ?? '';
    const key = normalizeKey(text);
    let out = cache.get(key);
    if (out === undefined) {
      out = translateCore(key, 0);
      if (cache.size > 20000) cache.clear();
      cache.set(key, out);
    }
    return out === null ? null : lead + out + trail;
  };

  return { translate, size: exact.size };
}

/** Placeholders used by a dictionary key or value, sorted, for consistency checks. */
export function placeholdersOf(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[0]).sort();
}
