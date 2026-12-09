/** 作为 Renderer 组合根，初始化并协调页面、模型和功能控制器。 */
/**
 * AppController —— 核心控制器（瘦身版）。
 * 协调 Model 和 View，委托子控制器与独立函数处理细分逻辑。
 */
import { MainView } from '../../view/main/MainView';
import { PlanPreviewView } from '../../view/plan/PlanPreviewView';
import { ConfigView } from '../../view/config/ConfigView';
import { TaskGroupView } from '../../view/taskGroup/TaskGroupView';
import { QuickLaunchController } from './QuickLaunchController';
import { QuickLaunchView } from '../../view/main/QuickLaunchView';
import { DesktopIntegration } from './DesktopIntegration';
import { getDesktopGateway } from '../../adapter/IpcAdapter';
import { SetupWizardView } from '../../view/setup/SetupWizardView';
import {
  disposeAnimatedSelects,
  initAnimatedSelects,
} from '../../view/shared/AnimatedSelect';
import {
  applyTheme,
  watchSystemTheme,
} from '../../view/theme';
import { ConfigModel } from '../../model/ConfigModel';
import { ApiClient } from '../../model/ApiClient';
import { Scheduler } from '../../model/scheduler';
import { TaskGroupModel } from '../../model/TaskGroupModel';
import { TemplateModel } from '../../model/TemplateModel';
import { Logger } from '../../utils/Logger';
import { showAlert } from '../../view/shared/DialogHelper';
import {
  getAppRuntimeGateway,
  type AppRuntimeGateway,
} from '../../adapter/IpcAdapter';
import { browserStorageStore } from '../../adapter/StorageAdapter';
import { TemplateController } from '../template/TemplateController';
import { TaskGroupController } from '../taskGroup/TaskGroupController';
import { loadManagedPlanToQueue } from '../taskGroup/queueLoader';
import { PlanController } from '../plan/PlanController';
import { DecisivePlanController } from '../plan/DecisivePlanController';
import { FleetPlannerController } from '../plan/FleetPlannerController';
import { StartupController } from '../startup/StartupController';
import {
  MigrationConflictController,
} from '../migration/MigrationConflictController';

import { SchedulerBinder } from './SchedulerBinder';
import { diagnosticsGateway } from '../../adapter/IpcAdapter';
import { showChoice } from '../../view/shared/DialogHelper';
import type { ErrorAction } from '../../shared/errorHints.js';
import { AutomationSync } from './AutomationSync';
import { ConfigController } from './ConfigController';
import { CurrentFleetController } from './CurrentFleetController';
import { LiveFleetPoller } from './LiveFleetPoller';
import { NavigationController } from './NavigationController';
import { OperationsController } from './OperationsController';
import { SettingsController } from './SettingsController';
import { buildMainViewObject, type RenderingState } from './rendering';

export class AppController {
  private mainView: MainView;
  private planView: PlanPreviewView;
  private fleetPlannerCtrl: FleetPlannerController;
  private currentFleetCtrl: CurrentFleetController;
  private liveFleet: LiveFleetPoller;
  private configView: ConfigView;
  private taskGroupView: TaskGroupView;
  private setupView: SetupWizardView;
  private desktop!: DesktopIntegration;
  private quickLaunch!: QuickLaunchController;

  private configModel: ConfigModel;
  private taskGroupModel: TaskGroupModel;
  private templateModel: TemplateModel;

  private api: ApiClient;
  private scheduler: Scheduler;
  private automationSync: AutomationSync;
  private schedulerBinder: SchedulerBinder;
  private configCtrl!: ConfigController;
  private navigationCtrl: NavigationController;
  private operationsCtrl: OperationsController;
  private settingsCtrl!: SettingsController;

  private appRoot = '';
  private plansDir = '';
  private configDir = '';

  private templateCtrl!: TemplateController;
  private taskGroupCtrl!: TaskGroupController;
  private planCtrl!: PlanController;
  private decisivePlanCtrl: DecisivePlanController;
  private migrationConflictCtrl: MigrationConflictController;
  private startupCtrl!: StartupController;
  private systemThemeDisposer: (() => void) | null = null;

  constructor(
    private readonly runtimeGateway: AppRuntimeGateway | undefined =
      getAppRuntimeGateway(),
  ) {
    this.mainView = new MainView();
    this.planView = new PlanPreviewView();
    this.fleetPlannerCtrl = new FleetPlannerController();
    this.currentFleetCtrl = new CurrentFleetController();
    this.decisivePlanCtrl = new DecisivePlanController();
    this.migrationConflictCtrl = new MigrationConflictController();
    this.configView = new ConfigView();
    this.taskGroupView = new TaskGroupView();
    this.setupView = new SetupWizardView();
    this.configModel = new ConfigModel();
    this.taskGroupModel = new TaskGroupModel();
    this.templateModel = new TemplateModel();
    this.fleetPlannerCtrl.setTaskGroupsProvider(
      () => this.taskGroupModel.groups,
    );

    const rawPort = this.runtimeGateway?.getBackendPort();
    let port = Number(rawPort);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) {
      port = 8438;
    }
    this.api = new ApiClient(`http://localhost:${port}`);
    this.scheduler = new Scheduler(this.api);
    this.liveFleet = new LiveFleetPoller(this.api, () => this.renderMain());
    this.navigationCtrl = new NavigationController({
      loadFleetPlanner: () => this.fleetPlannerCtrl.load(),
      ensureDefaultPlan: () => this.planCtrl.ensureDefaultPlan(),
      loadPlanManagement: () => (
        this.fleetPlannerCtrl.loadManagement()
      ),
      refreshAdbStatus: () => this.settingsCtrl.refreshAdbStatus(),
      refreshShipLibraryStatus: () => (
        this.settingsCtrl.refreshShipLibraryStatus()
      ),
      hasUnsavedConfigChanges: () => (
        this.configCtrl?.hasUnsavedChanges() ?? false
      ),
      flushConfigAutoSave: () => this.configCtrl?.flushAutoSave() ?? Promise.resolve(),
      startQueue: () => this.startQueue(),
      stopTask: () => void this.stopCurrentTask(),
      isTaskRunning: () => this.scheduler.currentRunningTask !== null,
      pickPlanForQueue: () => void this.importPlanToQueue(),
    });
    this.operationsCtrl = new OperationsController(
      this.api,
      this.mainView,
      Logger,
      () => this.configModel.current.intensify,
    );

    this.automationSync = new AutomationSync({
      api: this.api,
      configModel: this.configModel,
      templateModel: this.templateModel,
    });

    this.schedulerBinder = new SchedulerBinder({
      scheduler: this.scheduler,
      api: this.api,
      renderMain: () => this.renderMain(),
      refreshNormalFightRemaining: () => (
        this.configCtrl?.refreshNormalFightRemaining()
      ),
      updateOpsAvailability: (c) => this.operationsCtrl.updateOpsAvailability(c),
      updateExpeditionTimer: (text) => (
        this.mainView.setExpeditionTimer(text)
      ),
      beginTaskLogGroup: (taskId, title) => this.mainView.beginTaskLogGroup(taskId, title),
      endTaskLogGroup: (taskId, success) => this.mainView.endTaskLogGroup(taskId, success),
      onLogicalTaskFinished: (logicalId, success, error) => (
        this.desktop.notifyLogicalTaskFinished(logicalId, success, error)
      ),
      onQueueFinished: () => this.desktop.notifyQueueFinished(),
    });
    this.quickLaunch = new QuickLaunchController({
      scheduler: this.scheduler,
      getShipNameAliases: () => this.configModel.current.ocr.ship_name_aliases,
      renderMain: () => this.renderMain(),
      startQueue: () => this.startQueue(),
    }, new QuickLaunchView(() => void this.importPlanToQueue()));
    this.quickLaunch.render();
    this.desktop = new DesktopIntegration({
      scheduler: this.scheduler,
      isConnected: () => this.schedulerBinder.runtimeState.wsConnected,
      startQueue: () => this.startQueue(),
      stopTask: () => void this.stopCurrentTask(),
    }, getDesktopGateway());
  }

  /** 执行错误提示中的处理操作。 */
  private handleErrorAction(action: ErrorAction): void {
    switch (action) {
      case 'reconnect':
        Logger.info('正在重新连接模拟器…');
        void this.startupCtrl?.startSystem();
        return;
      case 'open_settings':
        void this.navigationCtrl.switchPage('config');
        return;
      case 'export_diagnostics':
        void this.exportDiagnostics();
        return;
    }
  }

  /** 导出诊断包：可选附带最近的识别截图，附上当前调度器快照。 */
  private async exportDiagnostics(): Promise<void> {
    const choice = await showChoice(
      '导出诊断包',
      '诊断包包含最近 3 天的 GUI 与后端日志、配置文件、版本信息和当前队列；'
        + '文件路径中的用户名会被替换为 %USERPROFILE%。\n\n'
        + '识别截图可能包含游戏昵称等信息，需要时再勾选附带。',
      [
        { id: 'basic', label: '导出', primary: true },
        { id: 'with_screenshots', label: '导出（含最近截图）' },
      ],
    );
    if (!choice) return;
    let schedulerSnapshot: unknown;
    try {
      const response = await this.api.schedulerSnapshot();
      if (response.success) schedulerSnapshot = response.data;
    } catch {
      // 后端不可达时诊断包仍然可以导出。
    }
    const result = await diagnosticsGateway.exportDiagnostics({
      includeScreenshots: choice === 'with_screenshots',
      schedulerSnapshot,
    });
    if (result.success) {
      Logger.info(`诊断包已导出（${result.fileCount ?? 0} 个文件）：${result.path}`);
    } else if (!result.canceled) {
      Logger.error(`诊断包导出失败：${result.error ?? '未知错误'}`);
    }
  }

  /** 初始化：绑定事件、渲染初始状态、自动连接后端 */
  init(): void {
    applyTheme();
    initAnimatedSelects();
    this.navigationCtrl.bindNavigation();
    this.navigationCtrl.bindPlanNavigation();
    this.bindQueueActions();
    this.mainView.onLogAction = action => this.handleErrorAction(action);
    this.schedulerBinder.bindSchedulerCallbacks();

    this.decisivePlanCtrl.bindActions();
    void this.decisivePlanCtrl.load();

    this.planCtrl = new PlanController(this.planView, {
      scheduler: this.scheduler,
      plansDir: '',
      renderMain: () => this.renderMain(),
      switchPage: (p) => this.navigationCtrl.switchPage(p, p === 'plan' ? 'scheme' : undefined),
      openFleetPlannerForPlan: (planName) => {
        void this.navigationCtrl.switchPage('plan', 'fleet')
          .then(() => this.fleetPlannerCtrl.beginDraftForPlan(planName));
      },
    });
    this.fleetPlannerCtrl.onPlanLinkSaved = async (plan) => {
      await this.planCtrl.addSavedTeamPlanToCurrentPlan(plan.name);
      await this.navigationCtrl.switchPage('plan', 'scheme');
    };
    this.fleetPlannerCtrl.onQueueBattlePlan = async (file, source, name, start) => {
      await this.quickLaunch.queuePlan({ source, file, kind: 'battle', name, times: 0 }, 0, start);
    };
    this.fleetPlannerCtrl.onOpenBattlePlan = async (file, source) => {
      await this.planCtrl.openManagedPlan(file, source);
    };
    this.fleetPlannerCtrl.onTeamPlanSaved = (
      previousName,
      plan,
    ) => this.planCtrl.synchronizeTeamPlan(previousName, plan);
    this.planCtrl.bindActions();

    this.taskGroupCtrl = new TaskGroupController(
      this.taskGroupModel, this.taskGroupView, this.templateModel,
      this.mainView, this.planView, {
        scheduler: this.scheduler,
        plansDir: '',
        getShipNameAliases: () => (
          this.configModel.current.ocr.ship_name_aliases
        ),
        renderMain: () => this.renderMain(),
        switchPage: (p) => this.navigationCtrl.switchPage(p, p === 'plan' ? 'scheme' : undefined),
        importTaskPreset: (preset, fp) => this.planCtrl.importTaskPreset(preset, fp),
        getCurrentPlan: () => this.planCtrl.getCurrentPlan(),
        setCurrentPlan: (plan, mapData) => this.planCtrl.setCurrentPlan(plan, mapData),
        renderPlanPreview: () => this.planCtrl.renderPlanPreview(),
        closePresetDetail: () => this.planCtrl.closePresetDetail(),
        executePreset: () => this.planCtrl.executePreset(),
        getCurrentPresetInfo: () => this.planCtrl.getCurrentPresetInfo(),
        pickManagedBattlePlan: () => this.planCtrl.pickManagedBattlePlan(),
        openManagedPlan: (file, source) => (
          this.planCtrl.openManagedPlan(file, source)
        ),
      },
    );
    this.taskGroupCtrl.bindActions();

    this.templateCtrl = new TemplateController(
      this.templateModel, this.taskGroupModel,
      () => this.taskGroupCtrl.render(), '', '',
    );
    this.templateCtrl.bindActions();

    // 现在可以创建 configCtrl（startupCtrl 后续赋值）
    this.configCtrl = new ConfigController({
      configModel: this.configModel,
      configView: this.configView,
      setupView: this.setupView,
      mainView: this.mainView,
      scheduler: this.scheduler,
      automationSync: this.automationSync,
      startupCtrl: null,
      configDir: this.configDir,
    });
    this.settingsCtrl = new SettingsController({
      configView: this.configView,
      getConfigDir: () => this.configDir,
      requestAutoSave: () => this.configCtrl.requestAutoSave(),
      pickAutomationPlan: currentTask => (
        this.planCtrl.pickManagedBattlePlanForAutomation(currentTask)
      ),
      pickLootAutomationPlans: currentPlans => (
        this.planCtrl.pickManagedLootPlans(currentPlans)
      ),
      getNormalFightRemaining: task => (
        this.scheduler.normalFightRemaining(task)
      ),
      reloadShipLibrary: async () => {
        await Promise.all([
          this.fleetPlannerCtrl.load(true),
          this.currentFleetCtrl.load(true),
        ]);
        this.renderMain();
      },
      exportDiagnostics: () => this.exportDiagnostics(),
      ensureSystemConnected: () => {
        if (this.scheduler.status !== 'not_connected') {
          return Promise.resolve(true);
        }
        return this.startupCtrl?.startSystem() ?? Promise.resolve(false);
      },
    }, undefined, this.api);
    this.settingsCtrl.bindActions();

    this.operationsCtrl.bindOpsActions();
    this.renderMain();
    void this.currentFleetCtrl.load().then(() => this.renderMain());
    this.planView.render(null);

    // 显示版本号
    const version = this.runtimeGateway?.getAppVersion();
    if (version) {
      this.mainView.setVersion(`v${version}`);
    }

    this.systemThemeDisposer?.();
    this.systemThemeDisposer = watchSystemTheme();

    this.mainView.onBeforeUnload = () => {
      this.schedulerBinder.dispose();
      this.liveFleet.dispose();
      this.desktop.dispose();
      this.automationSync.dispose();
      this.fleetPlannerCtrl.dispose();
      this.decisivePlanCtrl.dispose();
      this.configView.dispose();
      this.taskGroupModel.save();
      Logger.flush();
      this.navigationCtrl.dispose();
      this.planView.dispose();
      disposeAnimatedSelects();
      this.systemThemeDisposer?.();
      this.systemThemeDisposer = null;
    };

    // 加载配置 → 检测模拟器 → 渲染 → 连接
    this.startupCtrl = new StartupController({
      scheduler: this.scheduler,
      automationSync: this.automationSync,
      configModel: this.configModel,
      appRoot: this.appRoot,
      plansDir: this.plansDir,
      configDir: this.configDir,
      syncPaths: (appRoot, plansDir, configDir) => {
        this.appRoot = appRoot;
        this.plansDir = plansDir;
        this.configDir = configDir;
        this.templateCtrl.appRoot = appRoot;
        this.templateCtrl.plansDir = plansDir;
        this.taskGroupCtrl.host.plansDir = plansDir;
        this.planCtrl.host.plansDir = plansDir;
        // 同步 configCtrl 的 configDir
        this.configCtrl.setConfigDir(configDir);
      },
      initLogger: (b) => {
        Logger.init({
          appendFile: b.appendFile.bind(b),
          uiCallback: (level, channel, message, notice) => {
            const now = new Date();
            const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
            this.mainView.appendLog({
              time,
              level,
              channel,
              message,
              hint: notice?.hint ?? null,
              actions: notice?.actions,
            });
            if (level === 'error' || notice) this.navigationCtrl.noteLogIssue();
          },
          logDir: `${this.configDir}/logs`,
        });
      },
      loadConfigAndSync: async () => {
        await this.configCtrl.loadConfig();
        void this.automationSync.sync();
      },
      detectAndApplyEmulator: () => this.configCtrl.detectAndApplyEmulator(),
      showSetupWizard: () => this.configCtrl.showSetupWizard(),
      loadModelsAndRender: async (b) => {
        await this.templateModel.init(b);
        this.templateCtrl.renderLibrary();
        this.renderConfig();
        this.mainView.setDebugMode(
          browserStorageStore.get('debugMode') === 'true',
        );
        await this.taskGroupModel.load();
        this.taskGroupCtrl.render();
      },
      reviewMigrationConflicts: () => (
        this.migrationConflictCtrl.reviewPending()
      ),
      bindBackendLog: (b) => {
        if (b.onBackendLog) {
          b.onBackendLog((line) => {
            const clean = line.replace(/\x1b\[[0-9;]*m/g, '');
            if (!clean) return;
            let level = 'info';
            if (/\bERROR\b/i.test(clean)) level = 'error';
            else if (/\bWARNING\b/i.test(clean)) level = 'warn';
            const msgMatch = clean.match(/\|\s*(?:INFO|WARNING|ERROR)\s*\|\s*\S+\s*\|\s*(.+)/);
            const message = msgMatch ? msgMatch[1].trim() : clean;
            this.schedulerBinder.handleBackendRuntimeLog(message);
            Logger.logLevel(level, message);
          });
        }
      },
      renderMain: () => this.renderMain(),
      startHeartbeat: () => this.startupCtrl.startHeartbeat(),
      handleErrorAction: action => this.handleErrorAction(action),
    });

    // 回填 startupCtrl 引用
    this.configCtrl.setStartupController(this.startupCtrl);

    this.startupCtrl.run().catch((e) => {
      console.error('初始化失败:', e);
      this.renderConfig();
    });
  }

  private renderConfig(): void {
    this.settingsCtrl.invalidateIntensifySession();
    this.configCtrl.renderConfig();
  }

  // ════════════════════════════════════════
  // 用户操作绑定
  // ════════════════════════════════════════

  private bindQueueActions(): void {
    this.mainView.onStopTask = () => {
      void this.stopCurrentTask();
    };
    this.mainView.onClearQueue = () => {
      this.scheduler.clearQueue();
      this.renderMain();
    };
    this.mainView.onImportPlan = () => {
      void this.importPlanToQueue();
    };
    this.mainView.onStartQueue = () => this.startQueue();
    this.desktop.bind();

    this.mainView.onRemoveQueueItem = (taskId) => {
      this.scheduler.removeTask(taskId);
      this.renderMain();
    };
    this.mainView.onMoveQueueItem = (from, to) => {
      this.scheduler.moveTask(from, to);
      this.renderMain();
    };
  }

  private startQueue(): void {
    this.scheduler.startConsuming();
    this.renderMain();
  }

  private async stopCurrentTask(): Promise<void> {
    if (this.scheduler.status === 'stopping') return;
    Logger.info('正在停止当前任务，请等待后端确认…');
    try {
      await this.scheduler.stopRunning();
      this.schedulerBinder.resetRuntimeState();
      this.renderMain();
      Logger.info('当前任务已停止（任务已保留在队列中）');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      Logger.error(`停止任务失败：${message}`);
      this.renderMain();
    }
  }

  private async importPlanToQueue(): Promise<void> {
    const selected = await this.planCtrl.pickManagedBattlePlanForQueue();
    if (!selected) return;
    try {
      await loadManagedPlanToQueue(selected, {
        scheduler: this.scheduler,
        getShipNameAliases: () => (
          this.configModel.current.ocr.ship_name_aliases
        ),
        renderMain: () => this.renderMain(),
      });
      this.quickLaunch.record({
        source: selected.plan.source,
        file: selected.plan.file,
        kind: selected.plan.kind,
        name: selected.plan.name,
        times: selected.plan.times,
      });
    } catch (error) {
      await showAlert(
        '无法加载出征计划',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // ════════════════════════════════════════
  // 渲染
  // ════════════════════════════════════════

  private renderMain(): void {
    const running = this.scheduler.currentRunningTask;
    const runtime = this.schedulerBinder.runtimeState;
    this.liveFleet.sync(running?.id ?? null);
    const state: RenderingState = {
      scheduler: this.scheduler,
      currentFleet: running
        ? this.currentFleetCtrl.resolve(running.request, this.liveFleet.current)
        : [],
      currentProgress: runtime.currentProgress,
      trackedLoot: runtime.trackedLoot,
      trackedShip: runtime.trackedShip,
      dailySortieStats: runtime.dailySortieStats,
      wsConnected: runtime.wsConnected,
      expeditionTimerText: runtime.expeditionTimerText,
    };
    const vo = buildMainViewObject(state);
    this.mainView.render(vo);
    this.desktop.syncStatus();
  }

}

// ── 入口：实例化并初始化 ──
const app = new AppController();
app.init();
