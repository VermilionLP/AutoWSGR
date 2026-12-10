/**
 * 连接诊断包导出 IPC 与 DiagnosticsService。
 */
import type { SaveDialogOptions } from 'electron';
import type { DiagnosticsService } from '../services/DiagnosticsService';
import type { IpcRegistrar } from './IpcRegistrar';

export interface DiagnosticsIpcDependencies {
  dialog: {
    showSaveDialog(options: SaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }>;
  };
  diagnostics: DiagnosticsService;
  writeFile(filePath: string, content: Buffer): void;
}

/** 注册诊断包导出：只接收“是否附带截图”和调度器快照，文件路径由保存对话框决定。 */
export function registerDiagnosticsIpc(
  ipc: IpcRegistrar,
  dependencies: DiagnosticsIpcDependencies,
): void {
  ipc.handle('export-diagnostics', async (_event, rawOptions: unknown) => {
    const options = (rawOptions ?? {}) as { includeScreenshots?: unknown; schedulerSnapshot?: unknown };
    try {
      const archive = await dependencies.diagnostics.createArchive({
        includeScreenshots: options.includeScreenshots === true,
        schedulerSnapshot: options.schedulerSnapshot,
      });
      const selected = await dependencies.dialog.showSaveDialog({
        title: '导出诊断包',
        defaultPath: dependencies.diagnostics.archiveFileName(),
        filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
      });
      if (selected.canceled || !selected.filePath) {
        return { success: false, canceled: true };
      }
      dependencies.writeFile(selected.filePath, archive.content);
      return { success: true, path: selected.filePath, fileCount: archive.files.length };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
