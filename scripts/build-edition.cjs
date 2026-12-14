'use strict';

/**
 * 跨平台多版本前端构建脚本（Windows PowerShell / CMD / macOS / Linux 通用）
 *
 * 用法：
 *   node scripts/build-edition.cjs personal
 *   node scripts/build-edition.cjs cn_commercial
 *   node scripts/build-edition.cjs global_commercial
 *   node scripts/build-edition.cjs cn_commercial --out-dir release/cn/.../dist
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const APP_ROOT = path.resolve(__dirname, '..');

function inspectGitState(repoDir = APP_ROOT) {
  const exportedRev = String(process.env.SRW_EXPORTED_SOURCE_REVISION || '').trim().toLowerCase();
  if (!fs.existsSync(path.join(repoDir, '.git')) && /^[0-9a-f]{40}$/.test(exportedRev)) {
    return { headSha: exportedRev, dirtyWorktree: false, dirtyEntries: [] };
  }
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
  })
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(headSha)) {
    throw new Error(`无法解析合法 40 位 Git HEAD: ${headSha}`);
  }
  const porcelain = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  const dirtyEntries = porcelain
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim().length > 0)
    .filter((line) => {
      const rel = line.slice(3).trim().replace(/^"|"$/g, '').replace(/\\/g, '/');
      return !(rel === '.review_packets' || rel.startsWith('.review_packets/'));
    });
  return { headSha, dirtyWorktree: dirtyEntries.length > 0, dirtyEntries };
}

function computeDistDigest(distDir) {
  const entries = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(distDir, full).replace(/\\/g, '/');
      if (entry.isSymbolicLink()) {
        throw new Error(`dist 目录禁止包含符号链接: ${rel}`);
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (rel === '.build-meta.json') continue;
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push([rel, hash]);
      }
    }
  }
  walk(distDir);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const h = crypto.createHash('sha256');
  for (const [rel, hash] of entries) h.update(`${rel}:${hash}\n`);
  return { fileCount: entries.length, distDigest: h.digest('hex') };
}

function writeDistBuildMeta(distDir, { edition, enableCrypto, researchOnly = false, repoDir = APP_ROOT }) {
  let sourceRevision = null;
  let dirtyWorktree = true;
  try {
    const gitState = inspectGitState(repoDir);
    dirtyWorktree = gitState.dirtyWorktree;
    sourceRevision = gitState.dirtyWorktree ? `dirty-${gitState.headSha}` : gitState.headSha;
  } catch {
    const fallback = String(require('../server/build-info.cjs').sourceRevision() || '').trim().toLowerCase();
    sourceRevision = /^[0-9a-f]{40}$/.test(fallback) ? fallback : 'unknown';
    dirtyWorktree = false;
  }
  const { fileCount, distDigest } = computeDistDigest(distDir);
  const meta = {
    schemaVersion: 1,
    sourceRevision,
    candidateSHA: sourceRevision,
    edition,
    enableCrypto: Boolean(enableCrypto),
    researchOnly: Boolean(researchOnly),
    dirtyWorktree,
    builtAt: new Date().toISOString(),
    fileCount,
    distDigest,
  };
  const metaPath = path.join(distDir, '.build-meta.json');
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return { meta, metaPath };
}
const args = process.argv.slice(2);
const editionArg = (args[0] && !args[0].startsWith('--') ? args[0] : 'personal').trim().toLowerCase();

let outDir = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out-dir' && args[i + 1]) {
    outDir = path.resolve(APP_ROOT, args[i + 1]);
    i += 1;
  }
}

const EDITION_MAP = {
  personal: { viteEdition: 'personal', enableCrypto: 'true' },
  oss: { viteEdition: 'open_source', enableCrypto: 'false' },
  open_source: { viteEdition: 'open_source', enableCrypto: 'false' },
  cn: { viteEdition: 'cn_commercial', enableCrypto: 'false' },
  cn_commercial: { viteEdition: 'cn_commercial', enableCrypto: 'false' },
  partner: { viteEdition: 'partner', enableCrypto: 'false' },
  global: { viteEdition: 'global_commercial', enableCrypto: 'true' },
  global_commercial: { viteEdition: 'global_commercial', enableCrypto: 'true' },
};

function runCli() {
  const cfg = EDITION_MAP[editionArg];
  if (!cfg) {
    console.error(`[build-edition] 不支持的版本参数: ${editionArg}（可选: personal | open_source | cn_commercial | partner | global_commercial）`);
    process.exit(2);
  }

  const isResearchOnly = args.includes('--research-only');
  const env = {
    ...process.env,
    VITE_EDITION: cfg.viteEdition,
    VITE_ENABLE_CRYPTO: cfg.enableCrypto,
    VITE_RESEARCH_ONLY: isResearchOnly ? 'true' : 'false',
  };

  const tscBin = path.join(APP_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const viteBin = path.join(APP_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

  console.log(`[build-edition] 构建目标: VITE_EDITION=${cfg.viteEdition}, VITE_ENABLE_CRYPTO=${cfg.enableCrypto}, VITE_RESEARCH_ONLY=${env.VITE_RESEARCH_ONLY}${outDir ? `, outDir=${outDir}` : ''}`);

  execFileSync(process.execPath, [tscBin, '--noEmit'], { cwd: APP_ROOT, env, stdio: 'inherit' });

  const viteArgs = [viteBin, 'build'];
  if (outDir) {
    viteArgs.push('--outDir', outDir, '--emptyOutDir');
  }
  const isEmailApproval = args.includes('--email-approval');
  const isNonPersonal = cfg.viteEdition !== 'personal';
  const targetDistDir = outDir || path.join(APP_ROOT, 'dist');

  if (!isEmailApproval && !isNonPersonal) {
    execFileSync(process.execPath, viteArgs, { cwd: APP_ROOT, env, stdio: 'inherit' });
    writeDistBuildMeta(targetDistDir, {
      edition: cfg.viteEdition,
      enableCrypto: cfg.enableCrypto === 'true',
      researchOnly: isResearchOnly,
      repoDir: APP_ROOT,
    });
  } else {
    Object.assign(process.env, env);
    const neutralCompanionPlugin = {
      name: 'non-personal-edition-neutral-companion-tool-label',
      enforce: 'pre',
      transform(code, id) {
        const normId = id.replace(/\\/g, '/');
        if (!normId.endsWith('/pages/IntelHubPage.tsx') && !normId.includes('/pages/intel-hub/')) {
          return null;
        }
        return code.replace(
          /开源地址：<code>github\.com\/[^/<>]+\/wechat-article-workbench<\/code>/g,
          '配套工具：<code>本地公众号文章清洗目录</code>'
        );
      },
    };
    import('vite').then(async ({ build }) => {
      await build({
        root: APP_ROOT,
        ...(isEmailApproval ? { publicDir: false } : {}),
        build: { outDir: targetDistDir, emptyOutDir: true },
        plugins: [neutralCompanionPlugin],
      });
      if (isEmailApproval) {
        const dest = path.join(targetDistDir, 'mascots');
        fs.mkdirSync(dest, { recursive: true });
        for (const { id } of require('../server/bot-mascots.json')) {
          fs.copyFileSync(path.join(APP_ROOT, 'public', 'mascots', id + '.png'), path.join(dest, id + '.png'));
        }
      }
      writeDistBuildMeta(targetDistDir, {
        edition: cfg.viteEdition,
        enableCrypto: cfg.enableCrypto === 'true',
        repoDir: APP_ROOT,
      });
    }).catch((error) => { console.error(error); process.exitCode = 1; });
  }
}

if (require.main === module) {
  runCli();
}

module.exports = {
  inspectGitState,
  computeDistDigest,
  writeDistBuildMeta,
};
