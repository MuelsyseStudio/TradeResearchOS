'use strict';

/**
 * 个股全屏实时识图解盘引擎（Chart Vision & Technical Structure Analyzer）
 *
 * 特点：
 * 1. 多模态识图 + 真实量价数据双底座：同时把浏览器实时 K 线/分时截屏图像（PNG Base64）与服务端实时拉取的
 *    最近 60 根真实 OHLCV、6 流派支撑压力位、POC 筹码峰、维克多/德马克趋势线、海龟 2N、异动红线与三库关联喂给大模型；
 * 2. 诚实模型能力探测与无缝降级：对 Codex CLI / Gemini / OpenAI 视觉模型 / Qwen-VL / GLM-4V / Kimi Vision 走真·多模态识图；
 *    对纯文本模型（如 deepseek-chat / deepseek-reasoner）或拒收图片参数的自定义网关自动无缝降级为「真实量价结构深解」，并明确披露；
 * 3. 严格去荐股化合规红线：仅做客观图面形态、量价结构、支撑/压力观测位、风险与证伪条件分析，严禁输出买卖指令或承诺收益。
 */

const { loadRawConfig, PROVIDER_META } = require('./ai-config.cjs');
const { invokeModel } = require('./ai-provider.cjs');
const { fetchStockFullscreenDossier } = require('./short-term-engine.cjs');

const DISCLAIMER =
  '客观图面与量价结构技术解读（本地投研辅助），不构成任何证券买卖建议、目标价承诺或投资咨询，交易决策与风险请自行独立承担。';

function detectVisionCapability(provider, cfg) {
  if (provider === 'codex_cli') {
    return { supportsVision: true, model: cfg.codex_cli?.model || 'Codex CLI', reason: 'Codex CLI 原生支持 --image 多模态识图' };
  }
  if (provider === 'anthropic') {
    const m = String(cfg.anthropic?.model || 'claude-opus-5-5');
    return { supportsVision: true, model: m, reason: `${m} 原生支持多模态识图` };
  }
  if (provider === 'gemini') {
    const m = String(cfg.gemini?.model || 'gemini-2.5-pro');
    return { supportsVision: true, model: m, reason: `${m} 原生支持多模态识图` };
  }
  if (provider === 'agy_cli') {
    return { supportsVision: false, model: cfg.agy_cli?.model || 'Antigravity CLI', reason: '本机 Antigravity CLI 通道当前采用纯文本标准输入，已切换为真实量价结构深解' };
  }
  if (provider === 'gemini_cli') {
    return { supportsVision: false, model: cfg.gemini_cli?.model || 'Gemini CLI', reason: '本机 Gemini CLI 通道当前采用纯文本标准输入，已切换为真实量价结构深解' };
  }
  const apiCfg = cfg[provider] || {};
  const model = String(apiCfg.model || '').trim();
  const low = model.toLowerCase();
  if (provider === 'deepseek') {
    return {
      supportsVision: false,
      model: model || 'deepseek-chat',
      reason: `当前模型 ${model || 'deepseek-chat'} 为纯文本模型，已自动使用最近 60 根真实 K 线 + 6 流派点位执行结构深解（如需直接识图可切至 Gemini / OpenAI / Qwen-VL / Codex CLI）`,
    };
  }
  if (provider === 'openai') {
    const ok = /(gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|o1|o3|o4|vision|claude-3|claude-4)/i.test(low);
    return {
      supportsVision: ok,
      model,
      reason: ok ? `${model} 支持多模态识图` : `模型 ${model} 可能不支持图片输入，若接口拒绝将自动降级为量价结构深解`,
    };
  }
  if (provider === 'qwen') {
    const ok = /(vl|omni|qvq)/i.test(low);
    return {
      supportsVision: ok,
      model,
      reason: ok
        ? `${model} 原生支持多模态识图`
        : `当前通义模型 ${model} 为文本模型，已切换为真实量价结构深解（改用 qwen-vl-max / qwen2.5-vl 可开启直接识图）`,
    };
  }
  if (provider === 'zhipu') {
    const ok = /(4v|4\.5v|4\.6v|vision)/i.test(low);
    return {
      supportsVision: ok,
      model,
      reason: ok ? `${model} 支持多模态识图` : `当前智谱模型 ${model} 为文本模型，已切换为真实量价结构深解（改用 glm-4v-plus 可开启直接识图）`,
    };
  }
  if (provider === 'moonshot') {
    const ok = /(vision|k2\.5|kimi-k2\.5)/i.test(low);
    return {
      supportsVision: ok,
      model,
      reason: ok ? `${model} 支持多模态识图` : `当前 Kimi 模型 ${model} 为文本模型，已切换为真实量价结构深解`,
    };
  }
  // custom OpenAI-compatible endpoint: attempt vision first, auto-fallback on HTTP 400/422
  return {
    supportsVision: true,
    model,
    reason: `自定义兼容模型 ${model || 'custom'} 尝试多模态识图（不支持时自动降级为量价结构深解）`,
  };
}

function buildCompactBarsTable(klines = [], maxBars = 36) {
  const slice = (klines || []).slice(-maxBars);
  if (!slice.length) return '(无K线序列)';
  const header = '日期 | 开 | 高 | 低 | 收 | 涨跌% | 成交量 | 换手%';
  const rows = slice.map((k) => {
    const pct = k.pct != null ? `${k.pct > 0 ? '+' : ''}${Number(k.pct).toFixed(2)}%` : '-';
    const turn = k.turnoverPct != null ? `${Number(k.turnoverPct).toFixed(2)}%` : '-';
    return `${k.date} | ${k.open} | ${k.high} | ${k.low} | ${k.close} | ${pct} | ${k.vol ?? '-'} | ${turn}`;
  });
  return [header, ...rows].join('\n');
}

function buildVisionSystemPrompt(hasImage) {
  return [
    '你是一位经验丰富的二级市场交易员兼技术结构分析师，正在《三库研究工作台》的右侧窄栏里，给同桌交易员口头复盘当前标的。',
    hasImage
      ? '你同时看到了【当前实时画布截图】与【同源实时量化数据】。请先用眼睛看图面大局，再用数据核准关键价位。'
      : '你拿到了当前标的的【真实量价数据与关键支撑压力位】。请直接基于数据做结构化拆解。',
    '',
    '【表达风格——必须像真人交易员一样自然、有逻辑、好扫读】',
    '1. 结论先行，讲因果不报流水账：不要把开/高/低/收、MA5/10/20/60、RSI6/14、DIF/DEA 全塞进一段话里念数字！只挑真正决定当下强弱的 2–3 个核心信号，把它们之间的因果关系讲顺（例如“涨停但缩量说明抛压轻、追买仍谨慎”）。',
    '2. 严禁写“XX未提供 / YY无法确认 / 截图未提供”等废话：数据里没有的项直接跳过不提（只有当用户专门追问某项而数据缺失时，才简短说明一句）。',
    '3. 克制标点与加粗：少用括号套括号、斜杠堆砌和满屏加粗；每段不超过 2 句话，总字数严格控制在 260–380 字以内，确保在窄侧栏 15 秒一眼看懂。',
    '4. 严禁输出 JSON、大括号或代码块外壳：直接输出纯中文 Markdown 正文。',
    '5. 严守合规与真实红线：所有数字必须严格与输入一致，绝不编造；严禁出现“建议买入/卖出/抄底/满仓/目标价”等荐股喊单，统一用客观观察与“如果……就……”条件句表达。',
    '6. 主升顺趋势双轨观察原则：分析加速或高位走势时，必须用客观条件句严格区分「已有持仓视角」与「新开仓视角」。若标的处于主升趋势且未出现放量滞涨、长上影派发、顶背驰或跌破 MA5/MA20/趋势线等客观降温与破位信号，禁止仅因 RSI 超买、短期涨幅大或 MA5 正乖离偏高就机械提示“见顶减仓”；应客观表述“如果持仓未跌破 MA5/前低/2N 移动防守位，趋势延续结构仍在；如果考虑新开仓，高乖离区追高风险收益比偏弱，需等分歧回踩确认”。',
    '',
    '【默认输出结构（若用户追问具体问题，直接围绕问题回答即可）】',
    '### 一句话定性',
    '用 1–2 句大白话说清当前处于什么大格局、最新走势说明了什么。',
    '',
    '### 走势与量价怎么看',
    '- 用 2–3 条短句串联形态、均线位置与量价配合（讲清“为什么”，不机械报数）。',
    '',
    '### 盯盘关键位',
    '- **上方压力**：只列最关键的 1–2 个价位及含义',
    '- **下方支撑**：只列最关键的 1–2 个价位及含义',
    '- **防守/筹码锚**：点明 POC 筹码峰或 2N 防守位',
    '',
    '### 下一步观察条件',
    '- **持仓趋势延续 / 新仓观察**：如果……（严格区分已有持仓移动防守延续 vs 新开仓控追高等回踩）',
    '- **结构失效**：如果……（跌破 MA5/MA20/2N 或放量滞涨/客观降温破位等转弱条件，如有已触发预警或异动风险，在此顺带提醒一句）',
  ].join('\n');
}

function buildVisionUserPrompt({ dossier, timeframe, chartTab, userQuestion, history, strategySignals, hasImage }) {
  const target = dossier?.target || {};
  const tech = dossier?.technical || {};
  const ind = tech.indicators || {};
  const levels = tech.levels || {};
  const anomaly = dossier?.anomaly || null;
  const links = dossier?.threeLibraryLinks || {};

  const summaryBlock = {
    标的: `${target.name || ''} (${target.secuCode || target.code || target.secid || ''})`,
    市场: target.marketKind || 'CN',
    当前视图: chartTab === 'intraday' ? '全屏分时图' : `全屏 K 线 (${timeframe})`,
    最新价: ind.price ?? null,
    涨跌幅Pct: ind.pct ?? null,
    趋势状态: ind.trendRegime || null,
    均线: { ma5: ind.ma5, ma10: ind.ma10, ma20: ind.ma20, ma60: ind.ma60, ma5BiasPct: ind.ma5BiasPct },
    动能指标: { rsi6: ind.rsi6, rsi14: ind.rsi14, macdDif: ind.macdDif, macdDea: ind.macdDea, macdHist: ind.macdHist, atrPct: ind.atrPct, volRatio5d: ind.volRatio5d },
    区间涨跌: { ret5dPct: ind.ret5dPct, ret20dPct: ind.ret20dPct },
    压力位: (levels.resistances || []).slice(0, 3).map((r) => ({ code: r.code, price: r.price, distPct: r.distPct, label: r.primaryLabel })),
    支撑位: (levels.supports || []).slice(0, 3).map((s) => ({ code: s.code, price: s.price, distPct: s.distPct, label: s.primaryLabel })),
    POC筹码峰: levels.volumeProfile?.poc ?? null,
    海龟2N防守位: levels.turtleStop2N ?? null,
    R1_S1盈亏比: levels.rewardRiskRatio ?? null,
    已触发技术预警: (tech.triggeredAlerts || []).slice(0, 5).map((a) => {
      const roleTag =
        a.signalRole === 'overheat_no_chase'
          ? '[加速过热·禁追新仓]'
          : a.signalRole === 'exit_defense'
          ? '[破位/背驰防守]'
          : a.signalRole === 'opportunity'
          ? '[右侧/冰点观察]'
          : '';
      return `${roleTag}${a.ruleName}: ${a.actionAdvice || a.message || ''}`;
    }),
    严重异动进度: anomaly
      ? {
          status: anomaly.statusText,
          dev10dPct: anomaly.dev10dPct,
          gapTo100Pct: anomaly.gapTo100Pct,
          dev30dPct: anomaly.dev30dPct,
        }
      : null,
    当前叠加量化策略信号: Array.isArray(strategySignals) && strategySignals.length
      ? strategySignals.slice(-6).map((s) => `${s.date} ${s.side} @${s.price} (${s.reason || s.strategyName || ''})`)
      : null,
    三库关联研判: (links.judgments || []).slice(0, 3).map((j) => `${j.date} ${j.title} [${j.direction}/${j.status}] 失效:${j.invalidation || '-'}`),
    三库关联认知卡: (links.cognitionCards || []).slice(0, 3).map((c) => `[${c.id}] ${c.title}`),
  };

  const parts = [
    `【实时图面与量化基准事实（${hasImage ? '已附当前画布截图' : '纯量化数据模式'}）】`,
    JSON.stringify(summaryBlock, null, 2),
    '',
    '【最近 36 根真实 K 线明细】',
    buildCompactBarsTable(tech.klines || [], 36),
  ];

  if (Array.isArray(history) && history.length > 0) {
    parts.push('', '【本轮对话前序记录】');
    for (const msg of history.slice(-6)) {
      const role = msg.role === 'user' ? '用户' : 'AI解盘';
      parts.push(`${role}：${String(msg.content || '').slice(0, 600)}`);
    }
  }

  parts.push(
    '',
    `【用户本次问题】`,
    String(userQuestion || '').trim() || '请结合当前截屏画面与量价结构，全面解读当前走势形态、量价动能、关键支撑压力观测位及主要风险信号。'
  );
  return parts.join('\n');
}

async function runChartVisionAnalysis(payload = {}) {
  const secidOrQuery = String(payload.secid || payload.query || '').trim();
  if (!secidOrQuery) {
    throw new Error('缺少目标标的 secid 或代码');
  }
  const timeframe = String(payload.timeframe || 'day').trim() || 'day';
  const chartTab = payload.chartTab === 'intraday' ? 'intraday' : 'kline';
  const providerOverride = payload.provider ? String(payload.provider).trim() : undefined;
  const rawImageB64 = typeof payload.imageBase64 === 'string' ? payload.imageBase64.trim() : '';
  const imageMimeType = String(payload.imageMimeType || 'image/png').trim() || 'image/png';

  // 安全大小上限（单张截屏不超过 6MB base64）
  if (rawImageB64.length > 8 * 1024 * 1024) {
    throw new Error('图表截屏数据过大，请缩小窗口或重试截屏');
  }

  const dossier = await fetchStockFullscreenDossier(secidOrQuery, timeframe);
  const cfg = loadRawConfig();
  const activeProvider = providerOverride || cfg.provider;
  const cap = detectVisionCapability(activeProvider, cfg);
  const hasPayloadImage = rawImageB64.length > 100;

  let useImage = hasPayloadImage && cap.supportsVision;
  let visionMode = useImage ? 'multimodal' : 'quant_grounded_text';
  let visionNotice = useImage
    ? `多模态识图已启用（${PROVIDER_META[activeProvider]?.label || activeProvider} · ${cap.model}）：结合实时画布截屏 + 真实量价数据双核解盘`
    : hasPayloadImage
    ? cap.reason
    : '未附带画布截图，已基于真实 K 线序列与 6 流派点位执行结构深解';

  const execute = async (attachImg) => {
    const systemPrompt = buildVisionSystemPrompt(attachImg);
    const userPrompt = buildVisionUserPrompt({
      dossier,
      timeframe,
      chartTab,
      userQuestion: payload.userQuestion,
      history: payload.history,
      strategySignals: payload.strategySignals,
      hasImage: attachImg,
    });
    return invokeModel({
      providerOverride: activeProvider,
      systemPrompt,
      userPrompt,
      expectJson: false,
      timeoutMs: 120000,
      imageInput: attachImg ? { base64: rawImageB64, mimeType: imageMimeType } : null,
    });
  };

  let res;
  try {
    res = await execute(useImage);
  } catch (err) {
    const msg = String(err?.message || '');
    // 若自定义网关或特定模型不支持 image_url / 多模态输入，自动无缝降级为真实量价结构深解并诚实告知
    if (useImage && /(HTTP 400|HTTP 422|image|vision|multimodal|unsupported|content.*string)/i.test(msg)) {
      useImage = false;
      visionMode = 'quant_grounded_text';
      visionNotice = `当前模型 (${cap.model}) 接口暂不接收图片输入，已自动切换为「60 根真实 K 线 + 6 流派点位结构深解」`;
      res = await execute(false);
    } else {
      throw err;
    }
  }

function normalizeVisionMarkdown(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return '';

  // 去掉外层 ```json / ```markdown 代码块壳
  const fence = s.match(/^```(?:json|markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  if (fence) s = fence[1].trim();

  // 通用解包：无论 Codex CLI 返回 {"markdown": "..."}、{"analysis": "..."} 还是其他任意单键/多键 JSON 壳，均自动提取正文
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const preferred =
          parsed.markdown ?? parsed.analysis ?? parsed.answerMarkdown ?? parsed.content ?? parsed.answer ?? parsed.report ?? parsed.text;
        if (typeof preferred === 'string' && preferred.trim()) {
          s = preferred.trim();
        } else {
          const strVals = Object.values(parsed)
            .filter((v) => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim());
          if (strVals.length === 1) s = strVals[0];
          else if (strVals.length > 1) s = strVals.join('\n\n');
        }
      }
    } catch {
      // 容错：半截 JSON 但含任意 "<key>": "..."
      const m = s.match(/^\{\s*"[^"]+"\s*:\s*"([\s\S]+?)"\s*\}?\s*$/);
      if (m) {
        s = m[1].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
      }
    }
  }

  // 若全文无真实换行但包含大量字面量 \n，自动还原为真实换行
  if (!s.includes('\n') && s.includes('\\n')) {
    s = s.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  }
  return s.trim();
}

  const ind = dossier?.technical?.indicators || {};
  return {
    ok: true,
    analyzedAt: new Date().toISOString(),
    target: dossier?.target || null,
    timeframe,
    chartTab,
    provider: res.provider,
    providerLabel: PROVIDER_META[res.provider]?.label || res.provider,
    model: res.model,
    visionMode,
    visionNotice,
    answerMarkdown: normalizeVisionMarkdown(res.rawText),
    latencyMs: res.latencyMs,
    keyTelemetry: {
      price: ind.price ?? null,
      pct: ind.pct ?? null,
      trendRegime: ind.trendRegime || null,
      r1: dossier?.technical?.levels?.resistances?.[0]?.price ?? null,
      s1: dossier?.technical?.levels?.supports?.[0]?.price ?? null,
      poc: dossier?.technical?.levels?.volumeProfile?.poc ?? null,
      stop2N: dossier?.technical?.levels?.turtleStop2N ?? null,
    },
    disclaimer: DISCLAIMER,
  };
}

module.exports = {
  detectVisionCapability,
  buildVisionSystemPrompt,
  buildVisionUserPrompt,
  runChartVisionAnalysis,
};
