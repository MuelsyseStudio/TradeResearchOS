'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// CPython's x64 Windows distribution on NuGet. The package bytes were also
// checked against the SHA-512 in NuGet's official package catalog.
const version = '3.13.17';
const expectedSha256 = 'dce409744b088f94c6e37ba41f8100c384c27e029e843237364c602d30d475e5';
const url = 'https://api.nuget.org/v3-flatcontainer/python/' + version + '/python.' + version + '.nupkg';

async function prepareWindowsPython(root, runStep, probe) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请安装 64 位 Python 3.10 或更高版本，再初始化量化环境。');
  const target = path.join(root, 'cpython-' + version);
  const python = path.join(target, 'python.exe');
  if (probe(python)?.version === version) return python;
  fs.mkdirSync(root, {recursive: true});
  const temp = fs.mkdtempSync(path.join(root, 'install-'));
  try {
    const archive = path.join(temp, 'python.nupkg');
    const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    await runStep(path.join(system,'curl.exe'), ['--fail','--silent','--show-error','--location',
      '--proto','=https','--proto-redir','=https','--retry','3','--connect-timeout','20','--max-time','240',
      '--max-filesize','14826465','--output',archive,url],
      '从 CPython 官方 NuGet 渠道下载 64 位 Python（约 15 MB）', 3, 14);
    const packageBytes = fs.readFileSync(archive);
    if (packageBytes.length !== 14826465 || crypto.createHash('sha256').update(packageBytes).digest('hex') !== expectedSha256) {
      throw new Error('Python 运行时下载不完整或校验失败，请重试初始化。');
    }
    await runStep(path.join(system,'tar.exe'), ['-xf',archive,'-C',temp,'tools'],
      '验证并展开工作台专用 Python', 14, 20);
    const extracted = path.join(temp, 'tools');
    if (probe(path.join(extracted,'python.exe'))?.version !== version) throw new Error('下载后的 Python 无法运行。');
    const previous = path.join(temp,'previous');
    if (fs.existsSync(target)) {
      // A previous interrupted installation may leave an unusable runtime. Keep
      // its old directory until the new executable has been successfully probed.
      fs.renameSync(target, previous);
    }
    try { fs.renameSync(extracted, target); }
    catch (error) {
      if (fs.existsSync(previous) && !fs.existsSync(target)) fs.renameSync(previous,target);
      throw error;
    }
    return python;
  } finally {
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  }
}

module.exports = { prepareWindowsPython };
