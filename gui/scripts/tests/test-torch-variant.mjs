/** 验证 CUDA 打包选项、内置 PyTorch 构建识别和 CUDA 安装包命名。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

// ── 打包参数 ──
const { resolveCudaVariant } = require('../prepare-backend.js');
assert.equal(resolveCudaVariant([], {}), null, '默认打包 CPU 版');
assert.equal(resolveCudaVariant(['--cuda'], {}), 'cu132');
assert.equal(resolveCudaVariant(['--cuda=cu134'], {}), 'cu134');
assert.equal(resolveCudaVariant([], { AUTOWSGR_TORCH_CUDA: 'cu130' }), 'cu130');
assert.throws(() => resolveCudaVariant(['--cuda=12.8'], {}), /cu132/);

// ── 读取内置 torch/version.py ──
const result = esbuild.buildSync({
  stdin: {
    contents: "export { readBundledTorchInfo } from './electron/pythonEnv/envCheck.ts';",
    loader: 'ts',
    resolveDir: process.cwd(),
    sourcefile: 'torch-variant-test-entry.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  external: ['electron'],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
const { readBundledTorchInfo } = module.exports;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autowsgr-torch-variant-'));
const writeVersion = (text) => {
  fs.mkdirSync(path.join(root, 'torch'), { recursive: true });
  fs.writeFileSync(path.join(root, 'torch', 'version.py'), text);
};
assert.equal(readBundledTorchInfo(root), null, '没有 torch 时返回 null');
writeVersion("from typing import Optional\n__version__ = '2.15.0+cpu'\ncuda: Optional[str] = None\n");
assert.deepEqual(readBundledTorchInfo(root), { version: '2.15.0+cpu', cuda: null });
writeVersion("from typing import Optional\n__version__ = '2.15.0+cu132'\ncuda: Optional[str] = '13.2'\n");
assert.deepEqual(readBundledTorchInfo(root), { version: '2.15.0+cu132', cuda: '13.2' });
fs.rmSync(root, { recursive: true, force: true });

// ── CUDA 安装包单独命名 ──
const manifestPath = path.join(process.cwd(), 'python', 'site-packages', '.autowsgr-bundle.json');
const configPath = require.resolve('../../build/electron-builder.release.cjs');
const original = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;
const loadConfig = () => {
  delete require.cache[configPath];
  return require(configPath);
};
try {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ autowsgr_version: '1', torch_variant: 'cu132' }));
  const cuda = loadConfig();
  assert.match(cuda.directories.output, /-cuda$/);
  // CUDA 版超过 NSIS 2 GB 上限，只输出免安装 zip。
  assert.deepEqual(cuda.win.target, [{ target: 'zip', arch: ['x64'] }]);
  assert.match(cuda.win.artifactName, /-cuda-portable\.\$\{ext\}$/);
  fs.writeFileSync(manifestPath, JSON.stringify({ autowsgr_version: '1', torch_variant: 'cpu' }));
  const cpu = loadConfig();
  assert.doesNotMatch(cpu.directories.output, /-cuda/);
  assert.doesNotMatch(cpu.nsis.artifactName, /-cuda/);
  assert.equal(cpu.win.target[0].target, 'nsis', '普通版仍是安装包');
} finally {
  if (original === null) fs.rmSync(manifestPath, { force: true });
  else fs.writeFileSync(manifestPath, original);
}

console.log('torch variant tests passed');
