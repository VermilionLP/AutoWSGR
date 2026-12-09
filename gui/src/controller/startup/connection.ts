/** 检测后端可用性并管理启动阶段的连接等待。 */
/**
 * connection —— 后端连接与系统启动逻辑。
 */
import type { StartupHost } from '../contracts.js';
import { ERROR_ACTION_LABELS } from '../../shared/errorHints.js';
import { Logger } from '../../utils/Logger';
import { showChoice } from '../../view/shared/DialogHelper';

/** 等待后端 HTTP 服务就绪, 然后启动系统 */
export function waitForBackendAndConnect(host: StartupHost, retries = 30): void {
  host.scheduler.ping().then((alive) => {
    if (alive) {
      // 先订阅调度器事件，模拟器未连接时队列也能正常显示和编辑。
      host.scheduler.connect();
      Logger.info('后端服务就绪，正在连接模拟器…');
      void startSystem(host, { interactive: true });
    } else if (retries > 0) {
      setTimeout(() => waitForBackendAndConnect(host, retries - 1), 1000);
    } else {
      Logger.error('后端服务启动超时，请检查 Python 环境');
      host.renderMain();
    }
  }).catch(() => {
    if (retries > 0) {
      setTimeout(() => waitForBackendAndConnect(host, retries - 1), 1000);
    } else {
      Logger.error('后端连接失败');
      host.renderMain();
    }
  });
}

/**
 * 启动失败时提示原因、建议和处理按钮。
 * 仅首次启动弹出对话框；保存设置、心跳重连等后续尝试只写入日志面板，避免反复打断。
 */
function reportStartFailure(host: StartupHost, interactive: boolean): void {
  const notice = host.scheduler.lastStartError;
  if (!notice) {
    Logger.error('系统启动失败 (模拟器连接/游戏启动异常)');
    return;
  }
  Logger.notice('error', notice);
  if (!interactive) return;
  const message = notice.hint ? `${notice.message}\n\n${notice.hint}` : notice.message;
  void showChoice(
    '系统启动失败',
    message,
    notice.actions.map((action, index) => ({
      id: action,
      label: ERROR_ACTION_LABELS[action],
      primary: index === 0,
    })),
  ).then((action) => {
    if (action) host.handleErrorAction(action);
  });
}

/** 向后端发送 system/start (连接模拟器+启动游戏) */
export async function startSystem(
  host: StartupHost,
  options: { interactive?: boolean } = {},
): Promise<boolean> {
  const configPath = host.configDir
    ? `${host.configDir.replace(/\\/g, '/')}/usersettings.yaml`
    : undefined;

  try {
    const ok = await host.scheduler.start(configPath);
    if (ok) {
      Logger.info('系统启动成功 ✓');
      host.automationSync.start();
      Logger.info('后端调度器已就绪，自动化设置已同步');
      host.startHeartbeat();
    } else {
      reportStartFailure(host, options.interactive === true);
    }
    host.renderMain();
    return ok;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('abort')) {
      Logger.warn('系统启动 HTTP 请求超时，正在检测后端状态…');
      const ready = await host.scheduler.isSystemReady();
      if (ready) {
        Logger.info('后端已就绪，正在恢复连接…');
        host.scheduler.recoverAfterTimeout();
        host.automationSync.start();
        Logger.info('后端调度器已就绪，自动化设置已同步');
        host.startHeartbeat();
      } else {
        Logger.error('系统启动超时且模拟器仍未连接');
      }
      host.renderMain();
      return ready;
    } else {
      Logger.error(`系统启动异常: ${msg}`);
    }
    host.renderMain();
    return false;
  }
}
