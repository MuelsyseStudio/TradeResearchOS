'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { issueApprovalGrant } = require('./online-approval.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-12-15T12:00:00.000Z');

function freshStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-oa-test-'));
  return path.join(dir, 'online-approval-grants.local.json');
}

test('issueApprovalGrant rejects an expiresAt that is not a date with 400 and writes nothing', () => {
  const storePath = freshStorePath();
  assert.throws(
    () => issueApprovalGrant({ workspaceId: 'ws-test', scopes: ['read:kb'], expiresAt: 'not-a-date' }, { storePath, nowMs: NOW_MS }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_EXPIRES_AT'
  );
  assert.equal(fs.existsSync(storePath), false, 'a rejected request must not create the token store');
});

test('issueApprovalGrant rejects an expiresAt in the past with 400', () => {
  const storePath = freshStorePath();
  const past = new Date(NOW_MS - DAY_MS).toISOString();
  assert.throws(
    () => issueApprovalGrant({ workspaceId: 'ws-test', scopes: ['read:kb'], expiresAt: past }, { storePath, nowMs: NOW_MS }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_EXPIRES_AT'
  );
  assert.equal(fs.existsSync(storePath), false);
});

test('issueApprovalGrant caps a far-future expiresAt at 90 days', () => {
  const storePath = freshStorePath();
  const far = new Date(NOW_MS + 200 * DAY_MS).toISOString();
  const res = issueApprovalGrant({ workspaceId: 'ws-test', scopes: ['read:kb'], expiresAt: far }, { storePath, nowMs: NOW_MS });
  assert.equal(res.ok, true);
  assert.equal(Date.parse(res.grant.expiresAt), NOW_MS + 90 * DAY_MS);
});

test('issueApprovalGrant uses ttlSeconds when no expiresAt is given', () => {
  const storePath = freshStorePath();
  const res = issueApprovalGrant({ workspaceId: 'ws-test', scopes: ['read:kb'], ttlSeconds: 3600 }, { storePath, nowMs: NOW_MS });
  assert.equal(Date.parse(res.grant.expiresAt), NOW_MS + 3600 * 1000);
  assert.equal(res.grant.expired, false);
});
