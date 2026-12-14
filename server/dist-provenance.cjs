'use strict';

/**
 * 构建产物来源摘要工具（后端与外部排查 Harness 唯一共用算法）
 *
 * 约定：
 * - 递归扫描 distDir 下全部普通文件（排除目录与符号链接）；
 * - 按 POSIX 相对路径严格二进制字典序排序（与系统 locale 无关）；
 * - 逐文件计算 { path, size, sha256 }，再汇总生成确定性 aggregateDigest（SHA-256）；
 * - 构建来源清单 .srw-build-provenance.json 必须写在 distDir 之外，避免自包含导致摘要漂移。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function toPosixRelPath(baseDir, absFile) {
  const rel = path.relative(baseDir, absFile);
  return rel.split(path.sep).join('/');
}

function compareBinaryAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function collectRegularFiles(rootDir, currentDir, out) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      collectRegularFiles(rootDir, absPath, out);
    } else if (entry.isFile()) {
      out.push({
        absPath,
        relPath: toPosixRelPath(rootDir, absPath),
      });
    }
  }
}

/**
 * 计算 dist/ 目录的确定性文件级与整体聚合 SHA-256 摘要。
 * @param {string} distDir
 * @returns {{
 *   exists: boolean,
 *   distDir: string,
 *   fileCount: number,
 *   totalBytes: number,
 *   files: Array<{ path: string, size: number, sha256: string }>,
 *   aggregateDigest: string | null,
 * }}
 */
function computeDistDigest(distDir) {
  const resolvedDir = distDir ? path.resolve(String(distDir)) : '';
  if (!resolvedDir || !fs.existsSync(resolvedDir)) {
    return {
      exists: false,
      distDir: resolvedDir,
      fileCount: 0,
      totalBytes: 0,
      files: [],
      aggregateDigest: null,
    };
  }

  let stat;
  try {
    stat = fs.lstatSync(resolvedDir);
  } catch {
    return {
      exists: false,
      distDir: resolvedDir,
      fileCount: 0,
      totalBytes: 0,
      files: [],
      aggregateDigest: null,
    };
  }
  if (!stat.isDirectory()) {
    return {
      exists: false,
      distDir: resolvedDir,
      fileCount: 0,
      totalBytes: 0,
      files: [],
      aggregateDigest: null,
    };
  }

  const rawFiles = [];
  collectRegularFiles(resolvedDir, resolvedDir, rawFiles);
  rawFiles.sort((a, b) => compareBinaryAscii(a.relPath, b.relPath));

  const aggHash = crypto.createHash('sha256');
  const files = [];
  let totalBytes = 0;

  for (const item of rawFiles) {
    const buf = fs.readFileSync(item.absPath);
    const size = buf.length;
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    totalBytes += size;
    files.push({
      path: item.relPath,
      size,
      sha256,
    });
    aggHash.update(`${item.relPath}\0${size}\0${sha256}\n`, 'utf8');
  }

  return {
    exists: true,
    distDir: resolvedDir,
    fileCount: files.length,
    totalBytes,
    files,
    aggregateDigest: aggHash.digest('hex'),
  };
}

module.exports = {
  computeDistDigest,
};
