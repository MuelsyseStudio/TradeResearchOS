'use strict';

/**
 * 快速行比对：利用唯一行作为同步锚点，O(N) 处理 5000 行大文件无卡顿
 */
function computeLineOps(a, b, baseOffset) {
  // 建立 b 中每行的出现位置表
  const bPos = new Map();
  b.forEach((line, idx) => {
    if (!bPos.has(line)) bPos.set(line, []);
    bPos.get(line).push(idx);
  });

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: 'eq', oldLine: baseOffset + i + 1, newLine: baseOffset + j + 1, text: a[i] });
      i++;
      j++;
      continue;
    }
    // 尝试在局部窗口内向前寻找同步点
    let bestI = -1;
    let bestJ = -1;
    let bestDist = Infinity;

    const searchMaxA = Math.min(a.length, i + 60);
    for (let ti = i; ti < searchMaxA; ti++) {
      const candidates = bPos.get(a[ti]);
      if (!candidates) continue;
      for (const tj of candidates) {
        if (tj < j || tj > j + 120) continue;
        // 优先找连续2行匹配或非空行匹配
        const isGood = a[ti].trim().length > 0 || (ti + 1 < a.length && tj + 1 < b.length && a[ti + 1] === b[tj + 1]);
        if (!isGood) continue;
        const dist = (ti - i) + (tj - j);
        if (dist < bestDist) {
          bestDist = dist;
          bestI = ti;
          bestJ = tj;
        }
        break;
      }
      if (bestDist <= 4) break;
    }

    if (bestI !== -1) {
      while (i < bestI) {
        ops.push({ type: 'del', oldLine: baseOffset + i + 1, newLine: baseOffset + j + 1, text: a[i] });
        i++;
      }
      while (j < bestJ) {
        ops.push({ type: 'add', oldLine: baseOffset + i + 1, newLine: baseOffset + j + 1, text: b[j] });
        j++;
      }
    } else {
      // 未找到近距同步点：先消耗一对修改行
      ops.push({ type: 'del', oldLine: baseOffset + i + 1, newLine: baseOffset + j + 1, text: a[i] });
      ops.push({ type: 'add', oldLine: baseOffset + i + 1, newLine: baseOffset + j + 1, text: b[j] });
      i++;
      j++;
    }
  }
  while (i < a.length) {
    ops.push({ type: 'del', oldLine: baseOffset + i + 1, newLine: baseOffset + j + 1, text: a[i] });
    i++;
  }
  while (j < b.length) {
    ops.push({ type: 'add', oldLine: baseOffset + i + 1, newLine: baseOffset + j + 1, text: b[j] });
    j++;
  }
  return ops;
}

module.exports = { computeLineOps };
