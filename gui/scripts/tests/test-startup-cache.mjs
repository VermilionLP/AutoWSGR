/** 验证内置后端启动检查缓存：命中、指纹变化失效、外部后端不缓存、GPU 结果过期。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const result = esbuild.buildSync({
  stdin: {
    contents: [
      "export { initPythonEnv } from './electron/pythonEnv/context.ts';",
      "export * from './electron/pythonEnv/startupCache.ts';",
    ].join('\n'),
    loader: 'ts',
    resolveDir: process.cwd(),
    sourcefile: 'startup-cache-test-entry.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  external: ['electron'],
});
const module = { exports: {} };
new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
const {
  initPythonEnv,
  bundledBackendFingerprint,
  readStartupCheck,
  writeStartupCheck,
  startupCheckKey,
  clearStartupChecks,
  GPU_PROBE_TTL_MS,
} = module.exports;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autowsgr-startup-cache-'));
const appRoot = path.join(root, 'app');
const site = path.join(appRoot, 'python', 'site-packages');
const tempDir = path.join(root, 'temp');
fs.mkdirSync(site, { recursive: true });
fs.mkdirSync(tempDir, { recursive: true });
const pythonCmd = path.join(appRoot, 'python', 'python.exe');
fs.writeFileSync(pythonCmd, '');
fs.writeFileSync(path.join(site, '.autowsgr-bundle.json'), '{"autowsgr_version":"1","commit":"a"}');

initPythonEnv({
  appRoot: () => appRoot,
  sendProgress: () => {},
  getConfiguredPythonPath: () => null,
  getUpdateMode: () => 'manual',
  getBackendStartupMode: () => 'managed',
  getBackendRepoPath: () => '',
  getTempDir: () => tempDir,
});

const managed = { startupMode: 'managed', backendRoot: null, pythonCmd, identity: 'bundled' };
const fingerprint = bundledBackendFingerprint(managed, site);
assert.ok(fingerprint, '内置后端应有指纹');
assert.equal(bundledBackendFingerprint({ ...managed, startupMode: 'external' }, site), null, '外部后端不缓存');
assert.equal(bundledBackendFingerprint({ ...managed, backendRoot: 'D:/repo' }, site), null, '本地仓库覆盖不缓存');

const depsKey = startupCheckKey('deps', ['import x']);
assert.equal(readStartupCheck(fingerprint, depsKey), undefined);
writeStartupCheck(fingerprint, depsKey, { autowsgr: '1' });
assert.deepEqual(readStartupCheck(fingerprint, depsKey), { autowsgr: '1' }, '同一指纹命中缓存');
assert.equal(readStartupCheck(fingerprint, startupCheckKey('deps', ['import y'])), undefined, '检查脚本变化即失效');

// 重新打包后端（清单变化）后指纹不同，旧缓存不再使用。
fs.writeFileSync(path.join(site, '.autowsgr-bundle.json'), '{"autowsgr_version":"1","commit":"b"}');
const rebuilt = bundledBackendFingerprint(managed, site);
assert.notEqual(rebuilt, fingerprint);
assert.equal(readStartupCheck(rebuilt, depsKey), undefined, '内置后端变化后重新检查');

// GPU 探测结果有有效期。
const gpuKey = startupCheckKey('gpu', 'probe');
writeStartupCheck(rebuilt, gpuKey, true, 1_000);
assert.equal(readStartupCheck(rebuilt, gpuKey, GPU_PROBE_TTL_MS, 1_000 + GPU_PROBE_TTL_MS - 1), true);
assert.equal(readStartupCheck(rebuilt, gpuKey, GPU_PROBE_TTL_MS, 1_000 + GPU_PROBE_TTL_MS + 1), undefined, 'GPU 结果过期后重新探测');

clearStartupChecks();
assert.equal(readStartupCheck(rebuilt, gpuKey), undefined, '清除后全部重新检查');

fs.rmSync(root, { recursive: true, force: true });
console.log('startup check cache tests passed');
