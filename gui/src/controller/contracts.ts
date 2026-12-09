/** 定义跨 Controller 流程共享的宿主能力，避免流程模块反向依赖主 Controller。 */
import type { ErrorAction } from '../shared/errorHints.js';
import type { ConfigModel } from '../model/ConfigModel.js';
import type { MapData } from '../model/MapDataLoader.js';
import type { PlanModel } from '../model/PlanModel.js';
import type { Scheduler } from '../model/scheduler/index.js';
import type { AutomationSync } from './app/AutomationSync.js';
import type {
  ManagedBattlePlanSelection,
  PlanPresetSource,
} from '../types/ipc.js';
import type { StartupGateway } from '../adapter/IpcAdapter.js';
import type { TaskPreset } from '../types/model.js';

export interface TaskGroupHost {
  readonly scheduler: Scheduler;
  plansDir: string;
  getShipNameAliases(): Readonly<Record<string, string>>;
  renderMain(): void;
  switchPage(page: string): void;
  importTaskPreset(preset: TaskPreset, filePath: string): void;
  getCurrentPlan(): PlanModel | null;
  setCurrentPlan(plan: PlanModel, mapData: MapData | null): void;
  renderPlanPreview(): void;
  closePresetDetail(): void;
  executePreset(): void;
  getCurrentPresetInfo(): {
    preset: TaskPreset;
    filePath: string;
    source: PlanPresetSource;
  } | null;
  pickManagedBattlePlan(): Promise<ManagedBattlePlanSelection | null>;
  openManagedPlan(
    file: string,
    source: PlanPresetSource,
  ): Promise<boolean>;
}

export interface PlanHost {
  readonly scheduler: Scheduler;
  plansDir: string;
  renderMain(): void;
  switchPage(page: string): void;
  /** 跳到舰队规划为当前计划新建舰队，保存后自动加入计划。 */
  openFleetPlannerForPlan(planName: string): void;
}

export interface StartupHost {
  readonly scheduler: Scheduler;
  readonly automationSync: AutomationSync;
  readonly configModel: ConfigModel;
  appRoot: string;
  plansDir: string;
  configDir: string;

  syncPaths(appRoot: string, plansDir: string, configDir: string): void;
  initLogger(bridge: StartupGateway): void;
  loadConfigAndSync(): Promise<void>;
  detectAndApplyEmulator(): Promise<void>;
  showSetupWizard(): Promise<void>;
  loadModelsAndRender(bridge: StartupGateway): Promise<void>;
  reviewMigrationConflicts(): Promise<void>;
  bindBackendLog(bridge: StartupGateway): void;
  renderMain(): void;
  startHeartbeat(): void;
  /** 执行错误提示中的处理操作（重新连接、打开设置等）。 */
  handleErrorAction(action: ErrorAction): void;
}
