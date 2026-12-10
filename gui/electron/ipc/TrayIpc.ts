/**
 * renderer → 托盘：推送运行状态和系统通知请求。
 */
import type { TrayNotification, TrayService, TrayStatus } from '../services/TrayService';
import type { IpcRegistrar } from './IpcRegistrar';

function text(value: unknown, maxLength: number): string {
  return String(value ?? '').slice(0, maxLength);
}

/** 只接收白名单字段，避免 renderer 传入任意对象。 */
export function registerTrayIpc(ipc: IpcRegistrar, tray: Pick<TrayService, 'updateStatus' | 'notify'>): void {
  ipc.handle('update-tray-status', async (_event, raw: unknown) => {
    const status = (raw ?? {}) as Partial<TrayStatus>;
    tray.updateStatus({
      running: status.running === true,
      currentTask: text(status.currentTask, 60),
      remaining: Number.isFinite(status.remaining) ? Math.max(0, Math.trunc(Number(status.remaining))) : 0,
      connected: status.connected === true,
    });
  });
  ipc.handle('show-notification', async (_event, raw: unknown) => {
    const notification = (raw ?? {}) as Partial<TrayNotification>;
    const title = text(notification.title, 80);
    if (!title) return false;
    return tray.notify({ title, body: text(notification.body, 300) });
  });
}
