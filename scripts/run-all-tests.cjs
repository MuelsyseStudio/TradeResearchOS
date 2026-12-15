'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const APP_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(APP_ROOT, 'server');
const files = fs
  .readdirSync(SERVER_DIR)
  .filter((name) => name.endsWith('.test.cjs'))
  .sort();

if (files.length === 0) {
  console.error('No server/*.test.cjs files found.');
  process.exit(1);
}

let passed = 0;
for (const file of files) {
  const fullPath = path.join(SERVER_DIR, file);
  const src = fs.readFileSync(fullPath, 'utf8');
  const usesNodeTest = /require\(['"]node:test['"]\)/.test(src);
  const args = usesNodeTest ? ['--test', fullPath] : [fullPath];
  console.log(`\n>>> Running ${file} (${usesNodeTest ? 'node --test' : 'node'})`);
  const res = spawnSync(process.execPath, args, {
    cwd: APP_ROOT,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    console.error(`\n[FAIL] ${file} exited with code ${res.status}`);
    process.exit(res.status || 1);
  }
  passed += 1;
}

console.log(`\nALL ${passed}/${files.length} SERVER TEST SUITES PASSED!`);
