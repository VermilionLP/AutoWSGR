/**
 * Python 环境一致性回归测试。
 *
 * 测试流程：
 * 1. 在系统临时目录创建隔离应用根目录。
 * 2. 创建最小 external AutoWSGR 仓库结构。
 * 3. 注入可切换的 Python 环境上下文。
 * 4. 验证 managed 模式使用 GUI 内置 site-packages。
 * 5. 验证依赖探测清单与打包脚本的 GUI 额外依赖一致。
 * 6. 验证内置后端清单读取。
 * 7. 切换到 external 仓库和外部解释器，验证运行环境移除 GUI site-packages。
 * 8. 验证 CUDA 环境叠加后不会重新混入 GUI 包目录。
 * 9. 验证启动探测不再包含旧的跨仓库契约探针，引导脚本随 GUI 进程退出。
 * 10. 验证内置 OCR 模型复制只补缺失文件。
 * 15. 测试结束后恢复环境变量并删除全部临时文件。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  initPythonEnv,
} = require('../../dist/electron/pythonEnv/context.js');
const {
  buildPythonProcessEnv,
  resolvePythonEnvironment,
} = require('../../dist/electron/pythonEnv/environment.js');
const {
  buildBackendRuntimeEnvironment,
  resolveConfiguredCudaRoot,
} = require('../../dist/electron/pythonEnv/cuda.js');
const {
  BUNDLED_BACKEND_MANIFEST,
  readBundledBackendManifest,
} = require('../../dist/electron/pythonEnv/envCheck.js');
const {
  EASYOCR_MODEL_FILES,
  seedBundledOcrModels,
} = require('../../dist/electron/services/OcrModelSeeder.js');
const {
  PYTHON_DEPENDENCY_SPECS,
} = require('../../dist/electron/pythonEnv/dependencies.js');
const {
  GUI_PARENT_PID_ENV,
  applyBackendRuntimeSettings,
  buildBackendBootstrap,
  buildBackendCapabilityProbe,
  selectBackendOcrGpuMode,
  selectBackendWsgNccGpu,
} = require(
  '../../dist/electron/services/BackendRuntimeContract.js',
);

const temporaryDirectory = fs.mkdtempSync(
  path.join(os.tmpdir(), 'autowsgr-python-environment-'),
);
const appRoot = path.join(temporaryDirectory, 'app');
const repoRoot = path.join(temporaryDirectory, 'external-repo');
const packageRoot = path.join(repoRoot, 'autowsgr');
const serverRoot = path.join(packageRoot, 'server');
const localPython = path.join(appRoot, 'python', 'python.exe');
const externalPython = path.join(
  temporaryDirectory,
  'external-venv',
  'Scripts',
  'python.exe',
);
const localSite = path.join(appRoot, 'python', 'site-packages');
const externalPackages = path.join(
  temporaryDirectory,
  'external-venv',
  'Lib',
  'site-packages',
);
const state = {
  mode: 'managed',
  repoPath: repoRoot,
  configuredPythonPath: null,
};
const previousRepoOverride = process.env.AUTOWSGR_BACKEND_REPO;

fs.mkdirSync(serverRoot, { recursive: true });
fs.mkdirSync(path.dirname(localPython), { recursive: true });
fs.mkdirSync(path.dirname(externalPython), { recursive: true });
fs.writeFileSync(path.join(packageRoot, '__init__.py'), '', 'utf8');
fs.writeFileSync(path.join(serverRoot, 'main.py'), '', 'utf8');

initPythonEnv({
  appRoot: () => appRoot,
  sendProgress: () => {},
  getConfiguredPythonPath: () => state.configuredPythonPath,
  getUpdateMode: () => 'manual',
  getBackendStartupMode: () => state.mode,
  getBackendRepoPath: () => state.repoPath,
  getTempDir: () => temporaryDirectory,
});

try {
  delete process.env.AUTOWSGR_BACKEND_REPO;

  const managed = resolvePythonEnvironment(localPython);
  assert.equal(managed.startupMode, 'managed');
  assert.equal(managed.pythonSource, 'bundled');
  assert.equal(managed.backendRoot, null);
  assert.equal(managed.useLocalSite, true);
  assert.equal(managed.installTarget, localSite);
  const wgpuDependency = PYTHON_DEPENDENCY_SPECS.find(
    dependency => dependency.key === 'wgpu',
  );
  assert.deepEqual(wgpuDependency, {
    key: 'wgpu',
    importName: 'wgpu.backends.wgpu_native',
    packageName: 'wgpu==0.32.0',
  });
  // 打包脚本预装的 GUI 额外依赖必须都在启动探测清单里。
  const prepareBackendSource = fs.readFileSync(
    path.join(__dirname, '..', 'prepare-backend.js'),
    'utf8',
  );
  const extraBlock = prepareBackendSource.match(
    /GUI_EXTRA_REQUIREMENTS = \[([\s\S]*?)\]/,
  );
  assert.ok(extraBlock, 'prepare-backend.js 缺少 GUI_EXTRA_REQUIREMENTS');
  const extraRequirements = [...extraBlock[1].matchAll(/'([^']+)'/g)]
    .map(match => match[1]);
  const distributionName = requirement => requirement
    .split(/[<>=!~\s]/)[0]
    .toLowerCase();
  const probedPackages = new Set(
    PYTHON_DEPENDENCY_SPECS.map(
      dependency => distributionName(dependency.packageName),
    ),
  );
  assert.equal(extraRequirements.length, 5);
  for (const requirement of extraRequirements) {
    assert.equal(
      probedPackages.has(distributionName(requirement)),
      true,
      `GUI 额外依赖未纳入启动探测: ${requirement}`,
    );
  }

  assert.equal(readBundledBackendManifest(localSite), null);
  fs.mkdirSync(localSite, { recursive: true });
  fs.writeFileSync(
    path.join(localSite, BUNDLED_BACKEND_MANIFEST),
    JSON.stringify({
      schema_version: 1,
      autowsgr_version: '2.3.1',
      commit: 'f'.repeat(40),
    }),
    'utf8',
  );
  assert.deepEqual(readBundledBackendManifest(localSite), {
    autowsgr_version: '2.3.1',
    commit: 'f'.repeat(40),
  });

  state.mode = 'external';
  state.configuredPythonPath = externalPython;
  const external = resolvePythonEnvironment(externalPython);
  assert.equal(external.startupMode, 'external');
  assert.equal(external.pythonSource, 'configured');
  assert.equal(external.backendRoot, repoRoot);
  assert.equal(external.useLocalSite, false);
  assert.equal(external.installTarget, null);
  assert.notEqual(external.identity, managed.identity);

  state.configuredPythonPath = null;
  const system = resolvePythonEnvironment(externalPython);
  assert.equal(system.startupMode, 'external');
  assert.equal(system.pythonSource, 'system');

  const baseEnv = {
    PATH: 'base-path',
    PYTHONPATH: [localSite, externalPackages].join(path.delimiter),
    PYTHONUSERBASE: path.join(appRoot, 'python'),
  };
  const installEnv = buildPythonProcessEnv(external, baseEnv);
  assert.equal(installEnv.PYTHONPATH, externalPackages);
  assert.equal(installEnv.PYTHONUSERBASE, undefined);

  const runtimeEnv = buildBackendRuntimeEnvironment(
    external,
    null,
    baseEnv,
  );
  assert.equal(runtimeEnv.PYTHONPATH, externalPackages);
  assert.equal(runtimeEnv.PYTHONUSERBASE, undefined);

  const cudaRoot = path.join(temporaryDirectory, 'cuda', 'v12.8');
  const cudaBin = path.join(cudaRoot, 'bin');
  fs.mkdirSync(cudaBin, { recursive: true });
  fs.writeFileSync(path.join(cudaBin, 'nvcc.exe'), '', 'utf8');
  fs.writeFileSync(
    path.join(cudaRoot, 'version.json'),
    JSON.stringify({ cuda: { version: '12.8.0' } }),
    'utf8',
  );
  const configuredCudaRoot = resolveConfiguredCudaRoot(cudaRoot);
  assert.equal(configuredCudaRoot, cudaRoot);
  const cudaRuntimeEnv = buildBackendRuntimeEnvironment(
    external,
    configuredCudaRoot,
    baseEnv,
  );
  assert.equal(cudaRuntimeEnv.PYTHONPATH, externalPackages);
  assert.equal(
    cudaRuntimeEnv.PATH.split(path.delimiter)[0],
    cudaBin,
  );

  state.repoPath = packageRoot;
  const packageDirectoryInput = resolvePythonEnvironment(externalPython);
  assert.equal(packageDirectoryInput.backendRoot, repoRoot);

  state.repoPath = repoRoot;
  const externalWithLocalPython = resolvePythonEnvironment(localPython);
  assert.equal(externalWithLocalPython.useLocalSite, true);
  assert.equal(externalWithLocalPython.installTarget, localSite);

  const settingsEnv = applyBackendRuntimeSettings(
    cudaRuntimeEnv,
    {
      ocrGpuMode: 'cuda',
      wsgNccGpu: true,
      saveImages: true,
    },
  );
  assert.equal(settingsEnv.AUTOWSGR_OCR_GPU_MODE, 'cuda');
  assert.equal(settingsEnv.AUTOWSGR_WSG_NCC_GPU, 'true');
  assert.equal(settingsEnv.AUTOWSGR_SAVE_IMAGES, 'true');
  const cpuSettingsEnv = applyBackendRuntimeSettings(
    cudaRuntimeEnv,
    {
      ocrGpuMode: 'cpu',
      wsgNccGpu: false,
      saveImages: false,
    },
  );
  assert.equal(cpuSettingsEnv.AUTOWSGR_WSG_NCC_GPU, 'false');
  const autoCpuFallbackSettingsEnv = applyBackendRuntimeSettings(
    cudaRuntimeEnv,
    {
      ocrGpuMode: 'cpu',
      wsgNccGpu: true,
      saveImages: false,
    },
  );
  assert.equal(autoCpuFallbackSettingsEnv.AUTOWSGR_OCR_GPU_MODE, 'cpu');
  assert.equal(autoCpuFallbackSettingsEnv.AUTOWSGR_WSG_NCC_GPU, 'true');
  assert.equal(selectBackendOcrGpuMode('auto', true), 'cuda');
  assert.equal(selectBackendOcrGpuMode('auto', false), 'cpu');
  assert.equal(selectBackendOcrGpuMode('cpu', true), 'cpu');
  assert.equal(selectBackendWsgNccGpu('auto'), true);
  assert.equal(selectBackendWsgNccGpu('cuda'), true);
  assert.equal(selectBackendWsgNccGpu('cpu'), false);
  assert.throws(
    () => selectBackendOcrGpuMode('cuda', false),
    /未检测到可用 CUDA/,
  );

  const capabilityProbe = buildBackendCapabilityProbe(external);
  assert.match(capabilityProbe, /autowsgr\.server\.main/);
  assert.match(capabilityProbe, /GUI 后端来源错误/);
  assert.match(capabilityProbe, /gui-runtime-env-v1/);
  // 后端与 GUI 同版本发布，启动前不再用 mock 探测旧的跨仓库契约。
  assert.doesNotMatch(capabilityProbe, /unittest\.mock/);
  assert.doesNotMatch(capabilityProbe, /_verify_gui_runtime_contract/);
  assert.match(capabilityProbe, /iscoroutinefunction/);

  const bootstrap = buildBackendBootstrap(external, 16710);
  assert.match(bootstrap, /AUTOWSGR_SAVE_IMAGES/);
  assert.match(bootstrap, /AUTOWSGR_OCR_GPU_MODE/);
  assert.match(bootstrap, /AUTOWSGR_WSG_NCC_GPU/);
  assert.match(bootstrap, /port=16710/);
  assert.doesNotMatch(bootstrap, /__func__/);
  assert.doesNotMatch(bootstrap, /_image_dir/);
  assert.doesNotMatch(bootstrap, /_patched_/);
  assert.equal(GUI_PARENT_PID_ENV, 'AUTOWSGR_GUI_PARENT_PID');
  assert.match(bootstrap, /AUTOWSGR_GUI_PARENT_PID/);
  assert.match(bootstrap, /WaitForSingleObject/);
  assert.match(bootstrap, /os\._exit\(0\)/);
  assert.ok(
    bootstrap.indexOf('gui-parent-watch') < bootstrap.indexOf('uvicorn.run'),
    '父进程监视必须在 uvicorn 阻塞前启动',
  );

  const bundledModels = path.join(temporaryDirectory, 'bundled-ocr-models');
  const easyOcrHome = path.join(temporaryDirectory, 'home', '.EasyOCR', 'model');
  fs.mkdirSync(bundledModels, { recursive: true });
  for (const name of EASYOCR_MODEL_FILES) {
    fs.writeFileSync(path.join(bundledModels, name), `bundled ${name}`, 'utf8');
  }
  const firstSeed = seedBundledOcrModels(bundledModels, easyOcrHome);
  assert.deepEqual(firstSeed.copied, [...EASYOCR_MODEL_FILES]);
  for (const name of EASYOCR_MODEL_FILES) {
    assert.equal(
      fs.readFileSync(path.join(easyOcrHome, name), 'utf8'),
      `bundled ${name}`,
    );
  }
  const secondSeed = seedBundledOcrModels(bundledModels, easyOcrHome);
  assert.deepEqual(secondSeed.copied, []);
  assert.deepEqual(secondSeed.skipped, [...EASYOCR_MODEL_FILES]);
  // 大小不一致（下载中断的残缺文件）时用内置模型修复。
  fs.writeFileSync(path.join(easyOcrHome, EASYOCR_MODEL_FILES[0]), 'x', 'utf8');
  const repairSeed = seedBundledOcrModels(bundledModels, easyOcrHome);
  assert.deepEqual(repairSeed.copied, [EASYOCR_MODEL_FILES[0]]);
  const missingSeed = seedBundledOcrModels(
    path.join(temporaryDirectory, 'no-models'),
    easyOcrHome,
  );
  assert.deepEqual(missingSeed.missingInBundle, [...EASYOCR_MODEL_FILES]);

  state.repoPath = path.join(temporaryDirectory, 'missing-repo');
  assert.throws(
    () => resolvePythonEnvironment(externalPython),
    /external 后端仓库路径不存在/,
  );

  console.log('python environment tests passed');
} finally {
  if (previousRepoOverride === undefined) {
    delete process.env.AUTOWSGR_BACKEND_REPO;
  } else {
    process.env.AUTOWSGR_BACKEND_REPO = previousRepoOverride;
  }
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
}
