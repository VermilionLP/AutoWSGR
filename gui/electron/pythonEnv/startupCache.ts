/**
 * 内置后端启动前检查的结果缓存。
 *
 * 依赖检查、CUDA 探测和后端运行契约验证各要单独启动一次 Python 并导入
 * torch / autowsgr，合计 8–10 秒；而内置后端在两次 `prepare-backend` 之间不会变化。
 * 结果按“内置后端指纹 + 检查脚本内容”缓存，任一变化即重新检查。
 * 只缓存成功结果；外部后端或本地仓库覆盖（代码随时会改）不缓存。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getCtx } from './context';
import type { PythonEnvironment } from './environment';
import { localSitePackages } from './utils';

/** 缓存格式或检查语义变化时递增，使旧缓存全部失效。 */
const CACHE_SCHEMA = 1;
const CACHE_FILE = 'autowsgr-startup-checks.json';
/** CUDA 可用性可能因驱动更新改变，探测结果最多复用 7 天。 */
const GPU_PROBE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MANIFEST_NAME = '.autowsgr-bundle.json';

interface CacheEntry {
  value: unknown;
  storedAt: number;
}

interface CacheFile {
  schema: number;
  fingerprint: string;
  entries: Record<string, CacheEntry>;
}

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function cachePath(): string {
  return path.join(getCtx().getTempDir(), CACHE_FILE);
}

/**
 * 内置后端的指纹；不是内置后端（外部后端或本地仓库覆盖）时返回 null，表示不缓存。
 * 指纹包含 Python 路径、内置清单内容和 site-packages 目录的修改时间
 * （增删包会改变目录修改时间）。
 */
export function bundledBackendFingerprint(
  environment: PythonEnvironment,
  sitePackages: string = localSitePackages(),
): string | null {
  if (environment.startupMode !== 'managed' || environment.backendRoot) return null;
  try {
    const manifestPath = path.join(sitePackages, MANIFEST_NAME);
    const manifest = fs.readFileSync(manifestPath, 'utf-8');
    const siteStat = fs.statSync(sitePackages);
    const pythonStat = fs.statSync(environment.pythonCmd);
    return sha1(JSON.stringify([
      CACHE_SCHEMA,
      environment.identity,
      path.resolve(environment.pythonCmd).toLowerCase(),
      pythonStat.mtimeMs,
      manifest,
      siteStat.mtimeMs,
    ]));
  } catch {
    return null;
  }
}

function readCache(fingerprint: string): CacheFile | null {
  try {
    const data = JSON.parse(fs.readFileSync(cachePath(), 'utf-8')) as CacheFile;
    if (data?.schema !== CACHE_SCHEMA || data.fingerprint !== fingerprint) return null;
    if (!data.entries || typeof data.entries !== 'object') return null;
    return data;
  } catch {
    return null;
  }
}

/** 检查项的缓存键：检查名 + 检查脚本/参数内容，脚本改了就自动失效。 */
export function startupCheckKey(name: string, ...parts: unknown[]): string {
  return `${name}:${sha1(JSON.stringify(parts))}`;
}

/** 读取缓存的检查结果；没有、过期或指纹不符时返回 undefined。 */
export function readStartupCheck<T>(
  fingerprint: string | null,
  key: string,
  maxAgeMs = Number.POSITIVE_INFINITY,
  now: number = Date.now(),
): T | undefined {
  if (!fingerprint) return undefined;
  const entry = readCache(fingerprint)?.entries[key];
  if (!entry || now - entry.storedAt > maxAgeMs) return undefined;
  return entry.value as T;
}

/** 记录一次成功的检查结果；写入失败只影响下次启动速度。 */
export function writeStartupCheck(
  fingerprint: string | null,
  key: string,
  value: unknown,
  now: number = Date.now(),
): void {
  if (!fingerprint) return;
  const data: CacheFile = readCache(fingerprint)
    ?? { schema: CACHE_SCHEMA, fingerprint, entries: {} };
  data.entries[key] = { value, storedAt: now };
  try {
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify(data), 'utf-8');
  } catch { /* 缓存写入失败不影响启动。 */ }
}

/** 删除缓存（例如后端启动失败后，确保下次完整检查）。 */
export function clearStartupChecks(): void {
  try { fs.unlinkSync(cachePath()); } catch { /* 文件不存在。 */ }
}

export { GPU_PROBE_TTL_MS };
