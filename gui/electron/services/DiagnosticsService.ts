/**
 * 生成诊断包 ZIP，方便用户反馈问题。
 *
 * 内容：最近几天的 GUI 日志与后端日志、usersettings.yaml、gui_settings.json、
 * 版本与系统信息、调度器快照；识别截图仅在用户勾选时附带（可能包含游戏昵称等信息）。
 * 文本文件中的用户主目录路径替换为 %USERPROFILE%，避免带出 Windows 用户名。
 * 只读取固定目录下的文件，不接受 Renderer 传入路径。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import JSZip from 'jszip';

export interface DiagnosticsOptions {
  includeScreenshots: boolean;
  /** Renderer 读取的调度器快照（JSON 可序列化对象），可为空。 */
  schedulerSnapshot?: unknown;
}

export interface DiagnosticsArchive {
  content: Buffer;
  files: string[];
}

export interface DiagnosticsDependencies {
  userDataRoot(): string;
  /** 后端工作目录；后端日志写在其下的 logs/。 */
  appRoot(): string;
  appVersion(): string;
  /** 内置后端清单（版本、构建提交），没有时返回 null。 */
  bundledBackend(): unknown;
  homeDir?: string;
  now?: () => Date;
}

const LOG_DAYS = 3;
const MAX_SCREENSHOTS = 20;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set(['.log', '.txt', '.yaml', '.yml', '.json']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.bmp']);

interface FoundFile {
  absolute: string;
  mtimeMs: number;
  size: number;
}

function walk(root: string): FoundFile[] {
  if (!fs.existsSync(root)) return [];
  const found: FoundFile[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(absolute);
      } else if (entry.isFile()) {
        const stat = fs.statSync(absolute);
        found.push({ absolute, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }
  }
  return found;
}

function toArchivePath(root: string, file: string, prefix: string): string {
  return `${prefix}/${path.relative(root, file).split(path.sep).join('/')}`;
}

export class DiagnosticsService {
  private readonly homeDir: string;
  private readonly now: () => Date;

  constructor(private readonly dependencies: DiagnosticsDependencies) {
    this.homeDir = dependencies.homeDir ?? os.homedir();
    this.now = dependencies.now ?? (() => new Date());
  }

  /** 诊断包默认文件名：AutoWSGR-诊断-YYYYMMDD-HHMM.zip */
  archiveFileName(): string {
    const d = this.now();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `AutoWSGR-诊断-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
      + `-${pad(d.getHours())}${pad(d.getMinutes())}.zip`;
  }

  /** 把用户主目录替换为 %USERPROFILE%（兼容反斜杠、正斜杠和 JSON 转义写法）。 */
  sanitize(text: string): string {
    if (!this.homeDir) return text;
    const variants = new Set([
      this.homeDir,
      this.homeDir.split(path.sep).join('/'),
      this.homeDir.split(path.sep).join('\\\\'),
    ]);
    let result = text;
    for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
      if (!variant) continue;
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      result = result.replace(new RegExp(escaped, 'gi'), '%USERPROFILE%');
    }
    return result;
  }

  async createArchive(options: DiagnosticsOptions): Promise<DiagnosticsArchive> {
    const zip = new JSZip();
    const files: string[] = [];
    const cutoff = this.now().getTime() - LOG_DAYS * 24 * 60 * 60 * 1000;

    const addFile = (archivePath: string, file: FoundFile) => {
      if (file.size > MAX_FILE_BYTES) return;
      const extension = path.extname(file.absolute).toLowerCase();
      const content = fs.readFileSync(file.absolute);
      zip.file(
        archivePath,
        TEXT_EXTENSIONS.has(extension) ? this.sanitize(content.toString('utf-8')) : content,
      );
      files.push(archivePath);
    };

    const userData = this.dependencies.userDataRoot();
    const guiLogs = path.join(userData, 'logs');
    for (const file of walk(guiLogs)) {
      if (file.mtimeMs >= cutoff && TEXT_EXTENSIONS.has(path.extname(file.absolute).toLowerCase())) {
        addFile(toArchivePath(guiLogs, file.absolute, 'gui-logs'), file);
      }
    }

    const backendLogs = path.join(this.dependencies.appRoot(), 'logs');
    const backendFiles = walk(backendLogs);
    for (const file of backendFiles) {
      const extension = path.extname(file.absolute).toLowerCase();
      if (file.mtimeMs >= cutoff && TEXT_EXTENSIONS.has(extension)) {
        addFile(toArchivePath(backendLogs, file.absolute, 'backend-logs'), file);
      }
    }
    if (options.includeScreenshots) {
      backendFiles
        .filter(file => IMAGE_EXTENSIONS.has(path.extname(file.absolute).toLowerCase()))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_SCREENSHOTS)
        .forEach(file => addFile(toArchivePath(backendLogs, file.absolute, 'screenshots'), file));
    }

    for (const name of ['usersettings.yaml', 'gui_settings.json']) {
      const absolute = path.join(userData, name);
      if (fs.existsSync(absolute)) {
        const stat = fs.statSync(absolute);
        addFile(`config/${name}`, { absolute, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }

    const info = {
      generated_at: this.now().toISOString(),
      gui_version: this.dependencies.appVersion(),
      bundled_backend: this.dependencies.bundledBackend(),
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      log_days: LOG_DAYS,
      includes_screenshots: options.includeScreenshots,
    };
    zip.file('info.json', `${JSON.stringify(info, null, 2)}\n`);
    files.push('info.json');
    if (options.schedulerSnapshot !== undefined && options.schedulerSnapshot !== null) {
      zip.file(
        'scheduler-snapshot.json',
        this.sanitize(`${JSON.stringify(options.schedulerSnapshot, null, 2)}\n`),
      );
      files.push('scheduler-snapshot.json');
    }

    const content = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    return { content, files };
  }
}
