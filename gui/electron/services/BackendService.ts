/**
 * 管理 Python 后端的环境、进程和日志。
 */
import * as path from 'path';
import * as fs from 'fs';
import {
  execFile,
  execSync,
  spawn,
  ChildProcess,
} from 'child_process';
import {
  GPU_PROBE_TTL_MS,
  buildBackendRuntimeEnvironment,
  bundledBackendFingerprint,
  clearStartupChecks,
  ensurePthFile,
  ensureSslCertForPython,
  findPython,
  readStartupCheck,
  resolveConfiguredCudaRoot,
  resolvePythonEnvironment,
  startupCheckKey,
  writeStartupCheck,
} from '../pythonEnv';
import {
  applyBackendRuntimeSettings,
  buildBackendBootstrap,
  GUI_PARENT_PID_ENV,
  buildBackendCapabilityProbe,
  selectBackendOcrGpuMode,
  selectBackendWsgNccGpu,
  type BackendOcrGpuMode,
  type ResolvedBackendOcrGpuMode,
} from './BackendRuntimeContract';
import { shutdownBackendProcess } from './BackendShutdownService';
import {
  bundledOcrModelDir,
  seedBundledOcrModels,
} from './OcrModelSeeder';
import {
  buildResourceEnvironment,
  SHIP_LIBRARY_ENV,
  STRENGTHEN_DATA_ENV,
  WSG_NCC_DATA_ENV,
  shipLibraryRoot,
  strengthenDataPath,
  wsgNccDataRoot,
  wsgNccPythonRoot,
  withResourcePythonBootstrap,
} from '../resourcePaths';

export { buildBackendRuntimeEnvironment } from '../pythonEnv';

export interface BackendContext {
  appRoot: () => string;
  userDataRoot: () => string;
  resourceRoot: () => string;
  BACKEND_PORT: number;
  sendToRenderer: (channel: string, ...args: unknown[]) => boolean;
}

let ctx: BackendContext;
let backendProcess: ChildProcess | null = null;
let backendStopPromise: Promise<void> | null = null;

/** 注入 Electron 运行时能力。 */
export function initBackend(context: BackendContext): void {
  ctx = context;
}

/** 返回当前后端进程；未启动或已退出时返回 null。 */
export function getBackendProcess(): ChildProcess | null {
  return backendProcess;
}

function readGuiSettings(): Record<string, unknown> {
  try {
    const settingsPath = path.join(
      ctx.userDataRoot(),
      'gui_settings.json',
    );
    if (!fs.existsSync(settingsPath)) return {};
    return JSON.parse(
      fs.readFileSync(settingsPath, 'utf-8'),
    ) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readOcrGpuModeFromSettings(): BackendOcrGpuMode {
  const value = readGuiSettings().ocr_gpu_mode;
  if (value === 'cpu' || value === 'cuda') return value;
  return 'auto';
}

function readCudaPathFromSettings(): string | null {
  const value = readGuiSettings().cuda_path;
  const cudaRoot = resolveConfiguredCudaRoot(value);
  if (
    typeof value === 'string'
    && value.trim()
    && !cudaRoot
  ) {
    console.warn(
      `[Backend] 忽略 cuda_path（未找到 Toolkit 或 CUDA Runtime DLL）: ${path.resolve(value.trim())}`,
    );
  }
  return cudaRoot;
}

function readSaveBackendScreenshotsFromSettings(): boolean {
  return readGuiSettings().save_backend_screenshots === true;
}

/** 使用后端实际运行环境解析 OCR 的自动/强制 CUDA 模式。 */
function resolveBackendOcrGpuMode(
  pythonCommand: string,
  requestedMode: BackendOcrGpuMode,
  cwd: string,
  processEnv: NodeJS.ProcessEnv,
  fingerprint: string | null = null,
): Promise<ResolvedBackendOcrGpuMode> {
  if (requestedMode === 'cpu') return Promise.resolve('cpu');

  const probe = [
    'import json',
    'try:',
    '    import torch',
    '    result = {',
    '        "available": bool(torch.cuda.is_available()),',
    '        "torch_version": str(torch.__version__),',
    '        "cuda_version": getattr(torch.version, "cuda", None),',
    '    }',
    'except Exception as exc:',
    '    result = {"available": False, "error": str(exc)}',
    'print(json.dumps(result, ensure_ascii=False))',
  ].join('\n');

  // CUDA 可用性取决于 Python 环境和 CUDA 路径；同一内置后端 7 天内复用探测结果。
  const cacheKey = startupCheckKey('gpu', probe, processEnv.PATH ?? '', processEnv.CUDA_PATH ?? '');
  const cachedAvailable = readStartupCheck<boolean>(fingerprint, cacheKey, GPU_PROBE_TTL_MS);
  if (cachedAvailable !== undefined) {
    try {
      return Promise.resolve(selectBackendOcrGpuMode(requestedMode, cachedAvailable));
    } catch { /* 强制 CUDA 但缓存为不可用：重新探测。 */ }
  }

  return new Promise((resolve, reject) => {
    execFile(
      pythonCommand,
      ['-X', 'utf8', '-c', probe],
      {
        cwd,
        windowsHide: true,
        timeout: 20000,
        encoding: 'utf8',
        env: processEnv,
      },
      (error, stdout, stderr) => {
        let detail = String(stderr || error?.message || '').trim();
        let available = false;
        if (!error) {
          try {
            const output = String(stdout)
              .trim()
              .split(/\r?\n/)
              .filter(Boolean)
              .at(-1);
            const result = JSON.parse(output || '{}') as {
              available?: boolean;
              torch_version?: string;
              cuda_version?: string | null;
              error?: string;
            };
            available = result.available === true;
            writeStartupCheck(fingerprint, cacheKey, available);
            detail = result.error
              ?? `PyTorch ${result.torch_version ?? 'unknown'}, CUDA ${
                result.cuda_version ?? '不可用'
              }`;
          } catch (parseError) {
            detail = parseError instanceof Error
              ? parseError.message
              : String(parseError);
          }
        }

        try {
          resolve(selectBackendOcrGpuMode(requestedMode, available));
        } catch {
          reject(new Error(
            `已强制使用 CUDA，但后端运行环境未检测到可用 CUDA：${detail || '无检测结果'}`,
          ));
          return;
        }
        if (!available) {
          console.warn(
            `[Backend] 未检测到可用 CUDA，OCR 自动切换为 CPU: ${detail || '无检测结果'}`,
          );
        }
      },
    );
  });
}

/** 启动前验证后端来源、服务入口和正式运行设置契约。 */
function verifyBackendRuntimeContract(
  pythonCommand: string,
  environment: ReturnType<typeof resolvePythonEnvironment>,
  cwd: string,
  processEnv: NodeJS.ProcessEnv,
  fingerprint: string | null = null,
): Promise<boolean> {
  const probe = withResourcePythonBootstrap(
    buildBackendCapabilityProbe(environment),
  );
  // 契约只取决于后端代码和检查脚本本身；同一内置后端验证通过一次即可。
  const cacheKey = startupCheckKey('contract', probe);
  if (readStartupCheck<boolean>(fingerprint, cacheKey) === true) {
    return Promise.resolve(true);
  }
  return new Promise((resolve, reject) => {
    execFile(
      pythonCommand,
      ['-X', 'utf8', '-c', probe],
      {
        cwd,
        windowsHide: true,
        timeout: 30000,
        encoding: 'utf8',
        env: processEnv,
      },
      (error, stdout, stderr) => {
        if (!error) {
          const message = String(stdout).trim();
          if (message) console.log(`[Backend] ${message}`);
          writeStartupCheck(fingerprint, cacheKey, true);
          resolve(false);
          return;
        }
        const detail = String(stderr || stdout || error.message)
          .trim()
          .slice(-2000);
        reject(new Error(
          `后端版本或能力不兼容，已阻止启动：${detail || error.message}`,
        ));
      },
    );
  });
}

/** 使用当前唯一 Python 环境启动 AutoWSGR 后端。 */
export async function startBackend(): Promise<void> {
  const pythonCmd = await findPython();
  if (!pythonCmd) {
    throw new Error('找不到兼容的 Python（需要 3.12 或 3.13）');
  }
  const environment = resolvePythonEnvironment(pythonCmd);
  if (environment.useLocalSite) ensurePthFile();
  const fingerprint = bundledBackendFingerprint(environment);

  const certFile = await ensureSslCertForPython(pythonCmd);
  if (certFile) console.log(`[Backend] TLS cert: ${certFile}`);
  else {
    console.warn(
      '[Backend] WARNING 未检测到 TLS 根证书，HTTPS 请求可能失败',
    );
  }

  const cwd = ctx.appRoot();
  const localBackendRepo = environment.backendRoot;
  const requestedOcrGpuMode = readOcrGpuModeFromSettings();
  const configuredCudaRoot = readCudaPathFromSettings();
  const saveBackendScreenshots = readSaveBackendScreenshotsFromSettings();
  const bootstrap = withResourcePythonBootstrap(buildBackendBootstrap(
    environment,
    ctx.BACKEND_PORT,
  ));
  if (localBackendRepo) {
    console.log(`[Backend] 使用本地后端仓库: ${localBackendRepo}`);
    ctx.sendToRenderer(
      'backend-log',
      `[GUI] 使用本地后端仓库: ${localBackendRepo}`,
    );
  } else {
    ctx.sendToRenderer(
      'backend-log',
      '[GUI] 未启用本地后端仓库覆盖，使用 site-packages 中的 autowsgr',
    );
  }
  ctx.sendToRenderer(
    'backend-log',
    `[GUI] CUDA 路径: ${configuredCudaRoot ?? '系统自动检测'}`,
  );
  ctx.sendToRenderer(
    'backend-log',
    `[GUI] 保存识别异常截图: ${saveBackendScreenshots ? '开启' : '关闭'}`,
  );

  const adbDir = path.join(ctx.appRoot(), 'adb');
  const cudaEnv = buildBackendRuntimeEnvironment(
    environment,
    configuredCudaRoot,
  );
  const envPath = cudaEnv.PATH || '';
  const pathWithAdb = fs.existsSync(adbDir)
    ? `${adbDir}${path.delimiter}${envPath}`
    : envPath;
  const runtimeEnv = {
    ...cudaEnv,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PATH: pathWithAdb,
  };
  const resolvedOcrGpuMode = await resolveBackendOcrGpuMode(
    pythonCmd,
    requestedOcrGpuMode,
    cwd,
    runtimeEnv,
    fingerprint,
  );
  ctx.sendToRenderer(
    'backend-log',
    `[GUI] OCR 加速模式: ${requestedOcrGpuMode}${
      requestedOcrGpuMode === 'auto'
        ? ` -> ${resolvedOcrGpuMode}`
        : ''
    }`,
  );
  const wsgNccGpu = selectBackendWsgNccGpu(requestedOcrGpuMode);
  ctx.sendToRenderer(
    'backend-log',
    `[GUI] WSG-NCC WebGPU: ${wsgNccGpu ? '尝试启用（不可用时自动回退 CPU）' : '关闭'}`,
  );
  const resourceEnv = buildResourceEnvironment(
    runtimeEnv,
    ctx.resourceRoot(),
  );
  console.log(
    `[Backend] ${SHIP_LIBRARY_ENV}=${shipLibraryRoot(ctx.resourceRoot())}`,
  );
  console.log(
    `[Backend] ${STRENGTHEN_DATA_ENV}=${strengthenDataPath(ctx.resourceRoot())}`,
  );
  console.log(
    `[Backend] ${WSG_NCC_DATA_ENV}=${wsgNccDataRoot(ctx.resourceRoot())}`,
  );
  console.log(
    `[Backend] WSG-NCC Python runtime=${wsgNccPythonRoot(ctx.resourceRoot())}`,
  );
  const backendEnv = {
    ...applyBackendRuntimeSettings(
      resourceEnv,
      {
        ocrGpuMode: resolvedOcrGpuMode,
        wsgNccGpu,
        saveImages: saveBackendScreenshots,
      },
    ),
    // 后端随 GUI 进程退出（含 GUI 崩溃），见 buildBackendBootstrap。
    [GUI_PARENT_PID_ENV]: String(process.pid),
  };

  try {
    const seeded = seedBundledOcrModels(bundledOcrModelDir(ctx.resourceRoot()));
    if (seeded.copied.length > 0) {
      ctx.sendToRenderer(
        'backend-log',
        `[GUI] 已安装内置 OCR 模型: ${seeded.copied.join(', ')}`,
      );
    }
  } catch (error: unknown) {
    // 复制失败时后端仍会按原逻辑联网下载模型，不阻断启动。
    console.warn(
      `[Backend] 内置 OCR 模型复制失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const contractFromCache = await verifyBackendRuntimeContract(
    pythonCmd,
    environment,
    cwd,
    backendEnv,
    fingerprint,
  );
  ctx.sendToRenderer(
    'backend-log',
    contractFromCache
      ? '[GUI] 后端运行契约验证通过（内置后端未变化，沿用上次结果）'
      : '[GUI] 后端运行契约验证通过',
  );

  // MuMu 多开实例不会自动被 ADB 发现，因此启动前主动连接。
  try {
    const cfgPath = path.join(ctx.userDataRoot(), 'usersettings.yaml');
    if (fs.existsSync(cfgPath)) {
      const cfgText = fs.readFileSync(cfgPath, 'utf-8');
      const serialMatch = cfgText.match(/serial:\s*(\S+)/);
      if (serialMatch) {
        const serial = serialMatch[1];
        const adbExe = path.join(adbDir, 'adb.exe');
        const adbCmd = fs.existsSync(adbExe) ? adbExe : 'adb';
        execSync(`"${adbCmd}" connect ${serial}`, {
          windowsHide: true,
          timeout: 5000,
          stdio: 'pipe',
        });
        console.log(`[Backend] ADB connect ${serial} 完成`);
      }
    }
  } catch (error: unknown) {
    const message = error instanceof Error
      ? error.message
      : String(error);
    console.warn(`[Backend] ADB connect 失败 (非致命): ${message}`);
  }

  const spawnedProcess = spawn(
    pythonCmd,
    ['-X', 'utf8', '-c', bootstrap],
    {
      cwd,
      windowsHide: true,
      stdio: 'pipe',
      env: backendEnv,
    },
  );
  backendProcess = spawnedProcess;

  const CYAN = '\x1b[36m';
  const RED = '\x1b[31m';
  const YELLOW = '\x1b[33m';
  const GREEN = '\x1b[32m';
  const DIM = '\x1b[2m';
  const RESET = '\x1b[0m';

  const colorLine = (line: string): string => {
    if (/\bERROR\b/i.test(line)) return `${RED}${line}${RESET}`;
    if (/\bWARNING\b/i.test(line)) return `${YELLOW}${line}${RESET}`;
    if (/\bINFO\b/i.test(line)) return `${GREEN}${line}${RESET}`;
    if (/\bDEBUG\b/i.test(line)) return `${DIM}${line}${RESET}`;
    return `${CYAN}${line}${RESET}`;
  };

  const LOGURU_LINE_RE = /^\d{2}:\d{2}:\d{2}\.\d{3}\s*\|/;
  let skipMultiline = false;

  const handleOutput = (data: Buffer) => {
    for (const line of data.toString('utf-8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      console.log(`${CYAN}[Backend]${RESET} ${colorLine(trimmed)}`);

      const isNewEntry = LOGURU_LINE_RE.test(trimmed);
      if (isNewEntry) {
        skipMultiline = /\bDEBUG\b/i.test(trimmed);
      }
      if (skipMultiline) continue;
      if (
        /"(?:GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD)\s+\//.test(trimmed)
      ) {
        continue;
      }
      ctx.sendToRenderer('backend-log', trimmed);
    }
  };
  spawnedProcess.stdout?.on('data', handleOutput);
  spawnedProcess.stderr?.on('data', handleOutput);
  spawnedProcess.on('error', (error) => {
    console.error('[Backend] 启动失败:', error.message);
    if (backendProcess === spawnedProcess) backendProcess = null;
  });
  spawnedProcess.on('close', (code) => {
    console.log(`[Backend] 进程退出, code=${code}`);
    // 非正常退出（且不是我们主动停止）时清除检查缓存，下次启动重新完整检查。
    if (code !== 0 && code !== null && !backendStopPromise) clearStartupChecks();
    if (backendProcess === spawnedProcess) backendProcess = null;
  });
}

/** 停止后端任务和完整进程树，并等待操作系统确认进程退出。 */
export async function stopBackend(): Promise<void> {
  if (backendStopPromise) return backendStopPromise;
  const activeProcess = backendProcess;
  if (!activeProcess) return;
  if (
    activeProcess.exitCode !== null
    || activeProcess.signalCode !== null
  ) {
    if (backendProcess === activeProcess) backendProcess = null;
    return;
  }

  backendStopPromise = shutdownBackendProcess(
    activeProcess,
    { backendPort: ctx.BACKEND_PORT },
  ).finally(() => {
    if (
      backendProcess === activeProcess
      && (
        activeProcess.exitCode !== null
        || activeProcess.signalCode !== null
      )
    ) {
      backendProcess = null;
    }
    backendStopPromise = null;
  });
  return backendStopPromise;
}
