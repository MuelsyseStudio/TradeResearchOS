'use strict';

/**
 * Layer 3 · 三路混合检索引擎与 AI 真相编译器（Context Compiler）
 *
 * 路 1：结构化精确路由（Ticker 代码/名称、产业链节点、大盘 Regime、领域 Domain）
 * 路 2：SQLite FTS5 BM25 + 投研同义词表（离线零依赖、毫秒级；Node < 22.13 自动优雅降级为内存词袋检索）
 * 路 3：可选 SQLite 向量语义检索（embeddings_cache；未配置或离线时自动优雅跳过）
 * 后处理：RRF 融合 → 生命周期/证据等级加权 → 1-Hop 图谱真相解析（自动跳转 supersedes/merged_into、自动挂载 CF-NN 冲突矩阵、反证卡与所属 T-xxx 活视图）→ Token 预算打包
 */

const fs = require('node:fs');
const path = require('node:path');
const {parseIntelCutoff, visibleByCutoff} = require('../phase3-intel-bridge.cjs');
const {
  isNativeSqliteAvailable,
  openKbDatabase,
  openReadyKbDatabaseReadOnly,
  extractBodySection,
  toLegacyId,
} = require('./kb-sqlite.cjs');
const { evidenceForText, positiveEvidenceSpan, hash } = require('./kb-evidence.cjs');
const { isUsableCard, readCardVersions, visibleCardRevision } = require('./kb-replay.cjs');
const { parseFrontmatter } = require('./kb-yaml.cjs');
const { extractEntities, tokenizeForFts, expandQuerySynonyms, parseKbLookupId, metricSubject } = require('./kb-taxonomy.cjs');
const { getLocalClockParts } = require('../equity-session-calendar.cjs');

function todayCnDate(now = new Date()) {
  return getLocalClockParts(now, 'CN').dateStr;
}

function resolveAsOfCnDate(asOfDate, now = new Date()) {
  if (typeof asOfDate === 'string' && asOfDate.trim()) return asOfDate.trim();
  if (asOfDate instanceof Date || typeof asOfDate === 'number') return todayCnDate(asOfDate);
  return todayCnDate(now);
}

const JS_EMBED_MODEL_ID = 'srw-js-hash-384-v1';
const JS_EMBED_DIMS = 384;
const JS_HASH_BUCKETS = 4096;
const JS_HASH_MASK = JS_HASH_BUCKETS - 1;

const JS_CONCEPT_BRIDGES = [
  ['__sem_optical__', ['光模块', '光通信', 'cpo', '硅光', '800g', '1.6t', '3.2t', '光芯片', '光引擎', 'eml', 'cw光源', '中际旭创', '新易盛', '天孚通信']],
  ['__sem_ai_compute__', ['算力', 'ai服务器', 'gpu', 'nvda', '英伟达', 'blackwell', 'gb200', 'gb300', 'rubin', 'asic', 'tpu', '智算', '大模型训练', '推理算力', '液冷', '铜缆', '高速互连']],
  ['__sem_semi_equip__', ['半导体', '晶圆', '光刻机', '刻蚀', '薄膜沉积', '探针卡', '晶圆测试', '先进封装', 'cowos', 'hbm', '国产替代', '芯片制造', '强一股份', '北方华创', '中微公司', '中芯国际', '台积电', 'tsm']],
  ['__sem_ai_power__', ['ai电力', '数据中心电力', '变压器', '电网', '配电', '燃气轮机', '核电', 'smr', '储能', '绿电', '特高压', '供电瓶颈', '电力设备']],
  ['__sem_robotics__', ['人形机器人', '具身智能', '灵巧手', '行星滚柱丝杠', '谐波减速器', '空心杯电机', '六维力传感器', 'optimus', '特斯拉机器人']],
  ['__sem_sentiment__', ['情绪周期', '冰点', '高潮', '退潮', '分歧', '一致', '涨停', '连板', '炸板', '封板率', '跌停', '龙头', '断板', '反核', '地天板', '接力', '赚钱效应', '亏钱效应']],
  ['__sem_trend_tech__', ['趋势', '主升', '均线', 'ma5', 'ma20', '乖离', '突破', '放量', '缩量', '换手', '筹码', '支撑', '压力', '背离', '顶背驰', '2n止损', '海龟', '移动止损', '右侧']],
  ['__sem_valuation__', ['估值', '市盈率', 'pe', 'pb', 'ps', 'ev/ebitda', 'dcf', '毛利率', '净利率', 'roe', 'roic', '自由现金流', 'capex', '资本开支', '业绩增速', '营收增速', '利润增速']],
  ['__sem_macro_liq__', ['宏观', '流动性', '央行', '逆回购', 'dr001', 'dr007', '降息', '降准', '国债', '美债', '美联储', 'fed', 'cpi', 'ppi', 'pmi', '社融', '汇率', '美元指数', '关税']],
  ['__sem_etf_flow__', ['etf', '宽基', '沪深300', '中证500', '中证1000', '科创50', '创业板指', '净申购', '净赎回', '份额变化', '成交额', '主力资金', '北向资金', '两融', '融资余额']],
  ['__sem_resources__', ['黄金', '白银', '铜', '铝', '碳酸锂', '稀土', '原油', '煤炭', '有色', '资源品', '涨价', '供给约束', '周期品', '上游']],
  ['__sem_dividend__', ['红利', '高股息', '银行', '公用事业', '水电', '煤炭股息', '防御', '低波', '类债', '工商银行']],
  ['__sem_risk_redline__', ['证伪', '失效', '减持', '解禁', '问询函', '立案', 'st', '商誉减值', '毛利率下滑', '库存积压', '价格战', '拥挤度', '过热', '回撤', '风控']],
  ['__sem_auto_ev__', ['新能源汽车', '电动车', '智能驾驶', '智驾', 'fsd', '激光雷达', '固态电池', '锂电池', '比亚迪', '宁德时代', '特斯拉', 'tsla']],
];

function fnv1a32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

let _jsProjMatrix = null;
function getJsProjMatrix(dims = JS_EMBED_DIMS) {
  if (_jsProjMatrix && _jsProjMatrix.dims === dims) return _jsProjMatrix.data;
  // Deterministic Mulberry32 PRNG + Box-Muller -> (JS_HASH_BUCKETS x dims) Float32Array
  let seed = 20261208 >>> 0;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const scale = 1 / Math.sqrt(dims);
  const data = new Float32Array(JS_HASH_BUCKETS * dims);
  for (let i = 0; i < data.length; i += 2) {
    const u1 = Math.max(1e-7, rand());
    const u2 = rand();
    const r = Math.sqrt(-2 * Math.log(u1)) * scale;
    const theta = 2 * Math.PI * u2;
    data[i] = r * Math.cos(theta);
    if (i + 1 < data.length) data[i + 1] = r * Math.sin(theta);
  }
  _jsProjMatrix = { dims, data };
  return data;
}

/**
 * 零依赖离线纯 JS 语义向量编码器（384 维 L2 归一化 Float32，含中英文投研概念桥接）
 * 在无常驻 GPU Daemon 或单元测试环境下无缝兜底。
 */
function embedTextsJsFallback(texts, { dims = JS_EMBED_DIMS, modelId = JS_EMBED_MODEL_ID } = {}) {
  const t0 = Date.now();
  const list = Array.isArray(texts) ? texts : [];
  const proj = getJsProjMatrix(dims);
  const vectors = new Array(list.length);

  for (let idx = 0; idx < list.length; idx++) {
    const s = String(list[idx] || '').normalize('NFKC').slice(0, 1200).toLowerCase();
    const sparse = new Map();
    const addBucket = (h, weight) => {
      const b = h & JS_HASH_MASK;
      const signed = ((h >>> 12) & 1) === 0 ? weight : -weight;
      sparse.set(b, (sparse.get(b) || 0) + signed);
    };

    if (s) {
      for (const [cid, terms] of JS_CONCEPT_BRIDGES) {
        for (const term of terms) {
          if (s.includes(term)) {
            for (let k = 0; k < 8; k++) addBucket(fnv1a32(`${cid}:${k}`), 2.4);
            break;
          }
        }
      }
      for (const m of s.matchAll(/[a-z0-9][a-z0-9._-]{1,23}/g)) {
        const tok = m[0];
        addBucket(fnv1a32(tok), 1.8);
        if (tok.length === 6 && /^\d{6}$/.test(tok)) addBucket(fnv1a32(`tk:${tok}`), 1.6);
      }
      const zhRuns = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
      for (const run of zhRuns) {
        const capped = run.slice(0, 320);
        for (let i = 0; i < capped.length; i++) {
          if (i + 2 <= capped.length) addBucket(fnv1a32(capped.slice(i, i + 2)), 1.65);
          if (i + 3 <= capped.length) addBucket(fnv1a32(capped.slice(i, i + 3)), 1.25);
        }
      }
    }

    const out = new Float32Array(dims);
    for (const [b, rawVal] of sparse.entries()) {
      if (!rawVal) continue;
      const v = rawVal > 0 ? Math.log1p(rawVal) : -Math.log1p(-rawVal);
      const base = b * dims;
      for (let d = 0; d < dims; d++) out[d] += v * proj[base + d];
    }
    let normSq = 0;
    for (let d = 0; d < dims; d++) normSq += out[d] * out[d];
    if (normSq > 1e-12) {
      const inv = 1 / Math.sqrt(normSq);
      for (let d = 0; d < dims; d++) out[d] *= inv;
    }
    vectors[idx] = out;
  }

  return {
    ok: true,
    modelId,
    dims,
    device: 'cpu',
    backend: 'js_hash',
    count: vectors.length,
    elapsedMs: Date.now() - t0,
    vectors,
  };
}

function decodeEmbedResult(rawResult, expectedCount = null) {
  if (!rawResult) return { vectors: [], dims: 0, modelId: JS_EMBED_MODEL_ID };
  if (Array.isArray(rawResult)) {
    const vectors = rawResult.map((v) => (v instanceof Float32Array ? v : Float32Array.from(v || [])));
    return {
      vectors,
      dims: vectors[0]?.length || 0,
      modelId: JS_EMBED_MODEL_ID,
      device: 'custom',
      backend: 'custom',
    };
  }
  const modelId = String(rawResult.modelId || rawResult.model || JS_EMBED_MODEL_ID);
  const dims = Number(rawResult.dims || 0);
  if (typeof rawResult.vectorsB64 === 'string' && dims > 0) {
    const buf = Buffer.from(rawResult.vectorsB64, 'base64');
    const totalFloats = Math.floor(buf.byteLength / 4);
    const count = expectedCount != null ? Math.min(expectedCount, Math.floor(totalFloats / dims)) : Math.floor(totalFloats / dims);
    const aligned = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + count * dims * 4));
    const vectors = new Array(count);
    for (let i = 0; i < count; i++) {
      vectors[i] = aligned.subarray(i * dims, (i + 1) * dims);
    }
    return {
      vectors,
      dims,
      modelId,
      device: rawResult.device || 'cuda',
      backend: rawResult.backend || 'daemon',
    };
  }
  const rawVecs = Array.isArray(rawResult.vectors) ? rawResult.vectors : [];
  const vectors = rawVecs.map((v) => (v instanceof Float32Array ? v : Float32Array.from(v || [])));
  return {
    vectors,
    dims: dims || vectors[0]?.length || 0,
    modelId,
    device: rawResult.device || 'cpu',
    backend: rawResult.backend || 'custom',
  };
}

let _lastDaemonEmbedMeta = null;

function resolveDefaultPythonSpec() {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'quant_engine', '.venv', 'Scripts', 'python.exe'),
    path.resolve(__dirname, '..', '..', 'quant_engine', '.venv', 'bin', 'python'),
  ];
  for (const exe of candidates) {
    if (fs.existsSync(exe)) {
      return { executable: exe, cwd: path.resolve(__dirname, '..', '..', 'quant_engine') };
    }
  }
  return null;
}

async function resolveActiveLocalEmbedMeta(options = {}) {
  const explicitModel = options.modelId || options.modelName ? String(options.modelId || options.modelName) : null;
  const explicitDims = Number(options.dims) > 0 ? Number(options.dims) : null;
  if (explicitModel && explicitDims) {
    return { modelId: explicitModel, dims: explicitDims, source: 'explicit' };
  }
  const preferDaemon = options.preferDaemon ?? 'if_running';
  if (preferDaemon !== false) {
    try {
      const workerClient = require('../quant-worker-client.cjs');
      const status = typeof workerClient.getWarmWorkerStatus === 'function' ? workerClient.getWarmWorkerStatus() : null;
      const shouldTryDaemon = preferDaemon === true || Boolean(status && status.running);
      if (shouldTryDaemon && typeof workerClient.sendWarmRequest === 'function') {
        if (!explicitModel && _lastDaemonEmbedMeta && _lastDaemonEmbedMeta.dims > 0) {
          return {
            modelId: _lastDaemonEmbedMeta.modelId,
            dims: _lastDaemonEmbedMeta.dims,
            source: 'daemon_cached',
          };
        }
        const pySpec = options.pythonSpec || resolveDefaultPythonSpec();
        if (pySpec) {
          const frame = await workerClient.sendWarmRequest(
            'embed-texts',
            { statusOnly: true },
            {
              executable: pySpec.executable,
              cwd: pySpec.cwd,
              env: process.env,
              timeoutMs: options.timeoutMs || 15000,
            }
          );
          const payload = frame?.data || frame;
          if (payload && payload.ok !== false && Number(payload.dims) > 0 && payload.modelId) {
            return {
              modelId: explicitModel || String(payload.modelId),
              dims: explicitDims || Number(payload.dims),
              source: 'daemon_status',
            };
          }
        }
      }
    } catch {
      // Fall through to offline JS metadata
    }
  }
  return {
    modelId: explicitModel || JS_EMBED_MODEL_ID,
    dims: explicitDims || JS_EMBED_DIMS,
    source: 'js_hash',
  };
}

/**
 * 统一本地语义嵌入入口：
 * - 常驻量化 Daemon 在线（或显式 preferDaemon=true）时优先走 RTX 5090 D CUDA `embed-texts` 算子（BAAI/bge-m3 1024d / hash 384d）；
 * - 不可用或离线单测模式下优雅回退至纯 JS 确定性 384 维语义哈希嵌入器。
 */
async function embedTextsLocal(texts, options = {}) {
  const list = Array.isArray(texts) ? texts : [];
  if (list.length === 0) {
    return { ok: true, modelId: JS_EMBED_MODEL_ID, dims: JS_EMBED_DIMS, device: 'cpu', backend: 'empty', count: 0, elapsedMs: 0, vectors: [] };
  }
  const preferDaemon = options.preferDaemon ?? 'if_running';
  if (preferDaemon !== false) {
    try {
      const workerClient = require('../quant-worker-client.cjs');
      const status = typeof workerClient.getWarmWorkerStatus === 'function' ? workerClient.getWarmWorkerStatus() : null;
      const shouldTryDaemon = preferDaemon === true || Boolean(status && status.running);
      if (shouldTryDaemon && typeof workerClient.sendWarmRequest === 'function') {
        const pySpec = options.pythonSpec || resolveDefaultPythonSpec();
        if (pySpec) {
          const frame = await workerClient.sendWarmRequest(
            'embed-texts',
            {
              texts: list,
              modelName: options.modelName || options.modelId || undefined,
              batchSize: options.batchSize || 256,
              maxVramGb: options.maxVramGb || undefined,
              encoding: 'f32_b64',
            },
            {
              executable: pySpec.executable,
              cwd: pySpec.cwd,
              env: process.env,
              timeoutMs: options.timeoutMs || 30000,
            }
          );
          const payload = frame?.data || frame;
          if (payload && payload.ok !== false && (payload.vectorsB64 || payload.vectors)) {
            const decoded = decodeEmbedResult(payload, list.length);
            if (decoded.vectors.length === list.length && decoded.dims > 0) {
              _lastDaemonEmbedMeta = {
                modelId: decoded.modelId,
                dims: decoded.dims,
                device: decoded.device,
                backend: decoded.backend,
              };
              return {
                ok: true,
                modelId: decoded.modelId,
                dims: decoded.dims,
                device: decoded.device,
                backend: decoded.backend,
                count: decoded.vectors.length,
                elapsedMs: payload.elapsedMs ?? 0,
                vectors: decoded.vectors,
              };
            }
          }
        }
      }
    } catch {
      // Graceful fallback to offline JS embedder
    }
  }
  return embedTextsJsFallback(list, { dims: options.dims || JS_EMBED_DIMS, modelId: options.modelId || JS_EMBED_MODEL_ID });
}

function readAlignedFloat32Vector(buf) {
  if (!buf || !buf.byteLength || buf.byteLength % 4 !== 0) return null;
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  }
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(copy);
}

function buildCardEmbeddingText(card) {
  return [
    card.id || '',
    card.title || '',
    card.sub_kind || '',
    String(card.core_summary || '').slice(0, 600),
    String(card.invalidation_text || '').slice(0, 300),
  ]
    .filter(Boolean)
    .join('\n');
}

function openKbDatabaseForRead(kbDir) {
  const ro = openReadyKbDatabaseReadOnly(kbDir);
  return { ...ro, readOnly: true };
}

/**
 * 按 cards.file_sha256 + (embedding_model_id, embedding_dims, blob byteLength/4) 增量填充/迁移 embeddings_cache：
 * - 未变更且模型/维度一致的卡片 0 次重算、0 次写盘；
 * - 当在 384 维 hash 与 1024 维 BAAI/bge-m3 等模型之间切换时，自动探测 sync_meta 与 blob 维度差异，
 *   失效旧维度向量并重填全表，彻底杜绝维度失配；
 * - 异步嵌入推理期间（await effectiveEmbedFn）不持有任何 SQLite 写事务或数据库句柄，零阻塞并发读检索。
 */
async function ensureKbEmbeddings(kbDir, embedFn = null, options = {}) {
  const t0 = Date.now();
  if (!isNativeSqliteAvailable()) {
    return { ok: false, skipped: true, reason: 'sqlite_unavailable', embeddedCount: 0, skippedCount: 0, totalCount: 0, elapsedMs: 0 };
  }
  const hasCustomEmbedFn = typeof embedFn === 'function';
  const effectiveEmbedFn = hasCustomEmbedFn ? embedFn : (texts) => embedTextsLocal(texts, options);
  const batchSize = Math.max(16, Math.min(Number(options.batchSize) || 512, 1024));
  let targetModelId = options.modelId || options.modelName ? String(options.modelId || options.modelName) : null;
  let targetDims = Number(options.dims) > 0 ? Number(options.dims) : 0;
  const forceRecompute = Boolean(options.force);

  if (!hasCustomEmbedFn && (!targetModelId || !targetDims)) {
    const activeMeta = await resolveActiveLocalEmbedMeta(options);
    if (!targetModelId && activeMeta.modelId) targetModelId = activeMeta.modelId;
    if (!targetDims && activeMeta.dims > 0) targetDims = activeMeta.dims;
  }

  let cards = [];
  let prevMetaModelId = null;
  let prevMetaDims = 0;
  let cachedRows = [];
  {
    const { db: readDb, reason } = openKbDatabaseForRead(kbDir);
    if (!readDb) return { ok: false, skipped: true, reason: reason || 'index_not_ready', embeddedCount: 0,
      skippedCount: 0, totalCount: 0, elapsedMs: Date.now() - t0 };
    try {
      cards = readDb
        .prepare(
          `SELECT id, kind, sub_kind, title, status, file_sha256, core_summary, invalidation_text
           FROM cards
           WHERE status NOT IN ('revoked')`
        )
        .all();

      if (cards.length === 0) {
        return { ok: true, embeddedCount: 0, skippedCount: 0, totalCount: 0, modelId: targetModelId, dims: targetDims || 0, elapsedMs: Date.now() - t0 };
      }

      const metaRows = readDb
        .prepare(`SELECT key, value FROM sync_meta WHERE key IN ('embedding_model_id', 'embedding_dims')`)
        .all();
      const syncMeta = new Map(metaRows.map((r) => [r.key, r.value]));
      prevMetaModelId = syncMeta.get('embedding_model_id') || null;
      prevMetaDims = Number(syncMeta.get('embedding_dims') || 0) || 0;

      cachedRows = readDb
        .prepare('SELECT card_id, model_id, content_hash, dims, length(vector_blob) AS blob_bytes FROM embeddings_cache')
        .all();
    } finally {
      readDb.close();
    }
  }

  const cachedById = new Map(cachedRows.map((r) => [r.card_id, r]));
  const expectedModelId = targetModelId || prevMetaModelId || cachedRows[0]?.model_id || null;
  const expectedDims = targetDims || prevMetaDims || Number(cachedRows[0]?.dims || 0) || 0;
  const metaMismatch =
    (targetModelId && prevMetaModelId && targetModelId !== prevMetaModelId) ||
    (targetDims > 0 && prevMetaDims > 0 && targetDims !== prevMetaDims);

  const staleCards = [];
  const staleIdSet = new Set();
  for (const card of cards) {
    const existing = cachedById.get(card.id);
    const rowDims = existing ? Number(existing.dims || 0) : 0;
    const blobFloats = existing ? Number(existing.blob_bytes || 0) / 4 : 0;
    const blobValid = existing && rowDims > 0 && blobFloats === rowDims;
    const hashMatches = existing && existing.content_hash === card.file_sha256;
    const modelMatches = !expectedModelId || (existing && existing.model_id === expectedModelId);
    const dimsMatches = !expectedDims || (existing && rowDims === expectedDims);
    if (forceRecompute || metaMismatch || !existing || !blobValid || !hashMatches || !modelMatches || !dimsMatches) {
      staleCards.push(card);
      staleIdSet.add(card.id);
    }
  }

  if (staleCards.length === 0) {
    const sample = cachedRows[0] || null;
    const finalModelId = expectedModelId || sample?.model_id || null;
    const finalDims = expectedDims || Number(sample?.dims || 0) || 0;
    if (finalModelId && finalDims > 0 && (prevMetaModelId !== finalModelId || prevMetaDims !== finalDims)) {
      const { db: metaDb } = openKbDatabase(kbDir);
      try {
        const upsertMetaStmt = metaDb.prepare(`
          INSERT INTO sync_meta (key, value)
          VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `);
        metaDb.exec('BEGIN IMMEDIATE');
        try {
          upsertMetaStmt.run('embedding_model_id', String(finalModelId));
          upsertMetaStmt.run('embedding_dims', String(finalDims));
          metaDb.exec('COMMIT');
        } catch {
          try { metaDb.exec('ROLLBACK'); } catch {}
        }
      } finally {
        metaDb.close();
      }
    }
    return {
      ok: true,
      embeddedCount: 0,
      skippedCount: cards.length,
      totalCount: cards.length,
      modelId: finalModelId,
      dims: finalDims,
      dimensionMigrated: false,
      elapsedMs: Date.now() - t0,
    };
  }

  let embeddedCount = 0;
  let resolvedModelId = targetModelId;
  let resolvedDims = targetDims;
  let resolvedBackend = null;
  let dimensionMigrated = Boolean(metaMismatch);
  let checkedRuntimeMigration = false;
  const nowIso = new Date().toISOString();

  for (let i = 0; i < staleCards.length; i += batchSize) {
    const slice = staleCards.slice(i, i + batchSize);
    const texts = slice.map(buildCardEmbeddingText);
    // Async embedding computation happens with ZERO open SQLite handles or transactions
    const rawRes = await effectiveEmbedFn(texts);
    const decoded = decodeEmbedResult(rawRes, slice.length);
    if (decoded.vectors.length !== slice.length || decoded.dims <= 0) {
      throw new Error(`嵌入返回向量数量不匹配（期望 ${slice.length}，实际 ${decoded.vectors.length}）`);
    }
    resolvedModelId = targetModelId || decoded.modelId;
    resolvedDims = decoded.dims;
    resolvedBackend = decoded.backend;

    // If runtime embedFn returned a different model/dimension than previously cached rows,
    // enqueue any remaining mismatched cards so embeddings_cache stays 100% dimension-uniform!
    if (!checkedRuntimeMigration) {
      checkedRuntimeMigration = true;
      if ((prevMetaDims > 0 && prevMetaDims !== resolvedDims) || (prevMetaModelId && prevMetaModelId !== resolvedModelId)) {
        dimensionMigrated = true;
      }
      for (const card of cards) {
        if (staleIdSet.has(card.id)) continue;
        const existing = cachedById.get(card.id);
        const rowDims = existing ? Number(existing.dims || 0) : 0;
        const blobFloats = existing ? Number(existing.blob_bytes || 0) / 4 : 0;
        if (!existing || existing.model_id !== resolvedModelId || rowDims !== resolvedDims || blobFloats !== resolvedDims) {
          staleCards.push(card);
          staleIdSet.add(card.id);
          dimensionMigrated = true;
        }
      }
    }

    const isLastBatch = i + batchSize >= staleCards.length;
    const { db: writeDb } = openKbDatabase(kbDir);
    try {
      const upsertStmt = writeDb.prepare(`
        INSERT INTO embeddings_cache (card_id, model_id, content_hash, dims, vector_blob, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(card_id) DO UPDATE SET
          model_id = excluded.model_id,
          content_hash = excluded.content_hash,
          dims = excluded.dims,
          vector_blob = excluded.vector_blob,
          updated_at = excluded.updated_at
      `);
      const upsertMetaStmt = isLastBatch
        ? writeDb.prepare(`
            INSERT INTO sync_meta (key, value)
            VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `)
        : null;

      writeDb.exec('BEGIN IMMEDIATE');
      try {
        for (let j = 0; j < slice.length; j++) {
          const card = slice[j];
          const vec = decoded.vectors[j];
          const blob = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
          upsertStmt.run(card.id, resolvedModelId, card.file_sha256, decoded.dims, blob, nowIso);
          embeddedCount += 1;
        }
        if (isLastBatch && resolvedModelId && resolvedDims > 0) {
          writeDb
            .prepare('DELETE FROM embeddings_cache WHERE dims != ? OR model_id != ? OR length(vector_blob) != ?')
            .run(resolvedDims, resolvedModelId, resolvedDims * 4);
          upsertMetaStmt.run('embedding_model_id', String(resolvedModelId));
          upsertMetaStmt.run('embedding_dims', String(resolvedDims));
        }
        writeDb.exec('COMMIT');
      } catch (err) {
        try { writeDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
    } finally {
      writeDb.close();
    }
  }

  return {
    ok: true,
    embeddedCount,
    skippedCount: Math.max(0, cards.length - embeddedCount),
    totalCount: cards.length,
    modelId: resolvedModelId,
    dims: resolvedDims,
    backend: resolvedBackend,
    dimensionMigrated,
    elapsedMs: Date.now() - t0,
  };
}

function safeFtsTokens(text) {
  const raw = tokenizeForFts(text)
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9\u4e00-\u9fa5]/g, ''))
    .filter((t) => t.length >= 2);
  return [...new Set(raw)].slice(0, 36);
}

const fieldWeights = {
  primary:{ card_id:0, title_tokens:4, body_tokens:1, entity_tokens:3 },
  aliases:{ card_id:0, title_tokens:3, body_tokens:1, entity_tokens:2 },
};
function ftsWeights(db, mode = 'primary') {
  const weights = fieldWeights[mode];
  const cols = db.prepare('PRAGMA table_info(cards_fts)').all();
  if (cols.length !== 4 || cols.some(c => !Object.hasOwn(weights,c.name))) {
    throw new Error('cards_fts 列定义已改变，须重审 BM25 权重');
  }
  return cols.map(c => weights[c.name]).join(', ');
}

// These caches contain source-derived data only. Query, scope, time and
// eligibility are evaluated afresh; no search result or permission is cached.
const sourceFiles = new Map();
const evidenceByHash = new Map();
function cache(map, key, value) {
  if (!map.has(key) && map.size >= 768) map.delete(map.keys().next().value);
  map.set(key,value);
  return value;
}
function readSource(file) {
  const st = fs.statSync(file, { bigint:true, throwIfNoEntry:false });
  if (!st?.isFile()) return null;
  const mark = [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/');
  const known = sourceFiles.get(file);
  if (known?.mark === mark) return known;
  const raw = fs.readFileSync(file,'utf8');
  return cache(sourceFiles, file, { mark, raw, revision:hash(raw) });
}

const questionWords = new Set(['什么','怎么','多少','哪些','是否','为何','能否','可否','还是','对应','哪张',
  '哪条','哪个','哪次','引用','方法卡','方法','认知卡','认知','证明','真实','直接','当前','仅凭','口径']);
function queryTerms(query) {
  const tokens = safeFtsTokens(query);
  // Keep lower-information tokens as recall hints, not as exclusive filters.
  return [...tokens.filter(t => !questionWords.has(t)), ...tokens.filter(t => questionWords.has(t))];
}

function preparePassageQuery(query) {
  const q = parseKbLookupId(query) ? '' : String(query || '').trim().toLowerCase();
  return { q, terms:q ? queryTerms(q) : [] };
}

function qualifiedMatches(items,query,kbDir) {
  const subject = metricSubject(query);
  if (!subject) return items;
  const qualified = items.filter(({card}) => {
    if (card.title.includes(subject) || card.core_summary?.includes(subject)) return true;
    if (card.raw) return card.raw.includes(subject);
    const file = path.resolve(kbDir,card.file_path);
    return file.startsWith(path.resolve(kbDir,'cards')+path.sep) && readSource(file)?.raw.includes(subject);
  });
  return qualified.length ? qualified : items;
}

function bestSpan(spans, {q,terms}, cutoff) {
  const change = /增订|修订|新增|更新|校准|补充|修正|更正|勘误|加入|新型号|哪次|发布|升级|降级/.test(q);
  const origin = /原文|来源|出处|独立|讲话|转载|首发|引自/.test(q);
  const negative = /反例|反证|证伪|失效|边界|不适用|限制|何时|空转|什么情况|异常|何种条件/.test(q);
  let best = null;
  let top = -Infinity;
  for (const span of spans) {
    if (cutoff && span.amendment?.date && !visibleByCutoff(cutoff, span.amendment.date)) continue;
    const text = span.text.toLowerCase();
    const core = /核心论断|事实与要点|客观事实|冲突点/.test(span.section);
    const amendment = span.amendment || /增订|校准记录|修订/.test(span.section);
    let score = core ? 0.75 : 0;
    if (q) {
      if (text.includes(q)) score += 10000;
      let hits = 0;
      for (const term of terms) {
        if (!text.includes(term)) continue;
        hits++;
        score += questionWords.has(term) ? 0.2 : Math.min(4,term.length);
      }
      if (hits && change && amendment) score += 5;
      if (hits && origin && /来源|出处/.test(span.section)) score += 4;
      if (hits && negative && span.claimType === 'counterevidence') score += 6;
      if (hits && /\d/.test(text) && /多少|数量|份额|数字|年份|单位|数据|时间|日期/.test(q)) score += 1;
      if (hits && span.amendment?.date) score += 0.4;
      if (hits && /^[-* ]*\**附注-HLG/.test(span.text)) score -= 1;
    }
    if (score > top || (q && score === top && span.amendment?.date && best?.amendment?.date &&
        span.amendment.date > best.amendment.date)) { best = span; top = score; }
  }
  return best;
}

function companionSpan(spans, first, prepared, cutoff) {
  if (!prepared.q) return null;
  const available = spans.filter(s => s.id !== first.id && s.line !== first.line && s.text !== first.text &&
    (!cutoff || !s.amendment?.date || visibleByCutoff(cutoff, s.amendment.date)));
  const core = s => /核心论断|事实与要点|客观事实|冲突点/.test(s.section);
  const topical = s => prepared.terms.some(t => !questionWords.has(t) && s.text.toLowerCase().includes(t));
  // A provenance field alone cannot show the underlying claim. Conversely an
  // update needs its base claim, and an old claim needs its applicable update.
  let pool;
  if (first.claimType === 'metadata') pool = available.filter(topical);
  else if (!core(first)) pool = available.filter(core);
  else pool = available.filter(s => (s.amendment || /来源|增订|修订/.test(s.section)) && topical(s));
  if (!pool.length) pool = available.filter(s => core(s) && topical(s));
  return bestSpan(pool,prepared,cutoff);
}

function metadataSpan(raw, revision, cardId, query) {
  // Provenance and revision questions need a dated primary field. A matching
  // date in the narrative (e.g. a guidance horizon) is not the publication date.
  const timing = /(?:当时|当日|时点|回放|可知|可见|可否引用|何时入库|哪天入库)|(?:\d+月\d+日|截至|截止).*(?:引用|看到|使用|知道|存在)/.test(query);
  const grading = /评级|升到|等级|最高级|证据级别|升为/.test(query);
  if (!timing && !grading && !(cardId.startsWith('CF:') && /哪张|引用|卡号|关联|哪些卡/.test(query))) return null;
  if (/增订|修订|改动|更新.*内容/.test(query)) return null;
  const fields = timing ? (/形成|入库|首次|首发|初次/.test(query) ?
    ['ingested_at','created_at','publish_date','updated_at'] : ['updated_at','ingested_at','created_at','publish_date']) :
    grading ? ['legacy_grade','primary_grade'] : ['title'];
  return sourceField(raw,revision,cardId,fields);
}

function sourceField(raw, revision, cardId, fields) {
  const header = raw.split(/\r?\n---(?:\r?\n|$)/,1)[0];
  for (const field of fields) {
    const match = new RegExp('^'+field+':[ \\t]*[^\\r\\n]+','m').exec(header);
    if (!match || /:\s*(?:null|""|~)\s*$/.test(match[0])) continue;
    const start = match.index;
    return { id:'sp:'+revision.slice(0,24)+':'+start, text:match[0], section:'卡片字段 ' + field,
      line:raw.slice(0,start).split('\n').length, start, end:start+match[0].length, card:cardId,
      source:'卡片原件',revision, claimType:'metadata', amendment:null };
  }
  return null;
}

// Keep literal scalar text in the compact heading and retain the original
// offsets. A normalized/escaped value with no exact source range gets no receipt.
function scalarSpan(field,value) {
  if (!field || typeof value !== 'string' || !value) return null;
  const at = field.text.indexOf(value,field.text.indexOf(':')+1);
  if (at < 0) return null;
  const start = field.start + at;
  return { ...field, id:'sp:'+field.revision.slice(0,24)+':'+start,
    text:value,textHash:hash(value),start,end:start+value.length };
}

function conditionSpan(raw,revision,cardId,value,label) {
  if (!value || /[\r\n]/.test(value)) return null;
  const start = raw.lastIndexOf(value);
  if (start < 0) return null;
  return {id:'sp:'+revision.slice(0,24)+':'+start,text:value,section:label,textHash:hash(value),
    line:raw.slice(0,start).split('\n').length,start,end:start+value.length,card:cardId,
    source:'卡片原件',revision,claimType:'boundary'};
}

function sourceEvidence(kbDir, card, query, cutoff) {
  let source = card.raw ? { raw:card.raw, revision:card.file_sha256 } : null;
  if (!source) {
    const name = path.resolve(kbDir, card.file_path);
    if (name.startsWith(path.resolve(kbDir, 'cards') + path.sep)) source = readSource(name);
    if (!source) return { evidenceError:'source_missing' };
    if (source.revision !== card.file_sha256) return { evidenceError:'stale_index' };
  }
  const { raw, revision } = source;
  let data = evidenceByHash.get(revision);
  if (!data) {
    const {frontmatter:fm,body} = parseFrontmatter(raw);
    const {spans, sourceVersion} = evidenceForText(raw);
    const preconditions = extractBodySection(body, /^## (?:适用条件|适用前提)/) ||
      (fm.hlg_rationale?.preconditions || []).toString();
    const fields = new Map();
    for (const key of ['event_date','publish_date','ingested_at','created_at','updated_at','title','sources_raw','legacy_grade']) {
      const field = fm[key] && sourceField(raw,revision,card.id,[key]);
      if (field) fields.set(key,{...field,textHash:hash(field.text)});
    }
    const conditions = [conditionSpan(raw,revision,card.id,preconditions,'适用前提'),
      conditionSpan(raw,revision,card.id,card.invalidation_text,'失效或更新条件')].filter(Boolean);
    const heading = scalarSpan(fields.get('title'),fm.title);
    const date = scalarSpan(fields.get('updated_at'),fm.updated_at) ||
      scalarSpan(fields.get('created_at'),fm.created_at);
    const conflictText = card.kind === 'conflict' ? raw : null;
    data = cache(evidenceByHash, revision, { fm,spans,sourceVersion,preconditions,fields,conditions,heading,date,conflictText });
  }
  const {fm,spans,sourceVersion,preconditions} = data;
  if (fm.id !== card.id) return { evidenceError: 'identity_mismatch' };
  if (cutoff && !visibleCardRevision(cutoff,fm,card.version)) return { evidenceError: 'unknown_revision' };
  const prepared = query || { q:'',terms:[] };
  const hit = metadataSpan(raw,revision,card.id,prepared.q) || bestSpan(spans,prepared,cutoff);
  if (!hit) return { evidenceError: 'no_visible_span' };
  const companion = card.kind === 'conflict' ? null : companionSpan(spans,hit,prepared,cutoff);
  const {heading,date} = data;
  const identity = prepared.q && heading && heading.line !== hit.line &&
    prepared.terms.some(t=>!questionWords.has(t) && heading.text.toLowerCase().includes(t));
  const stamped = prepared.q && date && date.text === card.updated_at && date.line !== hit.line &&
    (!cutoff || visibleByCutoff(cutoff,date.text));
  const chronology = [];
  if (prepared.q && (hit.claimType === 'metadata' && /_at|_date/.test(hit.section) ||
      /时间|日期|当时|何时|当日|哪天|截至|截止|回放|发布|入库|可知|可见|更新|归档|修订|新增|增订|来源|第一次|首发|首次|改动|失效|有效期|原始|\d月\d/.test(prepared.q))) {
    for (const key of ['event_date','publish_date','ingested_at','created_at','updated_at']) {
      if (!fm[key] || (cutoff && !visibleByCutoff(cutoff,fm[key]))) continue;
      const field = data.fields.get(key);
      if (field && field.id !== hit.id && (!stamped || field.line !== date.line)) chronology.push({...field});
    }
  }
  const provenance = [];
  if (/来源|首发|转载|评级|出处|材料|证据|独立|转述|采信|依据|多次|原文|能否|证明|只凭|仅凭/.test(prepared.q)) {
    for (const key of ['sources_raw','legacy_grade']) {
      const field = data.fields.get(key);
      if (field && field.id !== hit.id) provenance.push({...field});
    }
  }
  // Multiple dated revisions can disagree. Keep the most recent visible
  // alternative with a substantive lexical match, not a second fragment
  // from the same bullet or another card's amendment.
  const already = [hit.amendment?.id,companion?.amendment?.id].filter(Boolean);
  const updates = identity ? spans.filter(s=>s.amendment && !already.includes(s.amendment.id) &&
    s.line !== hit.line && s.line !== companion?.line &&
    (!cutoff || !s.amendment.date || visibleByCutoff(cutoff,s.amendment.date))) : [];
  const dated = updates.filter(s=>s.amendment.date &&
    prepared.terms.some(t=>!questionWords.has(t) && s.text.toLowerCase().includes(t)));
  const latest = dated.map(s=>s.amendment.date).sort().at(-1);
  const update = bestSpan(latest ? dated.filter(s=>s.amendment.date === latest) :
    already.length ? [] : updates,prepared,cutoff);
  return { revision, evidenceSpan:{...structuredClone(hit),textHash:hash(hit.text)},
    ...(prepared.q && card.kind !== 'conflict' && data.conditions.length && { conditionSpans:data.conditions.map(s=>({...s})) }),
    ...(identity && { identitySpan:{...heading} }),
    ...(stamped && card.kind !== 'conflict' && { revisionDateSpan:{...date} }),
    ...(update && { updateSpan:{...structuredClone(update),textHash:hash(update.text)} }),
    ...(chronology.length && { chronology }),
    ...(provenance.length && { provenance }),
    ...(companion && { secondaryEvidenceSpan:{ ...structuredClone(companion), textHash:hash(companion.text) } }),
    sourceVersion:structuredClone(sourceVersion), preconditions,
    exactPassage:Boolean(prepared.q && hit.text.toLowerCase().includes(prepared.q)) };
}

function isInactive(status) {
  return ['revoked','superseded','archived','dormant_archived','tombstone'].includes(status);
}

function historicalContrast(card,query) {
  if (card.status !== 'archived' || !query.q) return false;
  const title = String(card.title || '').toLowerCase();
  const anchors = query.terms.filter(t=>!questionWords.has(t) && title.includes(t));
  return anchors.length >= 2 || anchors.some(t=>t.length >= 4);
}

function lookupWarning(card, out, canSee) {
  if (!isInactive(card.status)) return {};
  const dest = out.find(e => ['merged_into','superseded_by'].includes(e.edge_type) && canSee(e.target_id));
  return { tombstone: true, replacementId: dest?.target_id || null,
    warning: '⚠️' + card.status + '，仅显示历史记录，禁止作为当前依据' +
      (dest ? '，替代卡 ' + dest.target_id : '') };
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

// The no-index path uses the same token fields and length-normalized BM25
// as SQLite. During replay only visible versions contribute frequencies.
function memoryTerms(fm,body) {
  const fields = {
    title_tokens:[fm.id,String(fm.id).replace(/[:-]/g,''),toLegacyId(fm.id,fm.num),fm.title].join(' '),
    body_tokens:body,
    entity_tokens:(fm.tickers || []).flatMap(t=>[t.code,t.name || '']).join(' '),
  };
  let length = 0;
  const counts = new Map();
  for (const [field,text] of Object.entries(fields)) {
    for (const term of tokenizeForFts(text).split(/\s+/)) {
      if (!term) continue;
      length++;
      const freq = counts.get(term) || { primary:0, aliases:0 };
      freq.primary += fieldWeights.primary[field];
      freq.aliases += fieldWeights.aliases[field];
      counts.set(term,freq);
    }
  }
  return { length,counts };
}

function memoryRanks(corpus,pool,tokens,mode) {
  if (!tokens.length || !pool.length) return new Map();
  const average = corpus.reduce((n,c)=>n+c.terms.length,0) / corpus.length || 1;
  const weights = tokens.map(t=>{
    const df = corpus.reduce((n,c)=>n+Number(c.terms.counts.has(t)),0);
    return [t,Math.max(1e-6,Math.log((corpus.length-df+0.5)/(df+0.5)))];
  });
  const scores = [];
  for (const {id,terms} of pool) {
    const k = 1.2 * (0.25+0.75*terms.length/average);
    let score = 0;
    for (const [t,w] of weights) {
      const tf = terms.counts.get(t)?.[mode];
      if (tf) score += w*tf*2.2/(tf+k);
    }
    if (score) scores.push({id,score});
  }
  scores.sort((a,b)=>b.score-a.score || (a.id < b.id ? -1 : 1));
  return new Map(scores.map(({id},i)=>[id,46/(46+i)]));
}

/**
 * Node < 22.13 无原生 SQLite 时的内存降级混合检索（保持输出结构 100% 一致）
 */
function hybridSearchMemoryFallback(kbDir, options) {
  const {
    query = '',
    kinds = ['methodology', 'cognition'],
    ticker = '',
    regime = '',
    domain = '',
    chainNode = '',
    limit = 15,
    includeInactive = false,
    asOfDate: rawAsOfDate = null,
    now = new Date(),
  } = options;
  const asOfDate = resolveAsOfCnDate(rawAsOfDate, now);
  const t0 = Date.now();
  const cutoff = parseIntelCutoff(options.replayCutoff);
  const lookup = parseKbLookupId(query);
  const passage = preparePassageQuery(query);
  const kindSet = new Set(Array.isArray(kinds) ? kinds : [kinds]);
  if (!options.kinds && lookup?.startsWith('CF:')) kindSet.add('conflict');

  const cardDirs = [
    { kind: 'methodology', dir: path.join(kbDir, 'cards', 'methodology') },
    { kind: 'cognition', dir: path.join(kbDir, 'cards', 'cognition') },
    { kind: 'conflict', dir: path.join(kbDir, 'cards', 'conflicts') },
  ];

  const allCards = new Map();
  const versions = options.versions || new Map();
  const versionGaps = new Set();
  function addCard(kind, source, version) {
    if (!source) return;
    if (!source.card) {
      const {raw,revision} = source;
      const { frontmatter: fm, body } = parseFrontmatter(raw);
      const id = String(fm.id || '');
      if (!id) return;
      const src = {kind};
      const coreSummary =
        src.kind === 'methodology'
          ? extractBodySection(body, /^## 核心论断/)
          : src.kind === 'cognition'
          ? extractBodySection(body, /^## (?:事实与要点|客观事实)/)
          : extractBodySection(body, /^## 冲突点/);
      const invalidationText =
        src.kind === 'methodology'
          ? extractBodySection(body, /^## 失效信号/)
          : src.kind === 'cognition'
          ? extractBodySection(body, /^## 失效与更新条件/)
          : extractBodySection(body, /^## 折中思路/);
      source.card = {
        id, file_sha256:revision,
        kind: src.kind,
        num: Number(fm.num || 0),
        sub_kind: String(fm.card_kind || fm.claim_type || src.kind),
        title: String(fm.title || ''),
        status: String(fm.status || 'active'),
        primary_grade: fm.primary_grade || null,
        legacy_score: fm.legacy_credibility?.score ?? null,
        verification_tier: fm.epistemic?.verification_tier || null,
        independent_chains: Number(fm.epistemic?.independent_chains || 0),
        updated_at: fm.updated_at || fm.created_at || '',
        valid_until: fm.valid_until || null,
        core_summary: coreSummary,
        invalidation_text: invalidationText,
        fm, raw,
        terms:memoryTerms(fm,body),
      };
    }
    const card = source.card;
    const {id, fm} = card;
    if (!version && versions.has(id)) return;
    if (options.replayCutoff && !visibleCardRevision(cutoff,fm,version)) {
      if (visibleByCutoff(cutoff, fm.ingested_at, fm.publish_date, fm.created_at)) versionGaps.add(id);
      return;
    }
    allCards.set(id,version ? { ...card, version } : card);
  }
  for (const src of cardDirs) {
    if (!fs.existsSync(src.dir)) continue;
    for (const f of fs.readdirSync(src.dir).filter((x) => x.endsWith('.md')).sort()) {
      addCard(src.kind, readSource(path.join(src.dir, f)));
    }
  }
  for (const [id, version] of versions) {
    if (version?.deleted) continue;
    if (!version?.content) { versionGaps.add(id); continue; }
    const kind = { M: 'methodology', C: 'cognition', CF: 'conflict' }[id.split(':')[0]];
    if (kind) addCard(kind, {raw:version.content,revision:version.sha256 || hash(version.content)}, version);
  }

  const detectedEntities = extractEntities(`${ticker} ${query}`);
  const { matchedTerms, expandedPeers } = expandQuerySynonyms(query);
  const primaryTokens = passage.terms;
  const synonymTokens = safeFtsTokens(expandedPeers.join(' ')).filter((t) => !primaryTokens.includes(t));

  const pool = [...allCards.values()].filter(c => kindSet.has(c.kind) &&
    (lookup ? c.id === lookup : includeInactive || !isInactive(c.status) ||
      (options.allowHistoricalContrast && historicalContrast(c,passage))));
  const corpus = [...allCards.values()];
  const primaryRanks = memoryRanks(corpus,pool,primaryTokens,'primary');
  const aliasRanks = memoryRanks(corpus,pool,synonymTokens.slice(0,24),'aliases');
  const scored = [];
  for (const card of pool) {
    let score = lookup ? 100 : 0;
    const reasons = lookup ? ['类型化卡号精确命中'] : [];
    const inactive = lookupWarning(card, (card.fm.relations || []).map(e => ({
      edge_type: e.type, target_id: e.target })), id => allCards.has(id));
    const warnings = inactive.warning ? [inactive.warning] : [];

    for (const ent of detectedEntities) {
      if ((card.fm.tickers || []).some((t) => String(t.code || '').toUpperCase() === ent.code)) {
        score += 3.0;
        reasons.push(`实体精确命中:${ent.name}(${ent.code})`);
      }
    }
    if (regime && (card.fm.regimes || []).includes(regime)) {
      score += 1.5;
      reasons.push(`市场态路由:${regime}`);
    }
    if (domain && (card.fm.domains || []).includes(domain)) {
      score += 1.3;
      reasons.push(`领域路由:${domain}`);
    }
    if (chainNode && (card.fm.chain_nodes || []).some((cn) => String(cn).startsWith(chainNode))) {
      score += 1.8;
      reasons.push(`产业链节点:${chainNode}`);
    }

    const primaryHits = primaryRanks.get(card.id);
    if (primaryHits > 0) {
      score += 1.6 * primaryHits;
      reasons.push('内存词元命中(降级模式)');
    }

    const synHits = aliasRanks.get(card.id);
    if (synHits > 0) {
      score += synHits * 0.9;
      reasons.push(`同义词扩展(${matchedTerms.slice(0, 3).join('/')})`);
    }

    if (score <= 0) continue;

    if (card.kind === 'cognition') {
      score *= ({A:1.15,B:1.05,C:0.92})[card.primary_grade] || 1;
      if (card.status === 'partially_falsified') score *= 0.78;
      if (card.valid_until && card.valid_until < asOfDate) score *= 0.85;
      if (card.status === 'partially_falsified') warnings.push('⚠️部分证伪');
      if (card.valid_until && card.valid_until < asOfDate) warnings.push(`⏰已过建议复核期(valid_until=${card.valid_until})`);
    } else if (card.kind === 'methodology' && card.legacy_score >= 0.7) score *= 1.15;
    scored.push({ card, score, reasons, warnings, inactive });
  }

  scored.sort((a, b) => b.score - a.score);
  const ranked = qualifiedMatches(scored,query,kbDir).slice(0, limit);
  const relations = new Map();
  for (const card of allCards.values()) {
    for (const edge of card.fm.relations || []) {
      if (!edge?.target || !edge.type) continue;
      for (const [from, to, reverse] of [[card.id, edge.target, false], [edge.target, card.id, true]]) {
        if (!relations.has(from)) relations.set(from, []);
        relations.get(from).push({ id: to, type: edge.type, reverse });
      }
    }
  }
  const conflicts = new Map(), refuters = new Map();
  for (const item of ranked) {
    item.requiredConflictIds = [];
    item.requiredRefuterIds = [];
    for (const { id, type, reverse } of relations.get(item.card.id) || []) {
      const target = allCards.get(id);
      if (type === 'conflicts_with' && id.startsWith('CF:')) {
        item.requiredConflictIds.push(id);
        if (target) conflicts.set(id, target);
      }
      if (type === (reverse ? 'partially_falsifies' : 'partially_falsified_by')) {
        item.requiredRefuterIds.push(id);
        if (target) refuters.set(id, target);
      }
    }
  }

  return {
    elapsedMs: Date.now() - t0,
    shortageReason: ranked.length < limit ? (lookup ? 'exact_id' : 'eligible_matches_exhausted') : null,
    fallbackMode: 'memory',
    fallbackReason: options.fallbackReason || 'sqlite_unavailable',
    versionGaps: [...versionGaps],
    query,
    detectedEntities,
    matchedSynonyms: matchedTerms,
    vectorUsed: false,
    redirectNotes: [],
    results: ranked.map((x) => ({
      ...x.inactive, ...sourceEvidence(kbDir, x.card, passage, cutoff),
      requiredConflictIds: [...new Set(x.requiredConflictIds)],
      requiredRefuterIds: [...new Set(x.requiredRefuterIds)],
      id: x.card.id,
      legacyId: toLegacyId(x.card.id, x.card.num),
      kind: x.card.kind,
      subKind: x.card.sub_kind,
      title: x.card.title,
      status: x.card.status,
      primaryGrade: x.card.primary_grade,
      legacyScore: x.card.legacy_score,
      verificationTier: x.card.verification_tier,
      independentChains: x.card.independent_chains,
      updatedAt: x.card.updated_at,
      validUntil: x.card.valid_until,
      score: Number(x.score.toFixed(4)),
      reasons: x.reasons,
      warnings: x.warnings,
      coreSummary: x.card.core_summary,
      invalidationText: x.card.invalidation_text,
    })),
    attachedConflicts: [...conflicts.values()].map(c => ({ id: c.id, legacyId: toLegacyId(c.id,c.num),
      ...sourceEvidence(kbDir, c, '', cutoff), title: c.title, conflictPoint: c.core_summary,
      resolution: [extractBodySection(parseFrontmatter(c.raw).body, /^## (?:增订|修订|校准记录)/), c.invalidation_text].filter(Boolean).join('\n') })),
    attachedTopics: [], // No confirmed historical snapshot of topic membership.
    attachedRefuters: [...refuters.values()].map(c => ({ id: c.id, legacyId: toLegacyId(c.id,c.num),
      ...sourceEvidence(kbDir, c, '', cutoff), title: c.title, primaryGrade: c.primary_grade, coreSummary: c.core_summary })),
  };
}

/**
 * 核心三路混合检索
 */
function hybridSearch(kbDir, options = {}) {
  const cutoff = parseIntelCutoff(options.replayCutoff);
  if (options.replayCutoff && !cutoff) throw new Error('知识回放截止时刻无效');
  const rawQuery = String(options.query || '').normalize('NFKC');
  if (/旧|原编号|原短线|OLD_SHORT_|LEGACY_/i.test(rawQuery)) {
    const { historicalReferences, historicalMappings } = require('./kb-migrator.cjs');
    const dates = rawQuery.match(/\d{4}-\d\d-\d\d/g) || [];
    const sourceDate = options.referenceDate || (dates.length === 1 ? dates[0] : null);
    const {refs} = historicalReferences(rawQuery, { sourceDate, replayCutoff:options.replayCutoff,
      mappings:historicalMappings(kbDir) });
    if (refs.length) {
      const ref = refs.length === 1 && refs[0].status === 'historical_candidate' ? refs[0] : null;
      if (!ref) return { query:rawQuery, historicalRefs:refs, shortageReason:'historical_reference_unresolved',
        results:[], attachedConflicts:[], attachedRefuters:[], attachedTopics:[], versionGaps:[],
        elapsedMs:0, vectorUsed:false, matchedSynonyms:[], detectedEntities:[], redirectNotes:['旧号缺少唯一的时间和来源映射'] };
      const found = hybridSearch(kbDir,{...options,query:ref.id});
      const note = '旧号 ' + ref.alias + ' 对应 ' + ref.id + '，仅供定位，不能代替当时的卡文';
      return { ...found, query:rawQuery, historicalRefs:refs, redirectNotes:[note],
        results:found.results.filter(c => c.revision === ref.sourceSha256).map(c => ({
          ...c, historicalReference:true, warnings:[...c.warnings,note] })) };
    }
  }
  const versions = readCardVersions(kbDir, options.replayCutoff);
  if (versions.size || !isNativeSqliteAvailable()) {
    return hybridSearchMemoryFallback(kbDir, { ...options, versions,
      fallbackReason: versions.size ? 'historical_versions' : 'sqlite_unavailable' });
  }

  const {
    query = '',
    kinds = ['methodology', 'cognition'],
    ticker = '',
    regime = '',
    domain = '',
    chainNode = '',
    limit = 15,
    includeInactive = false,
    queryVector = null,
    asOfDate: rawAsOfDate = null,
    now = new Date(),
  } = options;
  const asOfDate = resolveAsOfCnDate(rawAsOfDate, now);

  const t0 = Date.now();
  const { db, reason } = openKbDatabaseForRead(kbDir);
  if (!db) return hybridSearchMemoryFallback(kbDir, { ...options, fallbackReason: reason || 'index_not_ready' });
  const visible = card => card && (!options.replayCutoff ||
    visibleByCutoff(cutoff, card.updated_at, card.ingested_at, card.publish_date));

  try {
    const lookup = parseKbLookupId(query);
    const passage = preparePassageQuery(query);
    const kindSet = new Set(Array.isArray(kinds) ? kinds : [kinds]);
    if (!options.kinds && lookup?.startsWith('CF:')) kindSet.add('conflict');
    const columns = 'id, kind, status, updated_at, ingested_at, publish_date, title';
    const candidates = lookup ? db.prepare('SELECT ' + columns + ' FROM cards WHERE id=?').all(lookup)
      : db.prepare('SELECT ' + columns + ' FROM cards').all();
    const versionGaps = options.replayCutoff ? candidates.filter(c => !visible(c) &&
      visibleByCutoff(cutoff, c.ingested_at, c.publish_date)).map(c => c.id) : [];
    const eligible = new Set(candidates.filter(c => kindSet.has(c.kind) && visible(c) &&
      (lookup || includeInactive || !isInactive(c.status) ||
       (options.allowHistoricalContrast && historicalContrast(c,passage)))).map(c => c.id));
    const eligibleRows = rows => rows.filter(r => eligible.has(r.card_id));
    const rrfScores = new Map();
    const hitReasons = new Map();
    const RRF_K = 45;

    const addRank = (cardId, rank, weight, reason) => {
      const prev = rrfScores.get(cardId) || 0;
      rrfScores.set(cardId, prev + weight / (RRF_K + rank));
      if (!hitReasons.has(cardId)) hitReasons.set(cardId, []);
      if (reason && !hitReasons.get(cardId).includes(reason)) {
        hitReasons.get(cardId).push(reason);
      }
    };

    // -----------------------------------------------------------------------
    // 路 1：结构化精确路由（Ticker / Regime / Domain / ChainNode）
    // -----------------------------------------------------------------------
    if (lookup && eligible.has(lookup)) addRank(lookup, 1, 100, '类型化卡号精确命中');
    const detectedEntities = lookup ? [] : extractEntities(`${ticker} ${query}`);
    if (!lookup && ticker) {
      const normTk = String(ticker).trim().toUpperCase();
      if (/^\d{6}$/.test(normTk)) {
        const suf = normTk.startsWith('6') ? 'SH' : 'SZ';
        if (!detectedEntities.some((e) => e.code === `${normTk}.${suf}`)) {
          detectedEntities.unshift({ code: `${normTk}.${suf}`, name: normTk });
        }
      } else if (/^[A-Z]{1,6}(?:\.US)?$/.test(normTk)) {
        const code = normTk.endsWith('.US') ? normTk : `${normTk}.US`;
        if (!detectedEntities.some((e) => e.code === code)) {
          detectedEntities.unshift({ code, name: normTk });
        }
      }
    }

    if (detectedEntities.length > 0) {
      const entityStmt = db.prepare(`
        SELECT ce.card_id, c.kind, c.updated_at
        FROM card_entities ce
        JOIN cards c ON c.id = ce.card_id
        WHERE ce.entity_key = ?
        ORDER BY c.updated_at DESC
      `);
      for (const ent of detectedEntities) {
        const rows = entityStmt.all(ent.code);
        eligibleRows(rows).forEach((r, idx) => {
          if (kindSet.has(r.kind)) addRank(r.card_id, idx + 1, 2.2, `实体精确命中:${ent.name}(${ent.code})`);
        });
      }
    }

    if (!lookup && regime) {
      const rows = db
        .prepare(
          `SELECT ct.card_id, c.kind, c.legacy_score
           FROM card_tags ct JOIN cards c ON c.id = ct.card_id
           WHERE ct.axis = 'regime' AND ct.tag = ?
           ORDER BY COALESCE(c.legacy_score, 0.5) DESC, ct.card_id`
        )
        .all(regime);
      eligibleRows(rows).forEach((r, idx) => {
        if (kindSet.has(r.kind)) addRank(r.card_id, idx + 1, 1.5, `市场态路由:${regime}`);
      });
    }

    if (!lookup && domain) {
      const rows = db
        .prepare(`SELECT ct.card_id, c.kind FROM card_tags ct JOIN cards c ON c.id = ct.card_id WHERE ct.axis = 'domain' AND ct.tag = ?`)
        .all(domain);
      eligibleRows(rows).forEach((r, idx) => {
        if (kindSet.has(r.kind)) addRank(r.card_id, idx + 1, 1.3, `领域路由:${domain}`);
      });
    }

    if (!lookup && chainNode) {
      const rows = db
        .prepare(`SELECT ct.card_id, c.kind FROM card_tags ct JOIN cards c ON c.id = ct.card_id WHERE ct.axis = 'chain_node' AND ct.tag LIKE ?`)
        .all(`${chainNode}%`);
      eligibleRows(rows).forEach((r, idx) => {
        if (kindSet.has(r.kind)) addRank(r.card_id, idx + 1, 1.8, `产业链节点:${chainNode}`);
      });
    }

    // -----------------------------------------------------------------------
    // 路 2：SQLite FTS5 BM25 + 投研同义词扩展
    // -----------------------------------------------------------------------
    const { matchedTerms, expandedPeers } = expandQuerySynonyms(query);
    const primaryTokens = passage.terms;
    const synonymTokens = safeFtsTokens(expandedPeers.join(' ')).filter((t) => !primaryTokens.includes(t));

    function addFts(tokens, mode, max, weight, reason) {
      if (lookup || !tokens.length) return;
      const match = tokens.map(t => '"' + t + '"').join(' OR ');
      const stmt = db.prepare('SELECT card_id, bm25(cards_fts, ' + ftsWeights(db, mode) +
        ') AS score FROM cards_fts WHERE cards_fts MATCH ? ORDER BY score, card_id');
      let rank = 0;
      for (const row of stmt.iterate(match)) {
        if (!eligible.has(row.card_id)) continue;
        addRank(row.card_id, ++rank, weight, reason);
        if (rank >= max) break;
      }
    }
    addFts(primaryTokens, 'primary', Math.max(60, limit), 1.6, '全文精确匹配');
    addFts(synonymTokens.slice(0,24), 'aliases', Math.max(40, limit), 0.9,
      '精确别名(' + matchedTerms.slice(0,3).join('/') + ')');

    // -----------------------------------------------------------------------
    // 路 3：可选 Embedding 向量召回（存在 queryVector 且缓存表非空时激活）
    // -----------------------------------------------------------------------
    let vectorUsed = false;
    const hasQueryVec =
      (Array.isArray(queryVector) || ArrayBuffer.isView(queryVector)) && queryVector.length > 0;
    const vectorThreshold = Number.isFinite(Number(options.vectorThreshold)) ? Number(options.vectorThreshold) : 0.25;
    const queryModelId = options.queryModelId ? String(options.queryModelId) : null;
    if (!lookup && hasQueryVec && queryModelId) {
      const vecRows = db.prepare(
        'SELECT ec.card_id, ec.vector_blob, ec.dims, ec.model_id, c.kind ' +
        'FROM embeddings_cache ec JOIN cards c ON c.id = ec.card_id ' +
        'WHERE ec.dims = ? AND ec.model_id = ?'
      ).all(queryVector.length, queryModelId);
      if (vecRows.length > 0) {
        vectorUsed = true;
        const scoredVec = [];
        for (const vr of vecRows) {
          if (!eligible.has(vr.card_id)) continue;
          const vec = readAlignedFloat32Vector(vr.vector_blob);
          if (!vec || vec.length !== queryVector.length) continue;
          const sim = cosineSimilarity(queryVector, vec);
          if (sim > vectorThreshold) scoredVec.push({ card_id: vr.card_id, sim });
        }
        scoredVec.sort((a, b) => b.sim - a.sim);
        scoredVec.slice(0, 35).forEach((r, idx) => {
          addRank(r.card_id, idx + 1, 1.45, `向量语义(${r.sim.toFixed(2)})`);
        });
      }
    }

    // -----------------------------------------------------------------------
    // 加载候选卡详情 + 生命周期/证据加权 + supersedes/merged_into 真相解析
    // -----------------------------------------------------------------------
    // Disabled by default. A verified endpoint or a topic match cannot substitute
    // for a reviewed directed edge in this workspace and this exact time scope.
    if (options.includeReviewedMethods && !options.replayCutoff && !lookup &&
        path.resolve(kbDir) === path.resolve(require('../app-paths.cjs').PATHS.kbDir)) {
      const { records } = require('../citation-verify-store.cjs').getCitationVerifications();
      const methods = db.prepare("SELECT target_id FROM edges WHERE source_id=? AND edge_type='uses_method' ORDER BY target_id");
      const seeds = [...rrfScores].filter(([id]) => id.startsWith('C:')).sort((a,b) => b[1]-a[1]).slice(0,5);
      const seen = new Set();
      for (const [seed] of seeds) {
        for (const {target_id: id} of methods.all(seed)) {
          const verification = records[seed + '->' + id];
          if (seen.size >= 3 || seen.has(id) || !eligible.has(id) || verification?.status !== 'HumanVerified') continue;
          seen.add(id);
          addRank(id, seen.size, 0.55, '已复核方法边 ' + seed + ' → ' + id);
        }
      }
    }
    const candidateIds = [...rrfScores.keys()];
    const getCardStmt = db.prepare('SELECT * FROM cards WHERE id = ?');
    const getOutEdgesStmt = db.prepare('SELECT edge_type, target_id, note FROM edges WHERE source_id = ?');
    const getInEdgesStmt = db.prepare('SELECT source_id, edge_type, note FROM edges WHERE target_id = ?');

    const resolvedMap = new Map();
    const redirectNotes = [];

    for (const cid of candidateIds) {
      let card = getCardStmt.get(cid);
      if (!visible(card)) continue;

      const inactive = lookupWarning(card, getOutEdgesStmt.all(cid), id => visible(getCardStmt.get(id)));
      if (inactive.replacementId) redirectNotes.push(cid + ' → ' + inactive.replacementId);
      let multiplier = 1.0;
      const warnings = inactive.warning ? [inactive.warning] : [];
      if (card.kind === 'cognition') {
        if (card.primary_grade === 'A') multiplier *= 1.15;
        else if (card.primary_grade === 'B') multiplier *= 1.05;
        else if (card.primary_grade === 'C') multiplier *= 0.92;

        if (card.status === 'partially_falsified') {
          multiplier *= 0.78;
          const refuters = getInEdgesStmt
            .all(card.id)
            .filter((e) => e.edge_type === 'partially_falsifies')
            .map((e) => e.source_id)
            .filter(id => !options.replayCutoff || visible(getCardStmt.get(id)));
          warnings.push(`⚠️部分证伪${refuters.length ? `（反证卡: ${refuters.join('/')}）` : ''}`);
        }
        if (card.valid_until && card.valid_until < asOfDate) {
          multiplier *= 0.85;
          warnings.push(`⏰已过建议复核期(valid_until=${card.valid_until})`);
        }
      } else if (card.kind === 'methodology') {
        if (card.legacy_score && card.legacy_score >= 0.7) multiplier *= 1.15;
        if (card.status === 'dormant_archived') warnings.push('规则封存观察态');
      }

      const finalScore = (rrfScores.get(card.id) || 0) * multiplier;
      if (!resolvedMap.has(card.id) || finalScore > resolvedMap.get(card.id).score) {
        resolvedMap.set(card.id, {
          card,
          score: finalScore, inactive,
          reasons: hitReasons.get(card.id) || [],
          warnings,
        });
      }
    }

    const ranked = qualifiedMatches([...resolvedMap.values()],query,kbDir)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    // -----------------------------------------------------------------------
    // 1-Hop 图谱展开：自动附带关联冲突矩阵 CF-NN、反证卡与所属活视图 T-xxx
    // -----------------------------------------------------------------------
    const attachedConflictIds = new Set();
    const attachedTopicIds = new Set();
    const attachedRefuterIds = new Set();

    const getCardTopicsStmt = db.prepare('SELECT topic_id FROM topic_members WHERE card_id = ?');

    for (const item of ranked) {
      const id = item.card.id;
      const outEdges = getOutEdgesStmt.all(id);
      const inEdges = getInEdgesStmt.all(id);
      item.requiredConflictIds = new Set();
      item.requiredRefuterIds = new Set();

      for (const e of outEdges) {
        if (e.edge_type === 'conflicts_with' && e.target_id.startsWith('CF:')) { attachedConflictIds.add(e.target_id); item.requiredConflictIds.add(e.target_id); }
        if (e.edge_type === 'partially_falsified_by') { attachedRefuterIds.add(e.target_id); item.requiredRefuterIds.add(e.target_id); }
      }
      for (const e of inEdges) {
        if (e.edge_type === 'conflicts_with' && e.source_id.startsWith('CF:')) { attachedConflictIds.add(e.source_id); item.requiredConflictIds.add(e.source_id); }
        if (e.edge_type === 'partially_falsifies') { attachedRefuterIds.add(e.source_id); item.requiredRefuterIds.add(e.source_id); }
      }
      if (!options.replayCutoff && item.card.kind === 'cognition') {
        for (const tm of getCardTopicsStmt.all(id)) attachedTopicIds.add(tm.topic_id);
      }
    }

    const conflicts = [...attachedConflictIds]
      .map((cfId) => getCardStmt.get(cfId))
      .filter(visible)
      .map((cf) => ({
        ...sourceEvidence(kbDir, cf, '', cutoff), id: cf.id,
        legacyId: toLegacyId(cf.id, cf.num),
        title: cf.title,
        conflictPoint: cf.core_summary,
        resolution: cf.invalidation_text,
      }));

    const topics = [...attachedTopicIds]
      .map((tid) => db.prepare('SELECT * FROM topics WHERE id = ?').get(tid))
      .filter(t => t && (!options.replayCutoff || visibleByCutoff(cutoff, t.last_card_event_at, t.last_synthesized_at)))
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status, historical: t.status !== 'synced',
        memberCount: db.prepare('SELECT COUNT(*) AS c FROM topic_members WHERE topic_id = ?').get(t.id).c,
      }));

    const refuterCards = [...attachedRefuterIds]
      .map((rid) => getCardStmt.get(rid))
      .filter(visible)
      .map((rc) => ({
        ...sourceEvidence(kbDir, rc, '', cutoff), id: rc.id,
        legacyId: toLegacyId(rc.id, rc.num),
        title: rc.title,
        primaryGrade: rc.primary_grade,
        coreSummary: rc.core_summary.slice(0, 220),
      }));

    return {
      elapsedMs: Date.now() - t0,
      query,
      detectedEntities,
      matchedSynonyms: matchedTerms,
      vectorUsed,
      versionGaps, shortageReason: ranked.length < limit ? (lookup ? 'exact_id' : 'eligible_matches_exhausted') : null,
      redirectNotes,
      results: ranked.map((x) => ({
        ...x.inactive, ...sourceEvidence(kbDir, x.card, passage, cutoff),
        requiredConflictIds: [...x.requiredConflictIds], requiredRefuterIds: [...x.requiredRefuterIds],
        id: x.card.id,
        legacyId: toLegacyId(x.card.id, x.card.num),
        kind: x.card.kind,
        subKind: x.card.sub_kind,
        title: x.card.title,
        status: x.card.status,
        primaryGrade: x.card.primary_grade,
        legacyScore: x.card.legacy_score,
        verificationTier: x.card.verification_tier,
        independentChains: x.card.independent_chains,
        updatedAt: x.card.updated_at,
        validUntil: x.card.valid_until,
        score: Number(x.score.toFixed(4)),
        reasons: x.reasons,
        warnings: x.warnings,
        coreSummary: x.card.core_summary,
        invalidationText: x.card.invalidation_text,
      })),
      attachedConflicts: conflicts,
      attachedTopics: topics,
      attachedRefuters: refuterCards,
    };
  } finally {
    db.close();
  }
}

/**
 * 异步三路混合检索（自动按需增量刷新 embeddings_cache 并激活路 3 向量语义召回）
 */
async function hybridSearchAsync(kbDir, options = {}) {
  const {
    query = '',
    queryVector = null,
    queryModelId = null,
    embedFn = null,
    autoEmbedKb = true,
    preferDaemon = 'if_running',
    ...rest
  } = options || {};

  let resolvedVec = queryVector;
  let resolvedModelId = queryModelId;
  let embedSyncStats = null;

  if (!rest.replayCutoff && !parseKbLookupId(query) && !resolvedVec && String(query || '').trim() && isNativeSqliteAvailable()) {
    const fn = typeof embedFn === 'function' ? embedFn : (texts) => embedTextsLocal(texts, { preferDaemon });
    try {
      const qRes = await fn([String(query)]);
      const decoded = decodeEmbedResult(qRes, 1);
      if (decoded.vectors.length > 0 && decoded.dims > 0) {
        resolvedVec = decoded.vectors[0];
        if (!resolvedModelId) resolvedModelId = decoded.modelId;
      }
      if (autoEmbedKb) {
        embedSyncStats = await ensureKbEmbeddings(kbDir, fn, {
          preferDaemon,
          modelId: resolvedModelId,
          dims: decoded.dims || 0,
        });
        if (!resolvedModelId && embedSyncStats?.modelId) resolvedModelId = embedSyncStats.modelId;
      }
    } catch {
      // Graceful fallback to Track 1 + Track 2
    }
  }

  const res = hybridSearch(kbDir, {
    ...rest,
    query,
    queryVector: resolvedVec,
    queryModelId: resolvedModelId,
  });
  if (embedSyncStats) res.embedSync = embedSyncStats;
  return res;
}

// Within the recalled set, a group that addresses several parts of a
// question is preferable to a repeated hit on a single background term.
// These are dimensions of evidence, never synonyms used for new matches.
const evidenceFacets = [
  /业绩|收入|营收|营利|净利|毛利|盈利|财务|兑现|商业化/,
  /目标价|股价|定价|市值|估值|折现率|市盈率/,
  /预测|指引|预期|预计|估计|前瞻/,
  /产品|发布|功能|能力|技术|性能|参数|规格/,
  /客户|份额|订单|采购|交付|出货|销量|市占/,
  /独立|同源|多次|重复|去重|同一|转载|合并/,
  /风险|反例|边界|失效|触发|翻转|证伪/,
  /时间|日期|年份|公布|修订|增订|更新|首次|原始/,
];
function rankEvidenceGroups(results,{q,terms}) {
  if (terms.length < 5) return results;
  const facets = evidenceFacets.filter(re=>re.test(q));
  if (facets.length < 2) return results;
  const content = terms.filter(t=>!questionWords.has(t));
  return results.map((c,i)=>{
    const claim = [c.title,c.evidenceSpan?.text,c.secondaryEvidenceSpan?.text].join(' ').toLowerCase();
    const checks = [c.preconditions,c.invalidationText,c.sourceVersion?.name].join(' ').toLowerCase();
    const topical = content.filter(t=>claim.includes(t));
    const overlap = facets.filter(re=>re.test(claim) || re.test(checks)).length;
    const bonus = topical.length && overlap === facets.length
      ? 1 + content.filter(t=>checks.includes(t)&&!claim.includes(t)).length : 0;
    const provenance = /同源|解读|独立|重复|转载|原文|出处|来源/.test(q) && bonus &&
      /重复|转载|同源|合并|转引|转述/.test(c.sourceVersion?.name || '');
    return {c,value:1/(12+i) + Math.min(3,bonus)*0.025 + (provenance ? 0.05 : 0)};
  }).sort((a,b)=>b.value-a.value).map(x=>x.c);
}

function formatCompiledAiContext(searchRes, { mode = 'judgment', today, charBudget = 12000 }) {
  const budget = Number.isFinite(Number(charBudget)) ? Math.max(0, Math.floor(Number(charBudget))) : 0;
  const sections = [];
  const sent = new Map();
  const skipped = [];
  const conflicts = new Map(searchRes.attachedConflicts.map(c => [c.id,c]));
  // When the conflict itself is requested, preserve its matching excerpt.
  // The generic attached conflict still contributes its decision and scope.
  for (const c of searchRes.results) {
    const cf = conflicts.get(c.id);
    if (c.kind === 'conflict' && cf && c.revision === cf.revision && c.evidenceSpan) {
      conflicts.set(c.id,{ ...cf, evidenceSpan:c.evidenceSpan, identitySpan:c.identitySpan });
    }
  }
  const refuters = new Map(searchRes.attachedRefuters.map(c => [c.id,c]));
  const size = extra => [...sections, ...extra].join('\n\n').length;
  const title = '# AI 真相编译上下文包（mode=' + mode + ' | asOf=' + today + '）';
  if (size([title]) <= budget) sections.push(title);
  const record = (c, role) => {
    const s = c.evidenceSpan;
    const key = role + '/' + c.id + (['chronology','provenance','boundary'].includes(role) ? '/' + s.id : '');
    sent.set(key, { id:c.id, role, revision:c.revision, spanId:s.id, textHash:s.textHash,
      line:s.line, section:s.section, quote:s.text, source:s.source || null, sourceId:c.sourceVersion?.id,
      claimType:s.claimType, claimGrade:null, claimVerification:'unverified', status:c.status, validUntil:c.validUntil || null,
      support: role === 'claim' && c.status === 'active' && !refuters.has(c.id) &&
        positiveEvidenceSpan(s) && isUsableCard(c, today) });
  };
  const quote = c => {
    const s = c.evidenceSpan;
    // The original may include a grade assigned to a different clause. Quote it verbatim.
    const label = s.claimType === 'forecast' ? 'forecast 预测，非实绩'
      : s.claimType === 'fact' ? 'fact 事实候选，待核' : s.claimType;
    return '原文 ' + s.section + ' L' + s.line + ' [' + label + '] ' + s.text;
  };
  const heading = c => c.identitySpan ? c.identitySpan.text : c.title;
  const recordHeading = c => {
    if (c.identitySpan) record({...c,evidenceSpan:c.identitySpan}, 'identity');
  };
  let supplementBudget = Math.min(2400, Math.floor(budget * 0.20));
  let claims = 0;
  const prepared = preparePassageQuery(searchRes.query);
  const ordered = mode === 'judgment' ? rankEvidenceGroups(searchRes.results,prepared) : searchRes.results;
  // A fact/forecast contrast or a revision needs its counterpart even when
  // the matching card is not among the first few search results.
  const paired = new Set(ordered.filter(c=>{
    const a=c.evidenceSpan, b=c.secondaryEvidenceSpan;
    if (!a || !b || !isUsableCard(c,today) || c.historicalReference) return false;
    return a.claimType === 'metadata' || a.amendment || b.amendment ||
      (a.claimType !== b.claimType && [a.claimType,b.claimType].includes('forecast'));
  }));
  for (const c of ordered) {
    if (c.kind === 'conflict') continue;
    const attachments = [
      ...(c.requiredConflictIds || []).map(id => ['conflict', conflicts.get(id)]),
      ...(c.requiredRefuterIds || []).map(id => ['refuter', refuters.get(id)]),
    ];
    if (c.historicalReference) {
      skipped.push({id:c.id, reason:'historical_reference_only'});
      continue;
    }
    const historyOnly = c.tombstone && historicalContrast(c,prepared);
    if (!c.evidenceSpan || (c.tombstone && !historyOnly) || !['methodology','cognition'].includes(c.kind) || (c.status === 'partially_falsified' && !c.requiredRefuterIds?.length) ||
        attachments.some(([,e]) => !e?.evidenceSpan)) {
      skipped.push({ id:c.id, reason:c.evidenceError || (c.tombstone ? 'inactive' : 'counterevidence_missing') });
      continue;
    }
    const refs = attachments.filter(([role,e]) => !sent.has(role + '/' + e.id));
    const cautions = [...(c.warnings || [])];
    if (c.evidenceSpan.claimType === 'metadata') cautions.push('仅核对版本和来源字段，不能支持实体结论');
    if (!isUsableCard(c,today)) cautions.push('仅供历史对照，不可作当前支持');
    const lines = [
      '### [' + c.id + ' · ' + (c.kind === 'cognition' ? '主张未评级' : '独立性未核') + ' · 更新' +
        (c.updatedAt || '-') + '] ' + heading(c) + (cautions.length ? ' ｜ ' + cautions.join(' ') : ''),
      '- ' + quote(c),
      '- 适用前提：' + (c.preconditions || '未载明，须另核'),
      '- 失效/更新条件：' + (c.invalidationText || '未载明，须另核'),
    ];
    if (attachments.length) lines.push('- 必须同读：' + attachments.map(([,e]) => e.id).join(' / '));
    for (const [role,e] of refs) {
      if (role === 'conflict') {
        lines.push('- **' + e.id + '：' + heading(e) + '**\n  - ' + quote(e) +
          (e.evidenceSpan.claimType === 'metadata' ? '\n  - 冲突点：' + (e.conflictPoint || '待核') : '') +
          '\n  - 判别与折中：' + (e.resolution || '未解决，禁止单边结论'));
      } else {
        lines.push('- **反证 [' + e.id + '] ' + e.title + '**\n  - ' + quote(e));
      }
    }
    let companion = null, chronology = [], provenance = [], update = null;
    if (claims < 3 && c.chronology?.length) {
      const dates = '- 时间字段（禁止混用）：' + c.chronology.map(s => s.text).join(' / ');
      if (dates.length + 1 <= supplementBudget && size([[...lines,dates].join('\n')]) <= budget) {
        lines.push(dates);
        supplementBudget -= dates.length + 1;
        chronology = c.chronology;
      }
    }
    if (claims < 3 && c.provenance?.length) {
      const origin = '- 来源记录（原始评级仅供核查） ' + c.provenance.map(s=>s.text).join(' / ');
      if (origin.length + 1 <= supplementBudget && size([[...lines,origin].join('\n')]) <= budget) {
        lines.push(origin);
        supplementBudget -= origin.length + 1;
        provenance = c.provenance;
      }
    }
    if ((claims < 6 || paired.has(c)) && c.secondaryEvidenceSpan && isUsableCard(c,today)) {
      const extra = { ...c, evidenceSpan:c.secondaryEvidenceSpan };
      const line = '- 同卡补证（非独立来源） ' + quote(extra);
      if (line.length + 1 <= supplementBudget && size([[...lines,line].join('\n')]) <= budget) {
        supplementBudget -= line.length + 1;
        lines.push(line);
        companion = extra;
      }
    }
    if (c.updateSpan && (claims < 3 || c.evidenceSpan.amendment || c.secondaryEvidenceSpan?.amendment) && isUsableCard(c,today)) {
      const extra = {...c,evidenceSpan:c.updateSpan};
      const line = '- 同卡增订（需与主张合读） ' + quote(extra);
      if (line.length + 1 <= supplementBudget && size([[...lines,line].join('\n')]) <= budget) {
        lines.push(line);
        supplementBudget -= line.length + 1;
        update = extra;
      }
    }
    const block = lines.join('\n');
    if (size([block]) > budget) { skipped.push({ id:c.id, reason:'atomic_block_over_budget' }); continue; }
    sections.push(block);
    record(c, historyOnly ? 'historical' : 'claim');
    recordHeading(c);
    if (c.revisionDateSpan) record({...c,evidenceSpan:c.revisionDateSpan},'revisionDate');
    if (update) record(update,'update');
    for (const span of c.conditionSpans || []) {
      if (span.id !== c.evidenceSpan.id && span.id !== companion?.evidenceSpan.id && block.includes(span.text)) {
        record({...c,evidenceSpan:span},'boundary');
      }
    }
    for (const span of chronology) record({...c,evidenceSpan:span},'chronology');
    for (const span of provenance) record({...c,evidenceSpan:span},'provenance');
    claims++;
    if (companion) record(companion, 'companion');
    for (const [role,e] of refs) {
      record(e,role);
      if (role==='conflict') recordHeading(e);
    }
  }
  for (const c of searchRes.results) {
    if (c.kind !== 'conflict' || !c.evidenceSpan || c.tombstone || sent.has('conflict/' + c.id)) continue;
    const block = '- **' + c.id + '：' + heading(c) + '**\n  - ' + quote(c) +
      (c.evidenceSpan.claimType === 'metadata' ? '\n  - 冲突点：' + (c.coreSummary || '待核') : '') +
      '\n  - 判别与折中：' + (c.invalidationText || '未解决，禁止单边结论');
    if (size([block]) <= budget) { sections.push(block); record(c,'conflict'); recordHeading(c); }
  }
  const topicIds = [];
  for (const t of searchRes.attachedTopics) {
    if (!sent.size) break;
    const line = '- **' + t.id + '** ' + t.title + (t.status === 'synced' ? '（同步）' : '（历史摘要，禁止视为当前共识）');
    if (size([line]) <= budget) { sections.push(line); topicIds.push(t.id); }
  }
  if (!sent.size) {
    const reason = '无可安全入包的完整证据，禁止引用本节支持结论。';
    if (size([reason]) <= budget) sections.push(reason);
  }
  const promptText = sections.join('\n\n');
  const evidenceManifest = [...sent.values()];
  const byRole = role => evidenceManifest.filter(r => r.role === role).map(r => r.id);
  const sentIds = byRole('claim');
  return {
    mode, elapsedMs:searchRes.elapsedMs, charLength:promptText.length, promptText,
    methodCount:sentIds.filter(id => id.startsWith('M:')).length,
    cognitionCount:sentIds.filter(id => id.startsWith('C:')).length,
    conflictCount:byRole('conflict').length, refuterCount:byRole('refuter').length,
    topicCount:topicIds.length, vectorUsed:Boolean(searchRes.vectorUsed),
    recalledIds:searchRes.results.map(c => c.id), packedIds:[...sentIds], sentIds,
    sentConflicts:byRole('conflict'), sentRefuters:byRole('refuter'), sentCompanions:byRole('companion'), topicIds,
    sentHistorical:byRole('historical'),
    evidenceManifest, skipped, searchMeta:searchRes,
  };
}

/**
 * 四场景 AI 真相编译器（Context Compiler）
 */
function compilerPoolSize(mode,query) {
  const base = mode === 'daily_review' ? 24 : 18;
  // Long natural-language questions can split into many unrelated bigrams.
  // Over-fetch for coverage; only complete atomic groups enter the same budget.
  return /[\u4e00-\u9fa5]/.test(query) && query.length <= 100 && queryTerms(query).length >= 8 ?
    Math.min(48,base * 2) : base;
}

function compileAiContext(
  kbDir,
  { mode = 'judgment', query = '', ticker = '', regime = '', domain = '', chainNode = '', charBudget = 12000,
    asOfDate = null, now = new Date(), replayCutoff = null, queryVector = null, queryModelId = null } = {}
) {
  const today = resolveAsOfCnDate(asOfDate, now);
  const effectiveKinds =
    mode === 'ingest_method'
      ? ['methodology']
      : mode === 'ingest_cognition'
      ? ['cognition', 'methodology']
      : ['methodology', 'cognition'];

  const searchRes = hybridSearch(kbDir, {
    query,
    ticker,
    regime,
    domain,
    chainNode,
    kinds: (parseKbLookupId(query)?.startsWith('CF:') || /争议|矛盾|冲突|分歧|相反|对立/.test(query))
      ? [...effectiveKinds, 'conflict'] : effectiveKinds,
    allowHistoricalContrast: mode === 'judgment' && !parseKbLookupId(query),
    limit: compilerPoolSize(mode,query),
    asOfDate: today,
    replayCutoff,
    queryVector,
    queryModelId,
  });

  return formatCompiledAiContext(searchRes, { mode, today, charBudget });
}

async function compileAiContextAsync(
  kbDir,
  { mode = 'judgment', query = '', ticker = '', regime = '', domain = '', chainNode = '', charBudget = 12000,
    asOfDate = null, now = new Date(), replayCutoff = null, embedFn = null, autoEmbedKb = true, preferDaemon = 'if_running' } = {}
) {
  const today = resolveAsOfCnDate(asOfDate, now);
  const effectiveKinds =
    mode === 'ingest_method'
      ? ['methodology']
      : mode === 'ingest_cognition'
      ? ['cognition', 'methodology']
      : ['methodology', 'cognition'];

  const searchRes = await hybridSearchAsync(kbDir, {
    query,
    ticker,
    regime,
    domain,
    chainNode,
    kinds: (parseKbLookupId(query)?.startsWith('CF:') || /争议|矛盾|冲突|分歧|相反|对立/.test(query))
      ? [...effectiveKinds, 'conflict'] : effectiveKinds,
    allowHistoricalContrast: mode === 'judgment' && !parseKbLookupId(query),
    limit: compilerPoolSize(mode,query),
    asOfDate: today,
    replayCutoff,
    embedFn,
    autoEmbedKb,
    preferDaemon,
  });

  return formatCompiledAiContext(searchRes, { mode, today, charBudget });
}

// Only offer passages from the exact revision already admitted by sourceEvidence.
// Never reopen a current file when the search hit belongs to an archived version.
function searchCardPassages(kbDir, query, day, { compareWith = null, conflictLines = false } = {}) {
  const cutoff = parseIntelCutoff(day);
  if (!cutoff) throw new Error('查卡日期无效');
  const results = hybridSearch(kbDir, {
    query, asOfDate:day, replayCutoff:day, limit:48,
    kinds:['methodology','cognition','conflict'],
  });
  for (const card of results.results) {
    if (!card.evidenceSpan || card.historicalReference || card.tombstone) continue;
    const data = evidenceByHash.get(card.revision);
    if (data?.fm.id !== card.id) continue;
    // Only expose the requested edge from this visible revision. Never use today's graph for replay.
    if (compareWith && Array.isArray(data.fm.relations)) {
      card.comparisonEdges = data.fm.relations.filter(edge => edge?.target === compareWith)
        .map(edge => edge.type).filter(type => typeof type === 'string');
    }
    card.passages = data.spans.filter(s => !s.amendment?.date || visibleByCutoff(cutoff,s.amendment.date))
      .map(s => ({ ...s, amendment:s.amendment && {...s.amendment} }));
    // Semicolons can separate the two parties. Capture an entire visible
    // physical line at its original offset, never synthesize a joined quote.
    if (conflictLines && card.kind === 'conflict') {
      const lines = new Map();
      for (const s of card.passages) {
        const prev = lines.get(s.line);
        if (!prev) lines.set(s.line, {...s});
        else prev.end = s.end;
      }
      const current = data.conflictText;
      if (!current) { delete card.passages; continue; }
      card.passages = [...lines.values()].map(s=>({...s, text:current.slice(s.start,s.end)}));
    }
    card.fields = [...data.fields.values()].filter(s => !/_at$|_date$/.test(s.section) ||
      visibleByCutoff(cutoff,data.fm[s.section.split(' ').at(-1)])).map(s => ({ ...s }));
  }
  return results;
}

// Deliberately distinct from active knowledge and from replay. This channel
// can quote a past observation as recorded, never restore the archived card.
// It uses the same visible revision cache as searchCardPassages, including
// as-of checks, deleted files, stale SQLite rows and revision identity.
function searchArchivedFacts(kbDir, query, day) {
  const cutoff=parseIntelCutoff(day);
  if (!cutoff) throw new Error('历史截面日期无效');
  const results=hybridSearch(kbDir, {
    query,asOfDate:day,replayCutoff:day,limit:64,kinds:['cognition'],includeInactive:true,
  });
  const items=[];
  for(const c of results.results){
    if(c.kind!=='cognition'||c.status!=='archived'||!c.evidenceSpan||c.historicalReference||
       !c.tombstone||c.replacementId||c.evidenceError||!c.revision)continue;
    const data=evidenceByHash.get(c.revision),fm=data?.fm;
    if(fm?.id!==c.id || fm.status!=='archived'||fm.revoked || fm.superseded_by ||
       (fm.relations||[]).some(x=>['merged_into','superseded_by'].includes(x.type)) ||
       !fm.publish_date || !fm.updated_at || !fm.ingested_at ||
       !visibleByCutoff(cutoff,fm.event_date,fm.publish_date,fm.ingested_at,fm.updated_at) ||
       data.spans.some(s=>/勘误|纠错|作废|撤回声明|撤稿|更正声明|修正说明/.test(s.section) ||
         /(?:原口径|口径|原文|原表|表格|统计|数字|数据|报告|资料|本卡).{0,10}(?:有误|错误|撤回|撤销|勘误|作废|已证伪|撤稿)|(?:撤回|作废|更正).{0,8}(?:原文|原表|表格|统计数据|本卡)/.test(s.text) ||
         s.amendment && /撤回|撤销|勘误|作废|纠错|更正|订正|已证伪|数据错误/.test(s.text)))continue;
    const facts=data.spans.filter(s=>!s.amendment && s.line && s.revision===c.revision &&
      /^(?:事实与要点|客观事实)(?:[（(]|$)/.test(s.section));
    if(facts.length)items.push({id:c.id,revision:c.revision,status:'archived',historyOnly:true,
      title:c.title,sourceVersion:c.sourceVersion,published:fm.publish_date,updatedAt:fm.updated_at,passages:facts});
  }
  return items;
}

module.exports = {
  searchArchivedFacts,
  searchCardPassages,
  ftsWeights,
  formatCompiledAiContext,
  cosineSimilarity,
  embedTextsJsFallback,
  embedTextsLocal,
  decodeEmbedResult,
  ensureKbEmbeddings,
  hybridSearch,
  hybridSearchAsync,
  compileAiContext,
  compileAiContextAsync,
};
