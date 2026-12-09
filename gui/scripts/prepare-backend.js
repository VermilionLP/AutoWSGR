/**
 * 把本仓库的 AutoWSGR 后端及全部运行依赖预装进内置 Python，并准备 EasyOCR 模型。
 * 运行: node scripts/prepare-backend.js（需先运行 prepare-python）
 *
 * 产物:
 *   python/site-packages/          后端 wheel + uv.lock 锁定的依赖 + GUI 额外依赖
 *   python/site-packages/.autowsgr-bundle.json   内置后端清单（版本、提交）
 *   ocr-models/*.pth               EasyOCR 模型，首次启动时复制到 ~/.EasyOCR/model
 *
 * 依赖版本以仓库根目录 uv.lock 为准（uv export --frozen），保证安装包与 CI 测试的
 * 依赖完全一致。可用 PIP_INDEX_URL 等 pip 环境变量切换镜像，用 AUTOWSGR_OCR_MIRROR
 * 选择模型下载源（github / modelscope / tencent，默认 github）。
 *
 * CUDA 版：`node scripts/prepare-backend.js --cuda`（或 `--cuda=cu134`，或环境变量
 * AUTOWSGR_TORCH_CUDA=cu132）。锁定依赖装好后，把 torch 换成 PyTorch 官方索引上的
 * 同版本 CUDA 构建（约多 2 GB），使 EasyOCR 可用 NVIDIA 显卡。torchvision 保持 PyPI
 * 版本（PyTorch 没有发布配套的 CUDA 版），EasyOCR 只在 torch 上用到 CUDA。
 */

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const GUI_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(GUI_ROOT, '..');
const PYTHON_EXE = path.join(GUI_ROOT, 'python', 'python.exe');
const SITE_PACKAGES = path.join(GUI_ROOT, 'python', 'site-packages');
const OCR_MODEL_DIR = path.join(GUI_ROOT, 'ocr-models');
const BUILD_DIR = path.join(GUI_ROOT, '.tmp', 'backend-build');
const MANIFEST_NAME = '.autowsgr-bundle.json';
const DEFAULT_CUDA_VARIANT = 'cu132';
const TORCH_CUDA_INDEX = 'https://download.pytorch.org/whl';

/** 解析 CUDA 选项：返回 null（CPU 版）或 PyTorch CUDA 变体名，如 cu132。 */
function resolveCudaVariant(argv = process.argv.slice(2), env = process.env) {
  let variant = null;
  for (const arg of argv) {
    if (arg === '--cuda') variant = DEFAULT_CUDA_VARIANT;
    else if (arg.startsWith('--cuda=')) variant = arg.slice('--cuda='.length);
  }
  if (!variant && env.AUTOWSGR_TORCH_CUDA) variant = env.AUTOWSGR_TORCH_CUDA;
  if (variant && !/^cu\d{3}$/.test(variant)) {
    throw new Error(`CUDA 变体应形如 cu132，收到: ${variant}`);
  }
  return variant;
}

/**
 * GUI 自身需要、但不在后端运行依赖里的包：
 * WSG-NCC（resource/wsg-ncc）使用 wgpu / rendercanvas / cffi，
 * 舰船资料库更新器（tools/ship_library）使用 requests / beautifulsoup4。
 * 与 electron/pythonEnv/dependencies.ts 的探测清单保持一致。
 */
const GUI_EXTRA_REQUIREMENTS = [
  'wgpu==0.32.0',
  'rendercanvas>=2.4,<3',
  'cffi>=1.17,<3',
  'requests>=2.32.5',
  'beautifulsoup4>=4.12.0',
];

function log(message) {
  console.log(message);
}

function run(command, args, options = {}) {
  log(`  > ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    windowsHide: true,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} 退出码 ${result.status}`);
  }
}

/** `pip install --user uv` 把 uv.exe 装到 %APPDATA%\Python\PythonXY\Scripts，该目录通常不在 PATH 上。 */
function userScriptsUvCandidates() {
  if (process.platform !== 'win32' || !process.env.APPDATA) return [];
  const root = path.join(process.env.APPDATA, 'Python');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => /^Python3\d+$/.test(name))
    .sort()
    .reverse()
    .map((name) => path.join(root, name, 'Scripts', 'uv.exe'))
    .filter((file) => fs.existsSync(file))
    .map((file) => [file, []]);
}

/** 优先使用 PATH 上的 uv，其次 `python -m uv`、`py -3 -m uv`，最后是用户级 pip 安装的 uv.exe。 */
function resolveUv() {
  const isWin = process.platform === 'win32';
  const candidates = [
    ['uv', []],
    [isWin ? 'python' : 'python3', ['-m', 'uv']],
    ...(isWin ? [['py', ['-3', '-m', 'uv']]] : []),
    ...userScriptsUvCandidates(),
  ];
  const tried = [];
  for (const [command, prefix] of candidates) {
    const probe = spawnSync(command, [...prefix, '--version'], { windowsHide: true });
    if (probe.status === 0) return { command, prefix };
    const reason = probe.error
      ? probe.error.code || probe.error.message
      : String(probe.stderr || '').trim().split(/\r?\n/).pop() || `退出码 ${probe.status}`;
    tried.push(`  ${[command, ...prefix].join(' ')} → ${reason}`);
  }
  throw new Error(
    `找不到 uv。请安装 uv（https://docs.astral.sh/uv/）或 \`pip install uv\`。已尝试：\n${tried.join('\n')}`,
  );
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function readBackendVersion() {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'autowsgr', '__init__.py'), 'utf8');
  const match = source.match(/__version__\s*=\s*['"]([^'"]+)['"]/);
  if (!match) throw new Error('无法从 autowsgr/__init__.py 读取版本号');
  return match[1];
}

function buildBackend(uv) {
  log('[1/4] 导出锁定依赖并构建后端 wheel…');
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const requirements = path.join(BUILD_DIR, 'requirements.txt');
  run(uv.command, [
    ...uv.prefix,
    'export',
    '--frozen',
    '--no-dev',
    '--no-hashes',
    '--no-emit-project',
    '--output-file',
    requirements,
  ], { cwd: REPO_ROOT });
  run(uv.command, [...uv.prefix, 'build', '--wheel', '--out-dir', BUILD_DIR], {
    cwd: REPO_ROOT,
  });
  const wheels = fs.readdirSync(BUILD_DIR).filter((name) => /^autowsgr-.*\.whl$/.test(name));
  if (wheels.length !== 1) {
    throw new Error(`应恰好生成一个 autowsgr wheel，实际: ${wheels.join(', ') || '无'}`);
  }
  return { requirements, wheel: path.join(BUILD_DIR, wheels[0]) };
}

function installIntoBundledPython({ requirements, wheel }) {
  log('[2/4] 安装后端与依赖到内置 Python…');
  if (!fs.existsSync(PYTHON_EXE)) {
    throw new Error(`缺少内置 Python: ${PYTHON_EXE}，请先运行 npm run prepare-python`);
  }
  // 每次从空目录安装，避免残留旧版本的包。
  fs.rmSync(SITE_PACKAGES, { recursive: true, force: true });
  fs.mkdirSync(SITE_PACKAGES, { recursive: true });
  run(PYTHON_EXE, [
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '--no-input',
    '--no-compile',
    '--target',
    SITE_PACKAGES,
    '--requirement',
    requirements,
    wheel,
    ...GUI_EXTRA_REQUIREMENTS,
  ], { cwd: GUI_ROOT });
}

/** 读取已安装的 torch 版本（不含 +cpu 等本地标签）。 */
function installedTorchVersion() {
  const info = fs.readdirSync(SITE_PACKAGES).find((name) => /^torch-[^-]+\.dist-info$/.test(name));
  if (!info) throw new Error('锁定依赖中没有 torch，无法安装 CUDA 版');
  return info.slice('torch-'.length, -'.dist-info'.length).split('+')[0];
}

function installCudaTorch(variant) {
  const version = installedTorchVersion();
  log(`[2b/4] 替换为 CUDA 版 PyTorch ${version}+${variant}（约 2 GB）…`);
  run(PYTHON_EXE, [
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '--no-input',
    '--no-compile',
    '--no-deps',
    '--upgrade',
    '--target',
    SITE_PACKAGES,
    '--index-url',
    `${TORCH_CUDA_INDEX}/${variant}`,
    `torch==${version}+${variant}`,
  ], { cwd: GUI_ROOT });
}

function verifyBundledBackend(cudaVariant) {
  log('[3/4] 校验内置后端可导入…');
  run(PYTHON_EXE, [
    '-X',
    'utf8',
    '-c',
    [
      'import autowsgr, fastapi, uvicorn, easyocr, maa, wgpu, rendercanvas, requests, bs4, torch',
      'from autowsgr.server.main import app',
      'print("autowsgr", autowsgr.__version__, "from", autowsgr.__file__)',
      'print("torch", torch.__version__, "cuda", torch.version.cuda)',
      // 只校验构建本身带 CUDA，不要求打包机器有显卡。
      ...(cudaVariant ? ['assert torch.version.cuda, "torch 不是 CUDA 构建"'] : []),
    ].join('; '),
  ], { cwd: GUI_ROOT });
}

function prepareOcrModels() {
  log('[4/4] 准备 EasyOCR 模型…');
  const mirror = process.env.AUTOWSGR_OCR_MIRROR || 'github';
  fs.mkdirSync(OCR_MODEL_DIR, { recursive: true });
  const script = [
    'import os, sys',
    'from autowsgr.vision.easyocr_models_cli import EXPECTED_MD5, MODEL_FILES, check_model_file, download_model_file',
    'dest, mirror = sys.argv[1], sys.argv[2]',
    'for name in MODEL_FILES:',
    '    target = os.path.join(dest, name)',
    '    if os.path.exists(target) and check_model_file(target, name):',
    '        print("ok", name); continue',
    '    tmp = target + ".tmp"',
    '    download_model_file(name, mirror, tmp, expected_md5=EXPECTED_MD5[name])',
    '    os.replace(tmp, target)',
    '    print("downloaded", name)',
  ].join('\n');
  run(PYTHON_EXE, ['-X', 'utf8', '-c', script, OCR_MODEL_DIR, mirror], { cwd: GUI_ROOT });
}

function writeManifest(cudaVariant) {
  const manifest = {
    schema_version: 1,
    autowsgr_version: readBackendVersion(),
    commit: gitCommit(),
    built_at: new Date().toISOString(),
    // GUI 据此提示能否使用 CUDA：cpu 或 PyTorch CUDA 变体（如 cu132）。
    torch_variant: cudaVariant ?? 'cpu',
  };
  fs.writeFileSync(
    path.join(SITE_PACKAGES, MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  log(`✓ 内置后端 ${manifest.autowsgr_version} (${manifest.commit ?? 'unknown commit'}, PyTorch ${manifest.torch_variant})`);
}

function main() {
  const cudaVariant = resolveCudaVariant();
  const uv = resolveUv();
  const artifacts = buildBackend(uv);
  installIntoBundledPython(artifacts);
  if (cudaVariant) installCudaTorch(cudaVariant);
  verifyBundledBackend(cudaVariant);
  prepareOcrModels();
  writeManifest(cudaVariant);
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
}

if (require.main !== module) {
  module.exports = { resolveCudaVariant };
} else try {
  main();
} catch (error) {
  console.error(`✗ 准备内置后端失败: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
