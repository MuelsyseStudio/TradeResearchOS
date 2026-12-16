/**
 * Shows built-in Chinese UI text in English when the UI language is English.
 *
 * It only changes what is displayed: component state, values sent to the server and the
 * user's own records are untouched. Text the user typed (inputs, textareas, editable areas)
 * and anything inside an element marked `data-i18n-skip` is never changed. Switching back to
 * Chinese restores the original text.
 */
import { createUiTranslator, hasCjk, type UiDictionary, type UiTranslator } from './uiTranslate';

const ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'data-tooltip'] as const;
const ORIG_ATTR_PREFIX = 'data-i18n-orig-';
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE', 'NOSCRIPT']);

let translator: UiTranslator | null = null;
let loading: Promise<UiTranslator> | null = null;
let observer: MutationObserver | null = null;
let active = false;
const originalText = new WeakMap<Text, string>();
const writtenText = new WeakMap<Text, string>();
let nativeAlert: typeof window.alert | null = null;
let nativeConfirm: typeof window.confirm | null = null;
let nativePrompt: typeof window.prompt | null = null;
let originalTitle: string | null = null;

export function loadUiTranslator(): Promise<UiTranslator> {
  if (translator) return Promise.resolve(translator);
  if (!loading) {
    loading = import('./en-ui-dictionary.json').then((mod) => {
      translator = createUiTranslator((mod.default || mod) as UiDictionary);
      return translator;
    });
  }
  return loading;
}

/** English for a built-in Chinese string, for code that draws text itself (charts, canvas). */
export function translateUiText(text: string): string {
  if (!active || !translator) return text;
  return translator.translate(text) ?? text;
}

function isSkipped(el: Element | null): boolean {
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (SKIP_TAGS.has(node.tagName)) return true;
    if (node.hasAttribute('data-i18n-skip')) return true;
    if ((node as HTMLElement).isContentEditable) return true;
  }
  return false;
}

function translateTextNode(node: Text): void {
  if (!translator) return;
  const current = node.nodeValue ?? '';
  if (writtenText.get(node) === current) return; // our own write
  if (!hasCjk(current)) return;
  if (isSkipped(node.parentElement)) return;
  const en = translator.translate(current);
  if (en === null) return;
  originalText.set(node, current);
  writtenText.set(node, en);
  const parent = node.parentElement;
  // An <option> with no value attribute submits its text; keep the original value.
  if (parent && parent.tagName === 'OPTION' && !parent.hasAttribute('value')) {
    parent.setAttribute('value', parent.textContent ?? current);
  }
  node.nodeValue = en;
}

function translateAttributes(el: Element): void {
  if (!translator || isSkipped(el)) return;
  for (const name of ATTRS) {
    const value = el.getAttribute(name);
    if (!value || !hasCjk(value)) continue;
    const en = translator.translate(value);
    if (en === null) continue;
    el.setAttribute(ORIG_ATTR_PREFIX + name, value);
    el.setAttribute(name, en);
  }
}

function translateTree(root: Node): void {
  if (root.nodeType === Node.TEXT_NODE) {
    translateTextNode(root as Text);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
  if (root.nodeType === Node.ELEMENT_NODE) translateAttributes(root as Element);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) translateTextNode(n as Text);
    else translateAttributes(n as Element);
  }
}

function translateTitle(): void {
  if (!translator) return;
  const title = document.title;
  if (!hasCjk(title)) return;
  const en = translator.translate(title);
  if (en !== null) {
    originalTitle = title;
    document.title = en;
  }
}

function patchDialogs(): void {
  if (nativeAlert) return;
  nativeAlert = window.alert.bind(window);
  nativeConfirm = window.confirm.bind(window);
  nativePrompt = window.prompt.bind(window);
  const tr = (msg?: unknown) => (typeof msg === 'string' ? translateUiText(msg) : msg);
  window.alert = (msg?: unknown) => nativeAlert!(tr(msg) as string);
  window.confirm = (msg?: string) => nativeConfirm!(tr(msg) as string);
  window.prompt = (msg?: string, def?: string) => nativePrompt!(tr(msg) as string, def);
}

function unpatchDialogs(): void {
  if (!nativeAlert) return;
  window.alert = nativeAlert;
  window.confirm = nativeConfirm!;
  window.prompt = nativePrompt!;
  nativeAlert = nativeConfirm = nativePrompt = null;
}

export async function startDomTranslator(): Promise<void> {
  await loadUiTranslator();
  if (active) return;
  active = true;
  patchDialogs();
  translateTree(document.body);
  translateTitle();
  observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'characterData') translateTextNode(m.target as Text);
      else if (m.type === 'attributes') {
        if (m.target.nodeType === Node.ELEMENT_NODE) translateAttributes(m.target as Element);
      } else {
        m.addedNodes.forEach((n) => translateTree(n));
        if (m.target === document.head || m.target.parentNode === document.head) translateTitle();
      }
    }
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [...ATTRS],
  });
}

export function stopDomTranslator(): void {
  if (!active) return;
  active = false;
  observer?.disconnect();
  observer = null;
  unpatchDialogs();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      const text = n as Text;
      const orig = originalText.get(text);
      if (orig !== undefined && writtenText.get(text) === text.nodeValue) text.nodeValue = orig;
      originalText.delete(text);
      writtenText.delete(text);
    } else {
      const el = n as Element;
      for (const name of ATTRS) {
        const orig = el.getAttribute(ORIG_ATTR_PREFIX + name);
        if (orig !== null) {
          el.setAttribute(name, orig);
          el.removeAttribute(ORIG_ATTR_PREFIX + name);
        }
      }
    }
  }
  if (originalTitle !== null) {
    document.title = originalTitle;
    originalTitle = null;
  }
}
