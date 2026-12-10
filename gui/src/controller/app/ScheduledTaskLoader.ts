/**
 * 读取定时自动化所需的计划，构建成后端调度器的预构建任务。
 *
 * 后端不解析计划文件：常规出击、刷胖次、决战（含旧决战计划）的请求由 GUI 构建，
 * 连同计划元数据一起通过 PUT /api/scheduler/automation 推送，触发时机与额度由后端判定。
 */
import {
  getScheduledTaskRepository,
  type ScheduledTaskRepository,
} from '../../adapter/IpcAdapter';
import type { ConfigModel } from '../../model/ConfigModel';
import { PlanModel } from '../../model/PlanModel';
import type { TemplateModel } from '../../model/TemplateModel';
import {
  SYSTEM_DECISIVE_TEMPLATE_ID,
  USER_DECISIVE_PLAN_ID,
  normalizeDecisiveAutomationSource,
  type DecisiveAutomationSource,
} from '../../shared/decisiveAutomation.js';
import {
  normalizeLootAutomationPlan,
  type LootPlanSource,
} from '../../shared/lootPlans.js';
import { uniqueNormalFightTasks } from '../../shared/normalFightQuota.js';
import type {
  DecisiveReq,
  EventFightReq,
  NormalFightReq,
} from '../../types/api.js';
import type { NormalFightTaskConfig } from '../../types/model.js';
import type {
  NormalFightAutomationTask,
  PrebuiltDecisiveTask,
  PrebuiltFightTask,
} from '../../types/schedulerApi.js';
import { Logger } from '../../utils/Logger';
import {
  applyPlanNodeOverrides,
  buildPlanQueueRequest,
} from '../taskGroup/queueLoader';
import {
  buildAutomaticDecisivePlanRequest,
  buildAutomaticDecisivePresetRequest,
} from './AutomaticDecisiveTask';

export interface ScheduledTaskLoaderHost {
  readonly templateModel: TemplateModel;
  readonly configModel: ConfigModel;
}

export class ScheduledTaskLoader {
  constructor(
    private readonly host: ScheduledTaskLoaderHost,
    private readonly repository:
      ScheduledTaskRepository | undefined =
        getScheduledTaskRepository(),
  ) {}

  async buildDecisiveTask(
    source: DecisiveAutomationSource,
  ): Promise<PrebuiltDecisiveTask> {
    const selectedSource = normalizeDecisiveAutomationSource(source);
    let label: string;
    let request: DecisiveReq;

    if (selectedSource === USER_DECISIVE_PLAN_ID) {
      if (!this.repository?.getDecisivePlanSettings) {
        throw new Error('决战计划读取接口不可用');
      }
      const [plan, shipLibrary] = await Promise.all([
        this.repository.getDecisivePlanSettings(),
        this.repository.getShipLibraryManifest(),
      ]);
      request = buildAutomaticDecisivePlanRequest(
        plan,
        shipLibrary.ships,
      );
      label = '用户计划';
    } else {
      const template = this.host.templateModel.get(
        SYSTEM_DECISIVE_TEMPLATE_ID,
      );
      if (!template || template.type !== 'decisive') {
        throw new Error('找不到系统决战预设');
      }
      request = buildAutomaticDecisivePresetRequest(template);
      label = '系统预设';
    }
    return {
      name: `自动决战·${label}`,
      request: request as PrebuiltDecisiveTask['request'],
    };
  }

  /**
   * 构建全部自动出征计划（去重后）。额度与是否触发由后端按 plan_name/source/舰队判定，
   * 因此这里不按额度过滤；单个计划加载失败只跳过该计划。
   */
  async buildNormalFightTasks(): Promise<NormalFightAutomationTask[]> {
    const tasks = this.host.configModel.current
      .daily_automation
      .normal_fight_tasks;
    if (tasks.length === 0 || !this.repository) return [];
    const uniqueTasks = uniqueNormalFightTasks(tasks);
    if (uniqueTasks.length < tasks.length) {
      Logger.warn('自动出征存在重复的计划和舰队配置，仅执行一次');
    }

    const built: NormalFightAutomationTask[] = [];
    for (const task of uniqueTasks) {
      try {
        const resolved = await this.resolveNormalFightPlan(task);
        if (!resolved) {
          throw new Error(`找不到出征计划: ${task.name}`);
        }
        const plan = PlanModel.fromYaml(
          resolved.content,
          resolved.path,
        );
        const { req: request } = buildPlanQueueRequest(
          {
            path: resolved.path,
            kind: 'plan',
            times: 1,
            label: plan.mapName,
            fleet_id: task.fleet_id,
            fleetPresetIndex: task.fleet_preset_index,
          },
          plan,
          resolved.path,
          this.host.configModel.current.ocr.ship_name_aliases,
        );
        built.push({
          name: `自动出征·${plan.mapName}`,
          request: request as NormalFightAutomationTask['request'],
          stop_condition: plan.data.stop_condition ?? null,
          endpoint_nodes: plan.data.endpoint_nodes ?? null,
          result: plan.data.result ?? null,
          plan_name: task.name,
          source: task.source ?? null,
          fleet_id: task.fleet_id ?? null,
          fleet_preset_index: task.fleet_preset_index ?? null,
          times: task.times ?? null,
        });
      } catch (error) {
        Logger.error(
          `自动出征加载「${task.name}」失败: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return built;
  }

  async buildLootTask(
    source: LootPlanSource,
    planId: string,
  ): Promise<PrebuiltFightTask | null> {
    const managedPlan = normalizeLootAutomationPlan({
      source,
      file: planId,
      name: planId,
    });
    if (!managedPlan) {
      throw new Error(`未知计划 ${String(planId)}`);
    }
    if (!this.repository) return null;

    const loaded = await this.repository.readManagedCombatPlan(
      managedPlan.source,
      managedPlan.file,
    );
    if (!loaded.success || !loaded.content || !loaded.path) {
      throw new Error(
        loaded.error || `无法读取 ${managedPlan.file}`,
      );
    }

    const planPath = loaded.runtimePath ?? loaded.path;
    const plan = PlanModel.fromYaml(loaded.content, planPath);
    const request: NormalFightReq | EventFightReq = plan.isEvent
      ? {
          type: 'event_fight',
          plan_id: planPath,
          times: 1,
          gap: plan.data.gap ?? 0,
          fleet_id: plan.data.fleet_id ?? 1,
        }
      : {
          type: 'normal_fight',
          plan_id: planPath,
          times: 1,
          gap: plan.data.gap ?? 0,
        };
    applyPlanNodeOverrides(request, plan);
    if (plan.data.fleet_id != null) {
      request.plan!.fleet_id = plan.data.fleet_id;
    }
    return {
      name: `自动刷胖次·${plan.mapName}`,
      request: request as PrebuiltFightTask['request'],
      gap: plan.data.gap ?? null,
    };
  }

  private async resolveNormalFightPlan(
    task: NormalFightTaskConfig,
  ): Promise<{ path: string; content: string } | null> {
    if (!this.repository) return null;
    const planName = task.name.trim();
    const result = task.source
      ? await this.repository.readManagedCombatPlan(
          task.source,
          planName,
        )
      : await this.repository.readCombatPlanFile(planName);
    if (
      result.success
      && result.content?.trim()
      && result.path
    ) {
      return {
        path: result.runtimePath ?? result.path,
        content: result.content,
      };
    }
    return null;
  }
}
