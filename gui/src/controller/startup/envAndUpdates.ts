/** 编排运行环境检查和 GUI 更新检查。 */
import type { StartupGateway } from '../../adapter/IpcAdapter.js';
import { browserStorageStore } from '../../adapter/StorageAdapter.js';
import { Logger } from '../../utils/Logger';

function getUpdateMode(bridge?: StartupGateway): 'auto' | 'manual' {
  const fromBridge = bridge?.getUpdateMode?.();
  if (fromBridge === 'manual') return 'manual';
  if (fromBridge === 'auto') return 'auto';
  try {
    return browserStorageStore.get('updateMode') === 'manual'
      ? 'manual'
      : 'auto';
  } catch {
    return 'auto';
  }
}

/**
 * 检查运行环境。后端与依赖随安装包内置，缺失时不再联网安装，
 * 而是提示用户修复安装（托管模式）或同步本地后端环境（调试模式）。
 */
export async function checkAndPrepareEnv(
  bridge: StartupGateway,
): Promise<boolean> {
  Logger.info('正在检查运行环境…');

  const env = await bridge.checkEnvironment();
  if (env.allReady) return true;

  const external = bridge.getBackendStartupMode?.() === 'external';
  if (!env.pythonCmd) {
    Logger.error(
      external
        ? '未找到兼容的 Python（需要 3.12 或 3.13），请检查调试设置中的 Python 路径'
        : '内置 Python 缺失，安装可能已损坏，请重新运行安装程序',
    );
    return false;
  }
  Logger.error(
    external
      ? `本地后端环境缺少依赖: ${env.missingPackages.join(', ')}。请在仓库根目录运行 uv sync`
      : `内置后端不完整（缺少 ${env.missingPackages.join(', ')}），请重新运行安装程序`,
  );
  return false;
}

/** 检查更新 (非阻塞, 仅日志提示) */
export async function checkForUpdates(
  bridge: StartupGateway,
): Promise<void> {
  const updateMode = getUpdateMode(bridge);

  initGuiAutoUpdate(bridge);
  if (updateMode === 'manual') {
    Logger.info('当前为手动更新模式，已跳过启动自动更新检查');
    return;
  }
}

/** 初始化 GUI 自动更新监听 + 首次检查 */
function initGuiAutoUpdate(bridge: StartupGateway): void {
  if (!bridge.onUpdateStatus) return;

  bridge.onUpdateStatus((status) => {
    switch (status.status) {
      case 'available':
        Logger.info(
          `发现 GUI 新版本 v${status.version}，等待用户选择更新时间`,
        );
        break;
      case 'downloading':
        Logger.info('GUI 更新正在后台静默下载并校验');
        break;
      case 'downloaded':
        Logger.info(`GUI v${status.version} 已准备完成，等待选择重启时间`);
        break;
      case 'deferred':
        Logger.info(`GUI v${status.version} 将在下次打开前更新，当前任务继续运行`);
        break;
      case 'installing':
        Logger.info(status.message);
        break;
      case 'error':
        Logger.warn(`GUI 更新检查失败: ${status.message || '未知错误'}`);
        break;
    }
  });

  setTimeout(() => {
    if (getUpdateMode(bridge) === 'manual') return;
    bridge.checkGuiUpdates?.().catch(() => {});
  }, 5000);
}
