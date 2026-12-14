'use strict';

// A sharing violation must never lead to an unlink/copy fallback. Retry only
// the rename, within a bounded interval, and stop if the target changed.
const fs = require('node:fs');
const pause = new Int32Array(new SharedArrayBuffer(4));
const intervals = [15, 30, 60, 120, 240, 400, 600];
function version(file) {
  const s = fs.statSync(file, {throwIfNoEntry:false,bigint:true});
  return s ? [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':') : null;
}
function renameSyncWithRetry(src, dest, beforeRetry) {
  let lockedVersion;
  for (let i=0; ; i++) {
    try {
      fs.renameSync(src,dest);
      return;
    } catch (err) {
      if (!['EPERM','EBUSY','EACCES'].includes(err?.code) || i>=intervals.length) throw err;
      if (i===0) lockedVersion=version(dest);
      Atomics.wait(pause,0,0,intervals[i]);
      if (version(dest)!==lockedVersion) {
        throw Object.assign(new Error('重试原子替换期间目标文件发生变化。',{cause:err}),
          {code:'TARGET_CHANGED_DURING_RETRY',statusCode:409});
      }
      beforeRetry?.();
    }
  }
}
module.exports = {renameSyncWithRetry};
