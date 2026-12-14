'use strict';
const fs = require('node:fs');
const path = require('node:path');

function readWater(kbDir) {
  const file = path.join(kbDir, 'meta', 'identities.json');
  if (!fs.existsSync(file)) return { schemaVersion: 1, highWater: { M: 0, C: 0, CF: 0 } };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data.schemaVersion !== 1 || !['M','C','CF'].every(k => Number.isSafeInteger(data.highWater?.[k]) && data.highWater[k] >= 0)) {
    throw new Error('卡号登记文件格式异常，已暂停分配。');
  }
  return data;
}

function knownWater(kbDir) {
  const current = readWater(kbDir);
  for (const dir of ['methodology','cognition','conflicts']) {
    const folder = path.join(kbDir,'cards',dir);
    if (!fs.existsSync(folder)) continue;
    for (const name of fs.readdirSync(folder)) {
      const m = /^(M|C|CF)-(\d+)\.md$/i.exec(name);
      if (m) current.highWater[m[1].toUpperCase()] = Math.max(current.highWater[m[1].toUpperCase()], Number(m[2]));
    }
  }
  return current;
}

function mergeWater(data, floor) {
  for (const k of ['M','C','CF']) data.highWater[k] = Math.max(data.highWater[k], floor.highWater[k]);
  return data;
}

// A restore may remove newly created documents, but previously allocated IDs stay reserved.
function addWaterEntry(plan, kbDir) {
  const rel = 'kb/meta/identities.json';
  const key = 'kb_identities';
  const target = path.join(kbDir,'meta','identities.json');
  const candidates = Object.values(plan.files).filter(f => f.path && /^cards[\\/](?:methodology|cognition|conflicts)[\\/](M|C|CF)-\d+\.md$/i.test(path.relative(kbDir, f.path)));
  if (!candidates.some(f => f.deleteAfter || f.existedBefore === false)) return;
  const before = fs.existsSync(target) ? fs.readFileSync(target,'utf8') : '';
  const data = knownWater(kbDir);
  for (const f of candidates) {
    const m = /^(M|C|CF)-(\d+)\.md$/i.exec(path.basename(f.path));
    const prefix = m[1].toUpperCase();
    data.highWater[prefix] = Math.max(data.highWater[prefix], Number(m[2]));
  }
  const after = JSON.stringify(data,null,2) + '\n';
  if (before !== after) plan.files[key] = { path: target, label: rel, backupFileName: 'kb__meta__identities.json',
    existedBefore: Boolean(before), before, after, versionBefore: '1', versionAfter: '1' };
}

module.exports = { readWater, knownWater, mergeWater, addWaterEntry };
