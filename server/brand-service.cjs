'use strict';

/**
 * 工作台个性化品牌中心（左上角图标、标题、副标题定制 + AI 风格统一化重绘）
 * - 持久化在 stateFile('brand-profile.local.json')，隔离在用户本地数据目录，打包便携版时自动剥离。
 * - 内置 8 款与暖羊皮纸 / 深蓝机构研报 UI 完美统一的预制徽标，支持自定义文字印章、上传图片风格融合与 AI 矢量重绘。
 */

const fs = require('node:fs');
const { stateFile } = require('./app-paths.cjs');
const { invokeModel } = require('./ai-provider.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');

const BRAND_ICON_PRESETS = [
  { id: 'seal_yan', name: '古典印章「研」', tag: '经典默认', desc: '深海藏青鎏金双框，典雅投研印章' },
  { id: 'bull_crest', name: '机构金牛徽章', tag: '华尔街风', desc: '鎏金公牛剪影，硬核二级投研质感' },
  { id: 'kline_peak', name: 'K 线山峰徽标', tag: '量化趋势', desc: '红绿阳阴 K 线构筑的趋势峰峦' },
  { id: 'alpha_compass', name: 'Alpha 星盘罗盘', tag: '宏观择时', desc: '藏青与鎏金罗盘指针，锚定主线方向' },
  { id: 'slime_seal', name: '粉彩蓝史莱姆徽', tag: '软萌陪伴', desc: '手绘粉彩天蓝小团子圆徽' },
  { id: 'whale_seal', name: '大肥鱼鲸尾徽', tag: '松弛投研', desc: '深海蓝鲸鱼尾波浪印记' },
  { id: 'scroll_tri', name: '三库卷轴金纹', tag: '知识复利', desc: '三层书卷叠加，象征方法论/认知/台账闭环' },
  { id: 'monogram', name: '自定义文字印章', tag: '自由定制', desc: '任意 1-2 个汉字或字母 + 5 种金融配色' },
];

const MONOGRAM_TONES = [
  { id: 'navy', name: '机构藏青', bg: '#183153', fg: '#f8f5ee', border: '#c89b3c' },
  { id: 'crimson', name: '朱砂印泥', bg: '#b8322c', fg: '#fff8f2', border: '#e6b877' },
  { id: 'emerald', name: '翡翠金融', bg: '#166549', fg: '#f2fbf7', border: '#9ad5bc' },
  { id: 'amber', name: '鎏金琥珀', bg: '#9a6518', fg: '#fffaf0', border: '#f0cf85' },
  { id: 'sky', name: '冰川浅蓝', bg: '#0369a1', fg: '#f0f9ff', border: '#7dd3fc' },
];

const DEFAULT_BRAND_PROFILE = {
  title: '二级投研工作台',
  subtitle: '三库闭环 · 日常维护与复盘',
  iconMode: 'preset', // 'preset' | 'monogram' | 'custom_image' | 'ai_svg'
  presetId: 'seal_yan',
  monogramText: '研',
  monogramTone: 'navy',
  customImageDataUrl: '',
  customImageStyle: 'workbench_harmonize', // 'workbench_harmonize' | 'ink_seal' | 'clean_cutout' | 'original'
  aiSvgMarkup: '',
  updatedAt: null,
};

function brandFilePath() {
  return stateFile('brand-profile.local.json');
}

const ALLOWED_SVG_TAG_MAP = Object.freeze({
  svg: 'svg',
  g: 'g',
  path: 'path',
  rect: 'rect',
  circle: 'circle',
  ellipse: 'ellipse',
  line: 'line',
  polyline: 'polyline',
  polygon: 'polygon',
  defs: 'defs',
  lineargradient: 'linearGradient',
  radialgradient: 'radialGradient',
  stop: 'stop',
  clippath: 'clipPath',
  text: 'text',
  tspan: 'tspan',
});

const ALLOWED_SVG_ATTR_MAP = Object.freeze({
  xmlns: 'xmlns',
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
  width: 'width',
  height: 'height',
  x: 'x',
  y: 'y',
  x1: 'x1',
  y1: 'y1',
  x2: 'x2',
  y2: 'y2',
  cx: 'cx',
  cy: 'cy',
  r: 'r',
  rx: 'rx',
  ry: 'ry',
  d: 'd',
  points: 'points',
  fill: 'fill',
  'fill-opacity': 'fill-opacity',
  'fill-rule': 'fill-rule',
  stroke: 'stroke',
  'stroke-width': 'stroke-width',
  'stroke-linecap': 'stroke-linecap',
  'stroke-linejoin': 'stroke-linejoin',
  'stroke-dasharray': 'stroke-dasharray',
  'stroke-dashoffset': 'stroke-dashoffset',
  'stroke-opacity': 'stroke-opacity',
  'stroke-miterlimit': 'stroke-miterlimit',
  opacity: 'opacity',
  transform: 'transform',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  spreadmethod: 'spreadMethod',
  fx: 'fx',
  fy: 'fy',
  offset: 'offset',
  'stop-color': 'stop-color',
  'stop-opacity': 'stop-opacity',
  id: 'id',
  'clip-path': 'clip-path',
  clippathunits: 'clipPathUnits',
  'text-anchor': 'text-anchor',
  'dominant-baseline': 'dominant-baseline',
  'font-size': 'font-size',
  'font-weight': 'font-weight',
  'font-family': 'font-family',
  'letter-spacing': 'letter-spacing',
  color: 'color',
});

function escapeXmlAttr(val) {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlText(val) {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isSafeSvgAttrValue(attrLower, rawValue) {
  const val = String(rawValue || '').trim();
  if (!val || /[\0-\x08\x0B\x0C\x0E-\x1F]/.test(val)) return false;
  if (attrLower === 'xmlns') {
    return val === 'http://www.w3.org/2000/svg';
  }
  if (attrLower === 'id') {
    return /^[a-zA-Z0-9_-]{1,64}$/.test(val);
  }
  // Forbid any external/script URI or CSS url(...) other than local `#id` gradient/clip references
  if (/(?:javascript|vbscript|data)\s*:/i.test(val) || /&#/i.test(val)) return false;
  if (/url\s*\(/i.test(val) && !/^url\(\s*#[a-zA-Z0-9_-]{1,64}\s*\)$/.test(val)) return false;
  return true;
}

/**
 * 白名单重构式 SVG 安全清洗：
 * 仅重建受信任矢量几何标签与白名单静态属性，彻底阻断 `<rect/onload=...>`、
 * `<set>`/`<animate>`/`<use>`/`<image>`/`<foreignObject>`/`style`/HTML 实体编码等 XSS 向量。
 */
function sanitizeRasterImageDataUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  // Strictly allow raster base64 data URLs only (forbid data:image/svg+xml, javascript:, remote URLs)
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=\s]+$/i.test(s) ? s : '';
}

function sanitizeSvgMarkup(raw) {
  let s = String(raw || '').trim();
  const match = s.match(/<svg\b[\s\S]*<\/svg>/i);
  if (!match) return '';
  s = match[0]
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<(script|foreignObject|style|iframe|object|embed|image|feImage|use|set|animate|animateTransform|animateMotion|a)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|foreignObject|style|iframe|object|embed|image|feImage|use|set|animate|animateTransform|animateMotion|a)\b[^>]*\/?>/gi, '');

  const out = [];
  const stack = [];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let hasRootSvg = false;
  let nestedSvgDepth = 0;
  let m;
  while ((m = tokenRe.exec(s)) !== null) {
    if (m[5] !== undefined) {
      const topTag = stack[stack.length - 1];
      if (topTag === 'text' || topTag === 'tspan') {
        const cleanTxt = m[5].replace(/[\0-\x08\x0B\x0C\x0E-\x1F]/g, '');
        if (cleanTxt) out.push(escapeXmlText(cleanTxt));
      }
      continue;
    }
    const isClosing = m[1] === '/';
    const tagLower = String(m[2] || '').toLowerCase();
    const canonicalTag = ALLOWED_SVG_TAG_MAP[tagLower];
    if (!canonicalTag) continue;

    if (isClosing) {
      if (canonicalTag === 'svg' && nestedSvgDepth > 0) {
        nestedSvgDepth--;
        continue;
      }
      const idx = stack.lastIndexOf(canonicalTag);
      if (idx !== -1) {
        while (stack.length > idx) {
          const popped = stack.pop();
          out.push(`</${popped}>`);
        }
      }
      if (canonicalTag === 'svg' && stack.length === 0) break;
      continue;
    }

    if (canonicalTag === 'svg') {
      if (hasRootSvg) {
        const attrPartCheck = m[3] || '';
        const selfCloseInner = m[4] === '/' || attrPartCheck.trim().endsWith('/');
        if (!selfCloseInner) nestedSvgDepth++;
        continue; // forbid nested <svg>
      }
      hasRootSvg = true;
    } else if (!hasRootSvg) {
      continue;
    }

    const attrPart = m[3] || '';
    const isSelfClosing = m[4] === '/' || attrPart.trim().endsWith('/');
    const keptAttrs = new Map();
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+))/g;
    let am;
    while ((am = attrRe.exec(attrPart)) !== null) {
      const attrLower = am[1].toLowerCase();
      const canonicalAttr = ALLOWED_SVG_ATTR_MAP[attrLower];
      if (!canonicalAttr) continue;
      const rawVal = am[2] ?? am[3] ?? am[4] ?? '';
      if (!isSafeSvgAttrValue(attrLower, rawVal)) continue;
      keptAttrs.set(canonicalAttr, escapeXmlAttr(rawVal.trim()));
    }

    if (canonicalTag === 'svg') {
      if (!keptAttrs.has('xmlns')) keptAttrs.set('xmlns', 'http://www.w3.org/2000/svg');
      if (!keptAttrs.has('viewBox')) keptAttrs.set('viewBox', '0 0 64 64');
      keptAttrs.set('width', '100%');
      keptAttrs.set('height', '100%');
    }

    const attrStr = [...keptAttrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
    if (isSelfClosing && canonicalTag !== 'svg') {
      out.push(`<${canonicalTag}${attrStr}/>`);
    } else {
      stack.push(canonicalTag);
      out.push(`<${canonicalTag}${attrStr}>`);
    }
  }

  while (stack.length > 0) {
    out.push(`</${stack.pop()}>`);
  }

  const rebuilt = hasRootSvg ? out.join('').slice(0, 12000) : '';
  return rebuilt.startsWith('<svg') && rebuilt.endsWith('</svg>') ? rebuilt : '';
}

function loadBrandProfile() {
  try {
    if (fs.existsSync(brandFilePath())) {
      const raw = JSON.parse(fs.readFileSync(brandFilePath(), 'utf8'));
      const merged = {
        ...DEFAULT_BRAND_PROFILE,
        ...(raw || {}),
      };
      if (merged.customImageDataUrl) {
        merged.customImageDataUrl = sanitizeRasterImageDataUrl(merged.customImageDataUrl);
      }
      if (merged.aiSvgMarkup) {
        merged.aiSvgMarkup = sanitizeSvgMarkup(merged.aiSvgMarkup);
      }
      return merged;
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_BRAND_PROFILE };
}

function saveBrandProfile(patch) {
  const cur = loadBrandProfile();
  const next = {
    ...cur,
    ...(patch || {}),
    updatedAt: new Date().toISOString(),
  };
  next.title = String(next.title || '二级投研工作台').trim().slice(0, 24) || '二级投研工作台';
  next.subtitle = String(next.subtitle || '').trim().slice(0, 36);
  next.monogramText = String(next.monogramText || '研').trim().slice(0, 2) || '研';
  if (next.customImageDataUrl) {
    if (next.customImageDataUrl.length > 1500000) {
      throw new Error('自定义图标数据过大，请上传小于 1MB 的图片或使用自动压缩');
    }
    const cleanImg = sanitizeRasterImageDataUrl(next.customImageDataUrl);
    if (!cleanImg) {
      throw new Error('自定义图标仅支持 PNG / JPEG / WebP / GIF 格式的 Base64 图片数据');
    }
    next.customImageDataUrl = cleanImg;
  }
  if (next.aiSvgMarkup) {
    next.aiSvgMarkup = sanitizeSvgMarkup(next.aiSvgMarkup);
  }
  atomicWriteFileSync(brandFilePath(), JSON.stringify(next, null, 2) + '\n');
  return getBrandState();
}

function resetBrandProfile() {
  if (fs.existsSync(brandFilePath())) fs.unlinkSync(brandFilePath());
  return getBrandState();
}

function getBrandState() {
  return {
    ok: true,
    profile: loadBrandProfile(),
    presets: BRAND_ICON_PRESETS,
    monogramTones: MONOGRAM_TONES,
  };
}

/**
 * AI 风格一致性图标生成/重构：
 * 将用户上传的图片（多模态识别）或创意描述，重构为与工作台「暖羊皮纸 / 机构藏青 #183153 / 鎏金 #c89b3c / 粉彩天蓝 #38bdf8」
 * 视觉体系 100% 协调的极简 64x64 矢量 SVG 应用图标！
 */
async function stylizeBrandIconWithAi({ imageBase64, imageMimeType, promptHint, title, stylePreset = 'editorial_navy', providerOverride }) {
  const styleDescMap = {
    editorial_navy: '机构研报藏青鎏金风：圆角方形深海藏青底(#183153)、细腻鎏金描边(#c89b3c)与象牙白(#faf7f0)极简几何/徽章图形',
    pastel_cute: '日系粉彩手绘萌系风：柔和浅天蓝(#e0f2fe)或奶油白底(#faf7f0)、粉彩天蓝(#38bdf8)与柔珊瑚粉(#fb7185)圆润可爱卡通徽标',
    crimson_seal: '复古朱砂印章风：古典朱砂红底(#b8322c)、暖金内框(#f0cf85)与米白极简纹样',
    minimal_mono: '极简现代金融线条风：暖白底(#faf7f0)、深墨蓝(#183153)2.5px精致单色几何图标配一抹鎏金(#c89b3c)点缀',
  };
  const chosenStyle = styleDescMap[stylePreset] || styleDescMap.editorial_navy;

  const systemPrompt = `你是顶级品牌与 App 图标设计师，专门为「暖羊皮纸 + 机构藏青 + 鎏金」视觉风格的桌面投研工作台设计 64x64 左上角正方形圆角应用图标。
请严格输出一段干净、独立、可直接渲染的 <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">...</svg> 代码：
1. 必须包含外层圆角矩形背景 <rect x="2" y="2" width="60" height="60" rx="14" .../>，保证贴在浅色/深色侧边栏上都边缘利落、风格高度统一；
2. 严禁使用外部图片链接、严禁使用 <script> 或事件属性；
3. 图形控制在 6-18 个清晰优雅的矢量路径/基本图形，在 36x36px 小尺寸下依然一眼辨识、构图居中饱满、细节精致不凌乱；
4. 仅输出纯 SVG 代码，不要输出任何额外解释文字。`;

  const userPrompt = `请为工作台「${title || '二级投研工作台'}」设计/重构一款与工作台 UI 高度一致的左上角品牌图标。
目标风格：${chosenStyle}
${imageBase64 ? '参考用户上传的图片主体元素，提炼其最核心的特征轮廓与神韵，并用上述工作台统一色板重绘为高级感矢量徽标。' : ''}
用户补充创意说明：${promptHint || '结合金融投研与个人专属感，精致耐看'}
请直接输出 <svg viewBox="0 0 64 64">...</svg>：`;

  const modelRes = await invokeModel({
    providerOverride,
    systemPrompt,
    userPrompt,
    imageBase64: imageBase64 || undefined,
    imageMimeType: imageMimeType || undefined,
    expectJson: false,
    timeoutMs: 90000,
  });

  const cleanSvg = sanitizeSvgMarkup(modelRes.rawText);
  if (!cleanSvg) {
    throw new Error('AI 未返回有效 SVG 图标代码，请换一句更具体的图标描述或切换支持绘图的模型重试');
  }

  return {
    ok: true,
    svgMarkup: cleanSvg,
    provider: modelRes.provider,
    model: modelRes.model,
  };
}

module.exports = {
  BRAND_ICON_PRESETS,
  MONOGRAM_TONES,
  sanitizeSvgMarkup,
  getBrandState,
  saveBrandProfile,
  resetBrandProfile,
  stylizeBrandIconWithAi,
};
