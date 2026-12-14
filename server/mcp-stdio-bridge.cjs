'use strict';

/**
 * 协议洁净的 Stdio MCP 入口桥接器（server/mcp-stdio-bridge.cjs）
 *
 * 铁律：
 * - stdout 绝对专供 JSON-RPC 2.0 协议帧（零 console.log / 启动横幅 / 诊断输出）；
 * - 任何 console.* 与意外写 stdout 均在加载业务模块之前重定向至 stderr；
 * - 绝不启动 HTTP 服务、绝不启动盯盘/定时任务、只读路径零建目录；
 * - 同时兼容 LSP `Content-Length` 帧与 newline-delimited JSON-RPC 2.0 (NDJSON) 帧；
 * - 支持直接执行 `node server/mcp-stdio-bridge.cjs` 或由 `server/index.cjs --mcp` 顶层分流调用。
 */

const path = require('node:path');
const util = require('node:util');

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const CONTENT_LENGTH_HEADER_RE = /^content-length\s*:\s*(\d+)\s*$/i;

let lockedStdoutWriter = null;

/**
 * 在加载任何工作台业务模块之前锁定 stdout：
 * - 保存原生 stdout.write 专供协议帧写入；
 * - 重定向所有 console.* 与旁路 process.stdout.write 到 stderr，确保 stdout 100% 洁净。
 */
function lockdownStdoutForMcp() {
  if (lockedStdoutWriter) return lockedStdoutWriter;
  const rawWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);

  const writeStderrLine = (...args) => {
    try {
      stderrWrite(util.format(...args) + '\n');
    } catch {
      // ignore stderr write failures
    }
  };

  console.log = writeStderrLine;
  console.info = writeStderrLine;
  console.debug = writeStderrLine;
  console.warn = writeStderrLine;
  console.error = writeStderrLine;
  console.dir = (obj, opts) => writeStderrLine(util.inspect(obj, opts));
  console.trace = (...args) => writeStderrLine('Trace:', ...args, new Error().stack || '');

  // 防止任何第三方或下层模块直接调用 process.stdout.write 污染协议流
  process.stdout.write = (chunk, encoding, cb) => {
    if (typeof encoding === 'function') {
      return stderrWrite(chunk, encoding);
    }
    return stderrWrite(chunk, encoding, cb);
  };

  lockedStdoutWriter = rawWrite;
  return rawWrite;
}

function parseMcpCliArgs(argv = process.argv.slice(2)) {
  const out = {
    allowDraft: undefined,
    workspaceRoot: null,
    workspaceId: null,
    stateDir: null,
    dataDir: null,
    runsDir: null,
    token: null,
    liveVerifyUrl: null,
    framing: 'auto',
    requireOnlineApproval: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--mcp') continue;
    if (arg === '--enable-draft' || arg === '--allow-draft') {
      out.allowDraft = true;
    } else if (arg === '--disable-draft') {
      out.allowDraft = false;
    } else if (arg === '--require-online-approval') {
      out.requireOnlineApproval = true;
    } else if (arg === '--workspace' && argv[i + 1]) {
      out.workspaceRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith('--workspace=')) {
      out.workspaceRoot = path.resolve(arg.slice('--workspace='.length));
    } else if (arg === '--workspace-id' && argv[i + 1]) {
      out.workspaceId = String(argv[++i]).trim();
    } else if (arg.startsWith('--workspace-id=')) {
      out.workspaceId = arg.slice('--workspace-id='.length).trim();
    } else if (arg === '--state-dir' && argv[i + 1]) {
      out.stateDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--state-dir=')) {
      out.stateDir = path.resolve(arg.slice('--state-dir='.length));
    } else if (arg === '--data-dir' && argv[i + 1]) {
      out.dataDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--data-dir=')) {
      out.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else if (arg === '--runs-dir' && argv[i + 1]) {
      out.runsDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--runs-dir=')) {
      out.runsDir = path.resolve(arg.slice('--runs-dir='.length));
    } else if (arg === '--token' && argv[i + 1]) {
      out.token = String(argv[++i]).trim();
    } else if (arg.startsWith('--token=')) {
      out.token = arg.slice('--token='.length).trim();
    } else if (arg === '--approval-verify-url' && argv[i + 1]) {
      out.liveVerifyUrl = String(argv[++i]).trim();
    } else if (arg.startsWith('--approval-verify-url=')) {
      out.liveVerifyUrl = arg.slice('--approval-verify-url='.length).trim();
    } else if (arg === '--framing' && argv[i + 1]) {
      const mode = String(argv[++i]).trim().toLowerCase();
      if (['auto', 'ndjson', 'lsp'].includes(mode)) out.framing = mode;
    } else if (arg.startsWith('--framing=')) {
      const mode = arg.slice('--framing='.length).trim().toLowerCase();
      if (['auto', 'ndjson', 'lsp'].includes(mode)) out.framing = mode;
    }
  }
  return out;
}

function encodeFrame(payloadObj, mode = 'ndjson') {
  const json = JSON.stringify(payloadObj);
  if (mode === 'lsp') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${byteLen}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

/**
 * 双向兼容帧解析器：自动识别 LSP `Content-Length` 帧与 NDJSON 行帧。
 */
function createFrameDecoder(onFrame, onError) {
  let buffer = Buffer.alloc(0);

  function trimLeadingWhitespaceLines() {
    let idx = 0;
    while (idx < buffer.length && (buffer[idx] === 0x0d || buffer[idx] === 0x0a)) {
      idx += 1;
    }
    if (idx > 0) buffer = buffer.subarray(idx);
  }

  function findHeaderSeparator(buf) {
    const crlf = buf.indexOf('\r\n\r\n');
    const lf = buf.indexOf('\n\n');
    if (crlf !== -1 && (lf === -1 || crlf < lf)) {
      return { index: crlf, sepLen: 4 };
    }
    if (lf !== -1) {
      return { index: lf, sepLen: 2 };
    }
    return null;
  }

  function looksLikeLspHeaderStart(buf) {
    const prefix = buf.subarray(0, Math.min(buf.length, 32)).toString('ascii');
    if (/^content-length\s*:/i.test(prefix)) return true;
    // Partial prefix while streaming "Content-Length:"
    const lower = prefix.toLowerCase();
    return lower.length < 15 && 'content-length:'.startsWith(lower);
  }

  function drain() {
    while (buffer.length > 0) {
      trimLeadingWhitespaceLines();
      if (buffer.length === 0) return;

      if (buffer.length > MAX_FRAME_BYTES) {
        buffer = Buffer.alloc(0);
        onError(new Error(`Frame exceeded maximum size (${MAX_FRAME_BYTES} bytes)`), 'ndjson');
        return;
      }

      if (looksLikeLspHeaderStart(buffer)) {
        const sep = findHeaderSeparator(buffer);
        if (!sep) return; // Wait for full header
        const headerText = buffer.subarray(0, sep.index).toString('ascii');
        let contentLength = -1;
        for (const line of headerText.split(/\r?\n/)) {
          const m = CONTENT_LENGTH_HEADER_RE.exec(line.trim());
          if (m) {
            contentLength = Number(m[1]);
            break;
          }
        }
        const bodyStart = sep.index + sep.sepLen;
        if (!Number.isInteger(contentLength) || contentLength < 0 || contentLength > MAX_FRAME_BYTES) {
          buffer = buffer.subarray(bodyStart);
          onError(new Error('Invalid Content-Length header'), 'lsp');
          continue;
        }
        if (buffer.length < bodyStart + contentLength) {
          return; // Wait for full body bytes
        }
        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        onFrame(bodyText, 'lsp');
        continue;
      }

      // NDJSON line mode
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return; // Wait for newline
      const lineText = buffer.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!lineText) continue;
      onFrame(lineText, 'ndjson');
    }
  }

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (buf.length === 0) return;
      buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
      drain();
    },
    flushPendingLine() {
      trimLeadingWhitespaceLines();
      if (buffer.length === 0) return;
      if (looksLikeLspHeaderStart(buffer)) return;
      const tail = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (tail) onFrame(tail, 'ndjson');
    },
  };
}

/**
 * 启动 Stdio MCP 桥接服务（可注入自定义 input/output 供单元测试复用，也可直接绑定 process.stdin/stdout）。
 */
function startMcpStdioBridge(options = {}) {
  const useProcessStdio = !options.input && !options.output;
  const writeProtocol =
    typeof options.writeRaw === 'function'
      ? options.writeRaw
      : useProcessStdio
      ? lockdownStdoutForMcp()
      : (str) => options.output.write(str);

  const input = options.input || process.stdin;
  const framingOverride = options.framing || 'auto';

  // 延迟加载业务模块：确保在 stdout 完全锁定后才 require 业务层
  const { createMcpServer } = require('./mcp-server.cjs');
  const server = options.server || createMcpServer(options);

  const inFlight = new Set();
  let closed = false;
  let endResolve = null;
  const donePromise = new Promise((resolve) => {
    endResolve = resolve;
  });

  function sendResponse(payloadObj, detectedMode) {
    if (!payloadObj) return;
    const mode = framingOverride === 'auto' ? detectedMode || 'ndjson' : framingOverride;
    writeProtocol(encodeFrame(payloadObj, mode));
  }

  function handleParsedRaw(rawText, detectedMode) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      sendResponse(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: `Parse error: ${err?.message || 'invalid JSON'}`,
          },
        },
        detectedMode
      );
      return;
    }

    const work = (async () => {
      try {
        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            sendResponse(
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
              detectedMode
            );
            return;
          }
          const responses = [];
          for (const item of parsed) {
            const resp = await server.handleMessage(item);
            if (resp) responses.push(resp);
          }
          if (responses.length > 0) sendResponse(responses, detectedMode);
          return;
        }
        const resp = await server.handleMessage(parsed);
        if (resp) sendResponse(resp, detectedMode);
      } catch (err) {
        const id = parsed && typeof parsed === 'object' && parsed.id !== undefined ? parsed.id : null;
        sendResponse(
          {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message: err?.message || 'Internal error',
            },
          },
          detectedMode
        );
      }
    })();

    inFlight.add(work);
    work.finally(() => {
      inFlight.delete(work);
      if (closed && inFlight.size === 0 && endResolve) {
        const r = endResolve;
        endResolve = null;
        r();
      }
    });
  }

  const decoder = createFrameDecoder(handleParsedRaw, (err, mode) => {
    sendResponse(
      {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: err?.message || 'Frame decode error',
        },
      },
      mode
    );
  });

  const onData = (chunk) => decoder.push(chunk);
  const onEnd = () => {
    decoder.flushPendingLine();
    closed = true;
    if (inFlight.size === 0 && endResolve) {
      const r = endResolve;
      endResolve = null;
      r();
    }
  };

  input.on('data', onData);
  input.once('end', onEnd);
  input.once('close', onEnd);
  if (typeof input.resume === 'function') {
    input.resume();
  }

  return {
    server,
    done: donePromise,
    stop() {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      closed = true;
      if (inFlight.size === 0 && endResolve) {
        const r = endResolve;
        endResolve = null;
        r();
      }
    },
  };
}

function runCli(argv = process.argv.slice(2)) {
  // 在解析与加载任何模块前第一时间锁定 stdout
  lockdownStdoutForMcp();
  const parsed = parseMcpCliArgs(argv);
  const bridge = startMcpStdioBridge(parsed);
  bridge.done.then(() => {
    process.exit(0);
  });
  return bridge;
}

if (require.main === module) {
  runCli();
}

module.exports = {
  lockdownStdoutForMcp,
  parseMcpCliArgs,
  encodeFrame,
  createFrameDecoder,
  startMcpStdioBridge,
  runCli,
};
