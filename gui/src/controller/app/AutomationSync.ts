/**
 * 把日常自动化设置同步给后端调度器（PUT /api/scheduler/automation）。
 *
 * 触发时机（演习 0/12/18 点、战役每日额度、常规出击空闲触发、决战与刷胖次每日一次）
 * 和每日额度都由后端判定；GUI 只负责把设置和预构建的任务推送过去。
 * 计划文件可能在运行期间被编辑，因此系统启动后每 60 秒重新构建并推送一次，
 * 与原先“触发时读取计划”的时效一致。
 */
import type { ApiClient } from '../../model/ApiClient';
import type { ConfigModel } from '../../model/ConfigModel';
import type { TemplateModel } from '../../model/TemplateModel';
import type { AutomationConfigRequest } from '../../types/schedulerApi.js';
import { Logger } from '../../utils/Logger';
import { ScheduledTaskLoader } from './ScheduledTaskLoader';

const RESYNC_INTERVAL_MS = 60_000;

export interface AutomationSyncHost {
  readonly api: ApiClient;
  readonly configModel: ConfigModel;
  readonly templateModel: TemplateModel;
}

export class AutomationSync {
  private timer: ReturnType<typeof setInterval> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private lastPushed: string | null = null;

  constructor(
    private readonly host: AutomationSyncHost,
    private readonly loader = new ScheduledTaskLoader(host),
    private readonly resyncIntervalMs = RESYNC_INTERVAL_MS,
  ) {}

  /** 系统启动后开始周期同步，并立即推送一次。 */
  start(): void {
    if (!this.timer) {
      this.timer = setInterval(() => { void this.sync(); }, this.resyncIntervalMs);
    }
    void this.sync();
  }

  /** 停止周期同步（Renderer 卸载时调用）。 */
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 设置变化后立即推送；多次调用串行执行，最后一次的结果生效。 */
  sync(): Promise<void> {
    this.chain = this.chain.then(() => this.push()).catch(() => {});
    return this.chain;
  }

  /** 由当前设置构建后端自动化配置；单项计划加载失败时关闭该项并记录错误。 */
  async buildConfig(): Promise<AutomationConfigRequest> {
    const da = this.host.configModel.current.daily_automation;
    const gui = this.host.configModel.currentGuiAutomation;

    let decisiveTask: AutomationConfigRequest['decisive_task'] = null;
    if (gui.autoDecisive) {
      try {
        decisiveTask = await this.loader.buildDecisiveTask(gui.decisiveTemplateId);
      } catch (error) {
        Logger.error(`自动决战加载失败: ${errorMessage(error)}`);
      }
    }

    let lootTask: AutomationConfigRequest['loot_task'] = null;
    if (gui.autoLoot) {
      try {
        lootTask = await this.loader.buildLootTask(gui.lootPlanSource, gui.lootPlanId);
      } catch (error) {
        Logger.error(`自动战利品加载失败: ${errorMessage(error)}`);
      }
    }

    const normalFightTasks = da.auto_normal_fight
      ? await this.loader.buildNormalFightTasks()
      : [];
    if (da.auto_normal_fight && da.normal_fight_tasks.length === 0) {
      Logger.warn('自动出征已启用，但任务列表为空');
    }

    return {
      auto_expedition: da.auto_expedition,
      expedition_interval_minutes: gui.expeditionInterval,
      auto_exercise: da.auto_exercise,
      exercise_fleet_id: da.exercise_fleet_id ?? 1,
      auto_battle: da.auto_battle,
      battle_type: da.battle_type,
      auto_normal_fight: da.auto_normal_fight && normalFightTasks.length > 0,
      normal_fight_tasks: normalFightTasks,
      auto_decisive: gui.autoDecisive && decisiveTask !== null,
      decisive_task: decisiveTask,
      auto_loot: gui.autoLoot && lootTask !== null,
      loot_task: lootTask,
      loot_stop_count: gui.lootStopCount,
      auto_recover: gui.autoRecover,
    };
  }

  private async push(): Promise<void> {
    const config = await this.buildConfig();
    const serialized = JSON.stringify(config);
    try {
      const response = await this.host.api.schedulerUpdateAutomation(config);
      if (!response.success) {
        Logger.warn(`同步自动化设置失败: ${response.error || response.message || '后端拒绝'}`);
        return;
      }
      if (serialized !== this.lastPushed) {
        Logger.debug('自动化设置已同步到后端调度器', 'scheduler');
        this.lastPushed = serialized;
      }
    } catch (error) {
      // 后端尚未就绪时静默跳过，系统启动后会重新同步。
      Logger.debug(`同步自动化设置跳过: ${errorMessage(error)}`, 'scheduler');
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
