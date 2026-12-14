'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.join(__dirname, '..');

function sourceRevision() {
  const stamp = path.join(root, 'server', 'source-revision.txt');
  if (fs.existsSync(stamp)) {
    const revision = fs.readFileSync(stamp, 'utf8').trim();
    if (/^[a-f0-9]{40}$/i.test(revision)) return revision;
  }
  if (fs.existsSync(path.join(root, '.git'))) {
    try {
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
    } catch {}
  }
  return null;
}

function readConfig(file) {
  try { return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')); } catch { return {}; }
}
const config = readConfig('release-config.json');
const buildInfo = Object.freeze({
  version: config.appVersion || readConfig('package.json').version || null,
  channel: config.automaticUpdates?.channel || (config.appVersion ? 'portable' : 'source'),
  revision: config.sourceRevision || sourceRevision(),
  builtAt: config.builtAt || null,
});
module.exports = { buildInfo, sourceRevision };
