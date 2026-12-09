/**
 * 检查 VC++、Python 和依赖包是否就绪。
 *
 * 托管模式下 Python、AutoWSGR 后端及全部依赖随安装包内置（scripts/prepare-backend.js），
 * 这里只做只读检查，不联网、不安装；缺失即视为安装损坏，由渲染层提示用户重新安装。
 * 调试（external）模式使用开发者自己的 Python 和仓库后端，同样只检查不安装。
 */
import * as path from 'path';
import * as fs from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import { getCtx, setCachedPythonCmd } from './context';
import { findPython } from './finder';
import {
  type EnvCheckResult,
  ensurePthFile,
  localSitePackages,
  ensureSslCertForPython,
} from './utils';
import {
  buildPythonProcessEnv,
  type PythonEnvironment,
  resolvePythonEnvironment,
} from './environment';
import { PYTHON_DEPENDENCY_SPECS } from './dependencies';
import {
  bundledBackendFingerprint,
  readStartupCheck,
  startupCheckKey,
  writeStartupCheck,
} from './startupCache';

const execAsync = promisify(exec);

/** prepare-backend.js 写入的内置后端清单文件名。 */
export const BUNDLED_BACKEND_MANIFEST = '.autowsgr-bundle.json';

// VC++ Redistributable

/** 检查并安装 VC++ Redistributable（安装包自带离线安装程序）。 */
async function ensureVCRedist(): Promise<void> {
  const ctx = getCtx();
  // system32 中存在 vcruntime140.dll 即视为已安装。
  const systemRoot = process.env.SystemRoot
    || process.env.SYSTEMROOT
    || process.env.WINDIR;
  if (
    systemRoot
    && fs.existsSync(path.join(systemRoot, 'System32', 'vcruntime140.dll'))
  ) {
    return;
  }

  ctx.sendProgress('Microsoft Visual C++ Redistributable is not installed, this may lead to the DLL load failure.');
  const redistExe = path.join(ctx.appRoot(), 'redist', 'vc_redist.x64.exe');
  if (!fs.existsSync(redistExe)) {
    ctx.sendProgress(`It can be downloaded at https://aka.ms/vs/17/release/vc_redist.x64.exe`);
    return;
  }

  ctx.sendProgress('正在安装 Visual C++ Redistributable…');
  try {
    await execAsync(`"${redistExe}" /install /quiet /norestart`, { windowsHide: true, timeout: 120000 });
    ctx.sendProgress('Visual C++ Redistributable 安装完成 ✓');
  } catch {
    ctx.sendProgress('WARNING VC++ Redistributable 安装失败，请手动运行 redist\\vc_redist.x64.exe');
  }
}

/** 读取内置后端清单，用于日志展示；缺失或损坏时返回 null。 */
export function readBundledBackendManifest(
  sitePackages: string = localSitePackages(),
): { autowsgr_version: string; commit: string | null } | null {
  try {
    const data = JSON.parse(
      fs.readFileSync(path.join(sitePackages, BUNDLED_BACKEND_MANIFEST), 'utf-8'),
    );
    if (data && typeof data.autowsgr_version === 'string') {
      return {
        autowsgr_version: data.autowsgr_version,
        commit: typeof data.commit === 'string' ? data.commit : null,
      };
    }
  } catch { /* 清单缺失时只影响日志。 */ }
  return null;
}

/** 内置 PyTorch 的构建信息：版本与 CUDA 版本（CPU 版为 null）；未安装时返回 null。 */
export interface BundledTorchInfo {
  version: string;
  cuda: string | null;
}

/** 直接读取 torch/version.py，不启动 Python（手动替换的 CUDA 版也能识别）。 */
export function readBundledTorchInfo(
  sitePackages: string = localSitePackages(),
): BundledTorchInfo | null {
  try {
    const text = fs.readFileSync(path.join(sitePackages, 'torch', 'version.py'), 'utf-8');
    const version = text.match(/^__version__\s*=\s*['"]([^'"]+)['"]/m)?.[1];
    if (!version) return null;
    const cuda = text.match(/^cuda\s*(?::[^=]*)?=\s*['"]([^'"]+)['"]/m)?.[1] ?? null;
    return { version, cuda };
  } catch {
    return null;
  }
}

type CoreDepProbeResult = Record<
  (typeof PYTHON_DEPENDENCY_SPECS)[number]['key'],
  boolean
> & { autowsgr: string | null };

/** 检查核心依赖是否可导入，且 autowsgr 来自当前环境声明的唯一来源。 */
async function probeCoreDependencies(
  environment: PythonEnvironment,
): Promise<CoreDepProbeResult | null> {
  const ctx = getCtx();
  const { backendRoot, pythonCmd, useLocalSite } = environment;
  const expectedRoot = backendRoot || environment.localSite;
  const pythonPath = (value: string): string => value
    .replace(/\\/g, '/')
    .replace(/'/g, "\\'");
  const checkScript = path.join(ctx.getTempDir(), 'autowsgr_depcheck.py');
  const scriptLines = [
    'import json, sys, site',
    ...(useLocalSite
      ? [
          `sp = '${pythonPath(localSitePackages())}'`,
          'sys.path.insert(0, sp)',
          'site.addsitedir(sp)',
        ]
      : []),
    ...(backendRoot
      ? [
          `repo = '${pythonPath(backendRoot)}'`,
          'sys.path.insert(0, repo)',
        ]
      : []),
    'r = {}',
    `checks = ${JSON.stringify(
      PYTHON_DEPENDENCY_SPECS.map(
        dependency => [dependency.key, dependency.importName],
      ),
    )}`,
    'for key, mod in checks:',
    '    try:',
    '        __import__(mod); r[key] = True',
    '    except Exception:',
    '        r[key] = False',
    'try:',
    '    import autowsgr',
    '    r["autowsgr"] = getattr(autowsgr, "__version__", "source")',
    '    r["autowsgr_path"] = autowsgr.__file__',
    'except Exception:',
    '    r["autowsgr"] = None',
    '    r["autowsgr_path"] = None',
    'print(json.dumps(r))',
  ];
  const fingerprint = bundledBackendFingerprint(environment);
  const cacheKey = startupCheckKey('deps', scriptLines);
  const cached = readStartupCheck<CoreDepProbeResult>(fingerprint, cacheKey);
  if (cached) return cached;

  fs.writeFileSync(checkScript, scriptLines.join('\n'), 'utf-8');

  try {
    const { stdout: depOut } = await execAsync(
      `"${pythonCmd}" "${checkScript}"`,
      {
        windowsHide: true,
        timeout: 60000,
        env: buildPythonProcessEnv(environment),
      },
    );
    const depResult = JSON.parse(depOut.trim());
    const autowsgrPath = typeof depResult.autowsgr_path === 'string'
      ? path.resolve(depResult.autowsgr_path)
      : '';
    const relativePath = autowsgrPath
      ? path.relative(path.resolve(expectedRoot), autowsgrPath)
      : '';
    const usesExpectedAutowsgr = autowsgrPath !== ''
      && relativePath !== '..'
      && !relativePath.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relativePath);
    if (depResult.autowsgr != null && !usesExpectedAutowsgr) {
      ctx.sendProgress(
        `WARNING 忽略来源不正确的 autowsgr: ${autowsgrPath}`,
      );
    }
    const result = {
      autowsgr: depResult.autowsgr == null || !usesExpectedAutowsgr
        ? null
        : String(depResult.autowsgr),
    } as CoreDepProbeResult;
    for (const dependency of PYTHON_DEPENDENCY_SPECS) {
      result[dependency.key] = Boolean(depResult[dependency.key]);
    }
    const complete = result.autowsgr !== null
      && PYTHON_DEPENDENCY_SPECS.every(dependency => result[dependency.key]);
    if (complete) writeStartupCheck(fingerprint, cacheKey, result);
    return result;
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(checkScript); } catch { /* 忽略清理失败。 */ }
  }
}

function environmentSourceMessage(
  environment: PythonEnvironment,
): string {
  return `运行环境来源: 后端 ${environment.startupMode}, Python ${environment.pythonSource} (${environment.pythonCmd})`;
}

/** 检查 Python 环境和所需包（只读，不安装）。 */
export async function checkEnvironment(): Promise<EnvCheckResult> {
  const ctx = getCtx();
  ctx.sendProgress('正在检查运行环境…');
  await ensureVCRedist();

  const pythonCmd = await findPython();
  if (!pythonCmd) {
    ctx.sendProgress('WARNING 未找到兼容的 Python（需要 3.12 或 3.13）');
    return { pythonCmd: null, pythonVersion: null, missingPackages: [], allReady: false };
  }
  setCachedPythonCmd(pythonCmd);

  let environment: PythonEnvironment;
  try {
    environment = resolvePythonEnvironment(pythonCmd);
  } catch (error) {
    ctx.sendProgress(
      `ERROR ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      pythonCmd,
      pythonVersion: null,
      missingPackages: ['autowsgr'],
      allReady: false,
    };
  }
  ctx.sendProgress(environmentSourceMessage(environment));
  if (environment.useLocalSite) ensurePthFile();

  const certFile = await ensureSslCertForPython(pythonCmd);
  if (certFile) ctx.sendProgress(`TLS 证书已就绪: ${certFile}`);
  else ctx.sendProgress('WARNING 未检测到 TLS 根证书，后续联网操作可能失败');

  let pythonVersion: string | null = null;
  try {
    const { stdout } = await execAsync(`"${pythonCmd}" --version`, { windowsHide: true });
    pythonVersion = stdout.trim();
    ctx.sendProgress(`${pythonVersion} ✓`);
  } catch { /* 版本读取失败时保留空值。 */ }

  ctx.sendProgress('正在检查依赖包…');
  const missingPackages: string[] = [];
  const depResult = await probeCoreDependencies(environment);
  if (!depResult) {
    missingPackages.push(
      ...PYTHON_DEPENDENCY_SPECS.map(dependency => dependency.packageName),
      'autowsgr',
    );
    ctx.sendProgress('  依赖检查失败');
  } else {
    for (const dependency of PYTHON_DEPENDENCY_SPECS) {
      if (depResult[dependency.key]) {
        ctx.sendProgress(`  ${dependency.packageName} ✓`);
      } else {
        missingPackages.push(dependency.packageName);
        ctx.sendProgress(`  ${dependency.packageName} ✗`);
      }
    }
    if (depResult.autowsgr != null) {
      ctx.sendProgress(`  autowsgr ${depResult.autowsgr} ✓`);
    } else {
      missingPackages.push('autowsgr');
      ctx.sendProgress('  autowsgr ✗');
    }
  }

  const allReady = missingPackages.length === 0;
  if (allReady) {
    if (environment.startupMode === 'managed') {
      const manifest = readBundledBackendManifest();
      if (manifest) {
        const commit = manifest.commit ? ` @ ${manifest.commit.slice(0, 8)}` : '';
        ctx.sendProgress(`内置后端 ${manifest.autowsgr_version}${commit} ✓`);
        const torch = readBundledTorchInfo();
        if (torch) {
          ctx.sendProgress(
            torch.cuda
              ? `PyTorch ${torch.version}（CUDA ${torch.cuda}，可用 NVIDIA 显卡加速文字识别）`
              : `PyTorch ${torch.version}（CPU 版，文字识别不能使用 CUDA）`,
          );
        }
      }
    }
    const builtinAdb = path.join(ctx.appRoot(), 'adb', 'adb.exe');
    ctx.sendProgress(
      fs.existsSync(builtinAdb)
        ? 'ADB (内置) ✓'
        : 'ADB (内置) ✗  将使用模拟器自带 ADB',
    );
    ctx.sendProgress('依赖检查通过 ✓');
  }

  return {
    pythonCmd,
    pythonVersion,
    missingPackages,
    allReady,
  };
}
