'use strict';

const path = require('node:path');
const fs = require('node:fs');

/**
 * Single shared resolver for the trusted HLG workbench root directory.
 *
 * Precedence:
 * 1. Explicit environment override (`SRW_HLG_DIR`, `SRW_HLG_ROOT`, or `SRW_TEST_HLG_DIR`):
 *    returned unconditionally without falling back to another directory so
 *    Node modules, Python PDF scripts, and tests never split across copies.
 * 2. Pinned hlg-core snapshot when present (source tree only).
 * 3. Known production main-tree layout (`<projectRoot>/三库工作台/server` -> `<projectRoot>/HLG工作台`).
 * 4. Known worktree layout (`<projectRoot>/工作台开发工作树/<branchTree>/server` -> `<projectRoot>/HLG工作台`).
 * 5. Unknown layout (e.g. arbitrary temp checkout without explicit env): fail closed (`''`).
 */
function resolveHlgRoot(env = process.env, serverDir = __dirname) {
  const explicit =
    String(env?.SRW_HLG_DIR || '').trim() ||
    String(env?.SRW_HLG_ROOT || '').trim() ||
    String(env?.SRW_TEST_HLG_DIR || '').trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const appDir = path.resolve(serverDir, '..');
  const controlled = path.join(appDir, 'hlg-core');
  if (fs.existsSync(path.join(controlled, 'upstream.json'))) return controlled;
  const appParent = path.resolve(appDir, '..');
  if (path.basename(appDir) === '三库工作台') {
    return path.resolve(appParent, 'HLG工作台');
  }
  if (path.basename(appParent) === '工作台开发工作树') {
    return path.resolve(appParent, '..', 'HLG工作台');
  }
  return '';
}

const HLG_ROOT = resolveHlgRoot();

module.exports = {
  resolveHlgRoot,
  HLG_ROOT,
};
