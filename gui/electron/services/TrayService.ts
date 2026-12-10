/**
 * 系统托盘：显示运行状态，提供显示窗口、开始/停止队列和退出入口，
 * 并在窗口不在前台时弹出任务完成或失败的系统通知。
 *
 * 队列的开始和停止仍由 renderer 中的调度客户端执行（它是唯一与后端调度器通信的入口），
 * 托盘只把命令转发给 renderer。
 */
import type { MenuItemConstructorOptions } from 'electron';

export type TrayCommand = 'start' | 'stop';

/** renderer 推送的托盘状态。 */
export interface TrayStatus {
  running: boolean;
  /** 当前任务名，空闲时为空。 */
  currentTask: string;
  /** 队列中剩余的轮次。 */
  remaining: number;
  connected: boolean;
}

export interface TrayNotification {
  title: string;
  body: string;
}

/** 由 main.ts 注入的 Electron 能力，便于测试。 */
export interface TrayServiceDependencies {
  createTray(iconPath: string, onClick: () => void): {
    setToolTip(text: string): void;
    setContextMenu(template: MenuItemConstructorOptions[]): void;
    destroy(): void;
  };
  iconPath: string;
  showMainWindow(): void;
  isMainWindowFocused(): boolean;
  sendCommand(command: TrayCommand): void;
  quitApp(): void;
  showNotification?(notification: TrayNotification, onClick: () => void): void;
}

const IDLE_STATUS: TrayStatus = { running: false, currentTask: '', remaining: 0, connected: false };

export class TrayService {
  private tray: ReturnType<TrayServiceDependencies['createTray']> | null = null;
  private status: TrayStatus = IDLE_STATUS;

  constructor(private readonly dependencies: TrayServiceDependencies) {}

  create(): void {
    if (this.tray) return;
    this.tray = this.dependencies.createTray(
      this.dependencies.iconPath,
      () => this.dependencies.showMainWindow(),
    );
    this.render();
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }

  updateStatus(status: TrayStatus): void {
    this.status = { ...IDLE_STATUS, ...status };
    this.render();
  }

  /** 只在窗口不在前台时通知，避免用户正看着界面时重复打扰。 */
  notify(notification: TrayNotification): boolean {
    if (this.dependencies.isMainWindowFocused() || !this.dependencies.showNotification) {
      return false;
    }
    this.dependencies.showNotification(notification, () => this.dependencies.showMainWindow());
    return true;
  }

  tooltip(): string {
    const { running, currentTask, remaining, connected } = this.status;
    if (!connected) return 'AutoWSGR · 未连接';
    if (!running) return remaining > 0 ? `AutoWSGR · 空闲（队列 ${remaining} 项）` : 'AutoWSGR · 空闲';
    return `AutoWSGR · 运行中：${currentTask || '任务'}（剩余 ${remaining}）`;
  }

  menuTemplate(): MenuItemConstructorOptions[] {
    const { running, connected, remaining } = this.status;
    return [
      { label: this.tooltip(), enabled: false },
      { type: 'separator' },
      { label: '显示主窗口', click: () => this.dependencies.showMainWindow() },
      {
        label: '开始任务队列',
        enabled: connected && !running && remaining > 0,
        click: () => this.dependencies.sendCommand('start'),
      },
      {
        label: '停止当前任务',
        enabled: connected && running,
        click: () => this.dependencies.sendCommand('stop'),
      },
      { type: 'separator' },
      { label: '退出 AutoWSGR', click: () => this.dependencies.quitApp() },
    ];
  }

  private render(): void {
    if (!this.tray) return;
    this.tray.setToolTip(this.tooltip());
    this.tray.setContextMenu(this.menuTemplate());
  }
}
