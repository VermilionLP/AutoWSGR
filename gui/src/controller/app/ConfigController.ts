/** 编排设置加载、环境检测、表单保存和配置持久化。 */
/**
 * ConfigController —— 配置管理子控制器。
 * 负责 loadConfig / saveConfig / renderConfig / detectAndApplyEmulator / showSetupWizard
 */
import { ConfigModel } from '../../model/ConfigModel';
import type { ConfigView } from '../../view/config/ConfigView';
import type { SetupWizardView } from '../../view/setup/SetupWizardView';
import type { MainView } from '../../view/main/MainView';
import type { Scheduler } from '../../model/scheduler';
import type { AutomationSync } from './AutomationSync';
import type { StartupController } from '../startup/StartupController';
import type {
  EmulatorConfig,
  GuiAutomationSettings,
} from '../../types/model.js';
import type { ConfigViewObject } from '../../types/view.js';
import type {
  LegacyDecisiveAutomationSettings,
} from '../../shared/legacyDecisiveAutomation.js';
import {
  normalizeDecisiveAutomationSource,
} from '../../shared/decisiveAutomation.js';
import {
  formatStringMap,
  parseStringMap,
} from '../../adapter/YamlAdapter';
import {
  getConfigurationGateway,
  type ConfigurationGateway,
} from '../../adapter/IpcAdapter';
import { browserStorageStore } from '../../adapter/StorageAdapter';
import { Logger } from '../../utils/Logger';
import {
  applyTheme,
  getAccentColor,
  getThemeMode,
} from '../../view/theme';
import {
  showAlert,
  showSaveSuccess,
} from '../../view/shared/DialogHelper';

const GUI_AUTOMATION_FIELDS = [
  'expeditionInterval',
  'battleTimes',
  'autoDecisive',
  'decisiveTemplateId',
  'autoLoot',
  'lootPlanSource',
  'lootPlanId',
  'lootPlans',
  'lootStopCount',
  'autoRecover',
] as const satisfies readonly (keyof GuiAutomationSettings)[];

function guiAutomationFieldMatches(
  left: GuiAutomationSettings,
  right: GuiAutomationSettings,
  field: typeof GUI_AUTOMATION_FIELDS[number],
): boolean {
  if (field === 'lootPlans') {
    return JSON.stringify(left.lootPlans) === JSON.stringify(right.lootPlans);
  }
  return left[field] === right[field];
}

export interface ConfigControllerHost {
  readonly configModel: ConfigModel;
  readonly configView: ConfigView;
  readonly setupView: SetupWizardView;
  readonly mainView: MainView;
  readonly scheduler: Scheduler;
  readonly automationSync: AutomationSync;
  startupCtrl: StartupController | null;
  configDir: string;
}

/** 设置修改后等待多久自动保存（连续修改只保存一次）。 */
const AUTO_SAVE_DELAY_MS = 600;

/** 各模拟器默认的 ADB 地址（雷电多开时第 n 个实例为 emulator-5554+2n）。 */
const DEFAULT_SERIALS: Record<string, string> = {
  雷电: 'emulator-5554',
  MuMu: '127.0.0.1:16384',
  蓝叠: '127.0.0.1:5555',
};

export class ConfigController {
  private savedConfigSnapshot: string | null = null;

  constructor(
    private readonly host: ConfigControllerHost,
    private readonly gateway: ConfigurationGateway | undefined =
      getConfigurationGateway(),
  ) {}

  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private autoSaving = false;
  private autoSavePending = false;
  private autoSaveRun: Promise<void> = Promise.resolve();

  setConfigDir(configDir: string): void {
    this.host.configDir = configDir;
  }

  setStartupController(startupCtrl: StartupController): void {
    this.host.startupCtrl = startupCtrl;
  }

  /**
   * 修改即保存：设置页的点击或修改结束后稍等片刻，再与上次保存的快照比较，有变化才保存。
   * 用快照比较而不是逐个控件监听，任何来源的修改（浏览对话框、任务列表增删等）都能覆盖。
   */
  requestAutoSave(delayMs = AUTO_SAVE_DELAY_MS): void {
    if (this.autoSaveTimer !== null) clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      void this.runAutoSave();
    }, delayMs);
  }

  /** 离开设置页前立即保存尚未保存的修改。 */
  async flushAutoSave(): Promise<void> {
    if (this.autoSaveTimer !== null) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    await this.runAutoSave();
    await this.autoSaveRun;
  }

  /** 内置 PyTorch 的 CUDA 版本；外部后端或旧版主进程未提供时返回 undefined（不提示）。 */
  private readBundledTorchCuda(): string | null | undefined {
    if (this.gateway?.getBackendStartupMode() === 'external') return undefined;
    if (typeof this.gateway?.getBundledTorchInfo !== 'function') return undefined;
    const info = this.gateway.getBundledTorchInfo();
    return info ? info.cuda : undefined;
  }

  private async runAutoSave(): Promise<void> {
    if (this.autoSaving) {
      this.autoSavePending = true;
      return;
    }
    if (!this.hasUnsavedChanges()) return;
    this.autoSaving = true;
    this.host.configView.setSaveStatus('saving', '正在保存…');
    this.autoSaveRun = this.saveConfig({ silent: true }).then(() => undefined);
    try {
      await this.autoSaveRun;
    } finally {
      this.autoSaving = false;
    }
    if (this.autoSavePending) {
      this.autoSavePending = false;
      await this.runAutoSave();
    }
  }

  /** 当前表单是否与最近一次加载或成功保存的配置不同。 */
  hasUnsavedChanges(): boolean {
    if (this.savedConfigSnapshot === null) return false;
    try {
      return this.configSnapshot() !== this.savedConfigSnapshot;
    } catch {
      return true;
    }
  }

  /** 从磁盘加载 usersettings.yaml */
  async loadConfig(): Promise<void> {
    const bridge = this.gateway;
    if (!bridge) return;

    let yamlStr = '';
    try {
      yamlStr = await bridge.readFile('usersettings.yaml');
    } catch {
      // 读取异常（文件缺失/损坏）与内容为空同等处理：创建默认配置
      yamlStr = '';
    }
    if (yamlStr.trim()) {
      this.host.configModel.loadFromYaml(yamlStr);
      Logger.debug('usersettings.yaml 已加载');
    } else {
      Logger.debug('usersettings.yaml 未找到，自动创建默认配置');
      const defaultYaml = this.host.configModel.toYaml();
      await bridge.saveFile('usersettings.yaml', defaultYaml);
      Logger.info(`已创建默认配置文件: ${this.host.configDir}\\usersettings.yaml`);
    }

    const stored = await bridge.getGuiAutomationSettings?.();
    const migrated = this.host.configModel.migratedGuiAutomation;
    const migratedDecisive =
      this.host.configModel.migratedLegacyDecisiveAutomation;
    const decisiveAutomation: Partial<GuiAutomationSettings> = {};
    if (typeof migratedDecisive.autoDecisive === 'boolean') {
      decisiveAutomation.autoDecisive =
        migratedDecisive.autoDecisive;
    }
    if (migratedDecisive.templateId) {
      decisiveAutomation.decisiveTemplateId =
        normalizeDecisiveAutomationSource(
          migratedDecisive.templateId,
        );
    }
    const storedSettings = stored?.exists ? stored.settings : {};
    const merged = {
      ...migrated,
      ...decisiveAutomation,
      ...storedSettings,
    };
    if (
      storedSettings.autoLoot === true
      && !Object.prototype.hasOwnProperty.call(
        storedSettings,
        'lootPlanId',
      )
      && !Object.prototype.hasOwnProperty.call(migrated, 'lootPlanId')
    ) {
      merged.autoLoot = false;
    }
    this.host.configModel.replaceGuiAutomation(merged);

    const hasLegacyGuiAutomation = Object.keys(migrated).length > 0;
    const hasLegacyDecisiveAutomation =
      Object.keys(decisiveAutomation).length > 0;
    const storedIsPartial = stored?.exists === true
      && GUI_AUTOMATION_FIELDS.some(field => (
        !Object.prototype.hasOwnProperty.call(storedSettings, field)
      ));
    let guiAutomationMigrated = false;
    if (
      hasLegacyGuiAutomation
      || hasLegacyDecisiveAutomation
      || storedIsPartial
    ) {
      if (typeof bridge.setGuiAutomationSettings !== 'function') {
        Logger.warn(
          'GUI 自动化配置迁移接口不可用，旧 YAML 字段已保留',
        );
      } else {
        const expected = structuredClone(
          this.host.configModel.currentGuiAutomation,
        );
        const saved = await bridge.setGuiAutomationSettings(expected);
        for (const field of GUI_AUTOMATION_FIELDS) {
          if (!guiAutomationFieldMatches(saved, expected, field)) {
            throw new Error(`GUI 自动化配置回读字段不一致: ${field}`);
          }
        }
        this.host.configModel.replaceGuiAutomation(saved);
        if (hasLegacyGuiAutomation) {
          this.host.configModel.markLegacyGuiAutomationMigrated();
          guiAutomationMigrated = true;
        }
      }
    }
    const decisiveMigrated =
      await this.migrateLegacyDecisiveAutomation();
    if (
      guiAutomationMigrated
      || decisiveMigrated
    ) {
      await bridge.saveFile('usersettings.yaml', this.host.configModel.toYaml());
      Logger.info('已将旧版配置迁移到 gui_settings.json');
    }
  }

  /**
   * 将旧版决战开关和模板升级为正式配置，并归档票数保留原值。
   * 只有主进程写入、回读和用户提示全部完成后才允许清理 YAML。
   */
  private async migrateLegacyDecisiveAutomation():
    Promise<boolean> {
    const settings =
      this.host.configModel.migratedLegacyDecisiveAutomation;
    const invalidFields =
      this.host.configModel.unmigratedLegacyDecisiveFields;
    const suppliedFields = [
      'autoDecisive',
      'ticketReserve',
      'templateId',
    ] as const;
    const supplied = suppliedFields.filter(field => (
      Object.prototype.hasOwnProperty.call(settings, field)
    ));
    if (supplied.length === 0) {
      if (invalidFields.length > 0) {
        await showAlert(
          '旧版决战配置暂未迁移',
          `以下字段格式无法识别，已继续保留在 usersettings.yaml：\n${
            invalidFields.join('、')
          }`,
        );
      }
      return false;
    }

    const bridge = this.gateway;
    if (
      typeof bridge?.migrateLegacyDecisiveAutomation !== 'function'
    ) {
      await showAlert(
        '旧版决战配置暂未迁移',
        '当前配置迁移接口不可用，原字段仍保留在 usersettings.yaml。'
          + '请完整重启 GUI 后重试。',
      );
      return false;
    }

    try {
      const verified =
        await bridge.migrateLegacyDecisiveAutomation(settings);
      for (const field of supplied) {
        if (verified[field] !== settings[field]) {
          throw new Error(`回读字段不一致: ${field}`);
        }
      }
      const summary = this.legacyDecisiveMigrationSummary(settings);
      if (invalidFields.length > 0) {
        summary.push(
          `格式无法识别并继续保留在 usersettings.yaml：${
            invalidFields.join('、')
          }`,
        );
      }
      summary.push(
        '',
        '自动决战开关和模板已升级为正式 GUI 自动化设置；'
          + '决战票保留仅无损保存，不参与执行轮数。'
          + '迁移不会覆盖当前决战计划。',
      );
      await showAlert('旧版决战配置已升级', summary.join('\n'));
      this.host.configModel.markLegacyDecisiveAutomationMigrated(
        settings,
      );
      return true;
    } catch (error) {
      Logger.warn(
        `旧版决战配置迁移失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await showAlert(
        '旧版决战配置迁移失败',
        '原字段仍保留在 usersettings.yaml，将在下次启动时重试。',
      );
      return false;
    }
  }

  /** 生成人能直接核对的逐字段迁移结果。 */
  private legacyDecisiveMigrationSummary(
    settings: LegacyDecisiveAutomationSettings,
  ): string[] {
    const summary: string[] = [];
    if (
      Object.prototype.hasOwnProperty.call(settings, 'autoDecisive')
    ) {
      summary.push(
        `自动决战：${settings.autoDecisive ? '开启' : '关闭'}`,
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(settings, 'ticketReserve')
    ) {
      summary.push(`决战票保留：${settings.ticketReserve}`);
    }
    if (
      Object.prototype.hasOwnProperty.call(settings, 'templateId')
    ) {
      summary.push(`决战模板：${settings.templateId}`);
    }
    return summary;
  }

  /** 渲染配置视图 */
  renderConfig(): void {
    const cfg = this.host.configModel.current;
    const gui = this.host.configModel.currentGuiAutomation;
    const windowPreferences = this.gateway?.getWindowPreferences() ?? {
      defaultWidth: 1280,
      defaultHeight: 720,
      rememberBounds: false,
      closeBehavior: 'ask' as const,
    };
    const vo: ConfigViewObject = {
      emulatorType: cfg.emulator.type,
      emulatorPath: cfg.emulator.path || '',
      emulatorSerial: cfg.emulator.serial || '',
      gameApp: cfg.account.game_app,
      updateMode: this.gateway?.getUpdateMode()
        ?? (browserStorageStore.get('updateMode') === 'manual'
          ? 'manual'
          : 'auto'),
      allowTestUpdates: this.gateway?.getAllowTestUpdates?.() === true,
      autoExpedition: cfg.daily_automation.auto_expedition,
      expeditionInterval: gui.expeditionInterval,
      autoBattle: cfg.daily_automation.auto_battle,
      battleType: cfg.daily_automation.battle_type,
      autoExercise: cfg.daily_automation.auto_exercise,
      exerciseFleetId: cfg.daily_automation.exercise_fleet_id ?? 1,
      battleTimes: gui.battleTimes,
      autoNormalFight: cfg.daily_automation.auto_normal_fight,
      normalFightTasks: cfg.daily_automation.normal_fight_tasks,
      normalFightRemaining: cfg.daily_automation.normal_fight_tasks.length > 0
        ? this.host.scheduler.normalFightTotalRemaining(
            cfg.daily_automation.normal_fight_tasks,
          )
        : null,
      autoDecisive: gui.autoDecisive,
      autoRecover: gui.autoRecover,
      decisiveTemplateId: gui.decisiveTemplateId,
      autoLoot: gui.autoLoot,
      lootPlanSource: gui.lootPlanSource,
      lootPlanId: gui.lootPlanId,
      lootPlans: structuredClone(gui.lootPlans),
      lootStopCount: gui.lootStopCount,
      intensifyTargetShip: cfg.intensify.target_ship,
      intensifyMaterialShipTypes: cfg.intensify.material_ship_types,
      intensifyMaxMaterials: cfg.intensify.max_materials,
      intensifyProtectedShips: cfg.intensify.protected_ships,
      intensifyReuseTargetInventoryBaseline: cfg.intensify.reuse_target_inventory_baseline ?? false,
      logLevel: cfg.log.level,
      logRoot: cfg.log.root,
      themeMode: getThemeMode(),
      accentColor: getAccentColor(),
      debugMode: browserStorageStore.get('debugMode') === 'true',
      backendPort: this.gateway?.getBackendPort() ?? 8438,
      backendStartupMode:
        this.gateway?.getBackendStartupMode() ?? 'managed',
      backendRepoPath: this.gateway?.getBackendRepoPath() ?? '',
      ocrGpuMode: this.gateway?.getOcrGpuMode() ?? 'auto',
      bundledTorchCuda: this.readBundledTorchCuda(),
      ocrMirror: cfg.ocr.mirror,
      enhancedShipOcr: cfg.ocr.enhanced_ship_ocr,
      ocrConfidence: cfg.ocr.ship_name_match_confidence,
      shipNameAliasesText: formatStringMap(
        cfg.ocr.ship_name_aliases,
      ),
      shipNameCorrectionsText: formatStringMap(
        cfg.ocr.ship_name_corrections,
      ),
      cudaPath: this.gateway?.getCudaPath() ?? '',
      saveBackendScreenshots:
        this.gateway?.getSaveBackendScreenshots() ?? false,
      pythonPath: this.gateway?.getPythonPath() ?? '',
      defaultWindowWidth: windowPreferences.defaultWidth,
      defaultWindowHeight: windowPreferences.defaultHeight,
      rememberWindowBounds: windowPreferences.rememberBounds,
      closeBehavior: windowPreferences.closeBehavior,
      operationDelayMin: cfg.operation_delay_min,
      operationDelayMax: cfg.operation_delay_max,
      dockFullMode: cfg.dock_full_mode,
      dockFullDestroy: cfg.dock_full_destroy,
      repairManually: cfg.repair_manually,
      bathroomCount: cfg.bathroom_count,
      destroyShipWorkMode: cfg.destroy_ship_work_mode,
      destroyShipTypes: cfg.destroy_ship_types,
      removeEquipmentMode: cfg.remove_equipment_mode,
      planRoot: cfg.plan_root ?? '',
    };
    this.host.configView.render(vo);
    this.savedConfigSnapshot = this.configSnapshot();
  }

  /**
   * 保存配置并同步各组件。silent 用于自动保存：不弹成功提示，错误显示在页面保存状态里，
   * 只有模拟器设置变化时才尝试重连。返回是否保存成功。
   */
  async saveConfig(options: { silent?: boolean } = {}): Promise<boolean> {
    const silent = options.silent === true;
    const report = async (title: string, message: string): Promise<void> => {
      if (silent) {
        this.host.configView.setSaveStatus('error', `${title}：${message}`);
      } else {
        await showAlert(title, message);
      }
    };
    const previousEmulator = JSON.stringify(this.host.configModel.current.emulator);
    let collected: ConfigViewObject;
    let shipNameAliases: Record<string, string>;
    let shipNameCorrections: Record<string, string>;
    try {
      collected = this.host.configView.collect();
      shipNameAliases = parseStringMap(
        collected.shipNameAliasesText,
        '自定义舰名映射',
      );
      shipNameCorrections = parseStringMap(
        collected.shipNameCorrectionsText,
        '识别纠错规则',
      );
    } catch (error) {
      await report('设置格式错误', error instanceof Error ? error.message : String(error));
      return false;
    }
    const bridge = this.gateway;
    if (!bridge || typeof bridge.commitGuiSettings !== 'function') {
      await report('保存失败', '设置保存接口不完整，请完整重启 GUI 后再操作。');
      return false;
    }

    if (collected.backendStartupMode === 'external' && !collected.backendRepoPath.trim()) {
      await report('请配置本地后端路径', '启用“使用本地后端”时必须选择本地后端仓库路径。');
      return false;
    }

    try {
      const candidateModel = new ConfigModel();
      candidateModel.loadFromYaml(this.host.configModel.toYaml());
      candidateModel.replaceGuiAutomation(
        this.host.configModel.currentGuiAutomation,
      );
      this.applyCollectedConfig(
        candidateModel,
        collected,
        shipNameAliases,
        shipNameCorrections,
      );
      candidateModel.markLegacyGuiAutomationMigrated();

      const committed = await bridge.commitGuiSettings({
        updateMode: collected.updateMode,
        allowTestUpdates: collected.allowTestUpdates,
        backendPort: collected.backendPort,
        backendStartupMode: collected.backendStartupMode,
        backendRepoPath: collected.backendRepoPath || null,
        ocrGpuMode: collected.ocrGpuMode,
        cudaPath: collected.cudaPath || null,
        saveBackendScreenshots: collected.saveBackendScreenshots,
        pythonPath: collected.pythonPath || null,
        windowPreferences: {
          defaultWidth: collected.defaultWindowWidth,
          defaultHeight: collected.defaultWindowHeight,
          rememberBounds: collected.rememberWindowBounds,
          closeBehavior: collected.closeBehavior,
        },
        automation: candidateModel.currentGuiAutomation,
        usersettingsYaml: candidateModel.toYaml(),
      });

      this.applyCollectedConfig(
        this.host.configModel,
        collected,
        shipNameAliases,
        shipNameCorrections,
      );
      this.host.configModel.replaceGuiAutomation(committed.automation);
      this.host.configModel.markLegacyGuiAutomationMigrated();

      browserStorageStore.set('themeMode', collected.themeMode);
      browserStorageStore.set('accentColor', collected.accentColor);
      browserStorageStore.set(
        'debugMode',
        String(collected.debugMode),
      );
      browserStorageStore.set('updateMode', collected.updateMode);
      this.host.mainView.setDebugMode(collected.debugMode);
      applyTheme();

      void this.host.automationSync.sync();
      this.refreshNormalFightRemaining();
      this.savedConfigSnapshot = this.configSnapshot(collected);

      Logger.info('设置已保存，后端启动项将在重启后生效');
    } catch (error) {
      await report('保存失败', error instanceof Error ? error.message : String(error));
      return false;
    }
    if (silent) {
      this.host.configView.setSaveStatus('saved', '已自动保存');
    } else {
      showSaveSuccess('设置保存成功');
    }

    // 未连接 → 尝试重连（自动保存时只在模拟器设置变化后重连，避免每次修改都重连）
    const emulatorChanged = JSON.stringify(this.host.configModel.current.emulator) !== previousEmulator;
    if (this.host.scheduler.status === 'not_connected' && (!silent || emulatorChanged)) {
      const alive = await this.host.scheduler.ping();
      if (alive) {
        Logger.info('配置已更新，正在重新连接模拟器…');
        this.host.startupCtrl?.startSystem();
      } else {
        Logger.warn('后端未运行，请重启应用');
      }
    }
    return true;
  }

  /** 使用已保存的自动出征任务刷新今日剩余次数。 */
  refreshNormalFightRemaining(): void {
    const tasks = this.host.configModel.current
      .daily_automation
      .normal_fight_tasks;
    this.host.configView.setNormalFightRemaining(
      tasks,
      this.host.scheduler.normalFightTotalRemaining(tasks),
    );
  }

  /** 使用统一的表单收集结果生成可比较快照。 */
  private configSnapshot(
    collected = this.host.configView.collect(),
  ): string {
    return JSON.stringify({
      ...collected,
      normalFightRemaining: null,
    });
  }

  /** 把设置页输入应用到指定模型，供候选配置和正式提交复用。 */
  private applyCollectedConfig(
    model: ConfigModel,
    collected: ConfigViewObject,
    shipNameAliases: Record<string, string>,
    shipNameCorrections: Record<string, string>,
  ): void {
    model.update({
      emulator: {
        type: collected.emulatorType,
        path: collected.emulatorPath || undefined,
        serial: collected.emulatorSerial || undefined,
      },
      account: { game_app: collected.gameApp },
      ocr: {
        ...model.current.ocr,
        // 旧版后端仍读取 ocr.gpu；仅显式 CUDA 模式映射为 true，
        // auto/cpu 均由权威加速模式决定并兼容写为 false。
        gpu: collected.ocrGpuMode === 'cuda',
        mirror: collected.ocrMirror,
        enhanced_ship_ocr: collected.enhancedShipOcr,
        ship_name_match_confidence: collected.ocrConfidence,
        ship_name_aliases: shipNameAliases,
        ship_name_corrections: shipNameCorrections,
      },
      log: {
        ...model.current.log,
        level: collected.logLevel,
        root: collected.logRoot,
      },
      daily_automation: {
        ...model.current.daily_automation,
        auto_expedition: collected.autoExpedition,
        auto_battle: collected.autoBattle,
        battle_type: collected.battleType,
        auto_exercise: collected.autoExercise,
        exercise_fleet_id: collected.exerciseFleetId,
        auto_normal_fight: collected.autoNormalFight,
        normal_fight_tasks: collected.normalFightTasks,
      },
      operation_delay_min: collected.operationDelayMin,
      operation_delay_max: collected.operationDelayMax,
      dock_full_mode: collected.dockFullMode,
      dock_full_destroy: collected.dockFullMode > 0,
      repair_manually: collected.repairManually,
      bathroom_count: collected.bathroomCount,
      destroy_ship_work_mode: collected.destroyShipWorkMode,
      destroy_ship_types: collected.destroyShipTypes,
      remove_equipment_mode: collected.removeEquipmentMode,
      plan_root: collected.planRoot || undefined,
      intensify: {
        target_ship: collected.intensifyTargetShip,
        material_ship_types: collected.intensifyMaterialShipTypes,
        max_materials: collected.intensifyMaxMaterials,
        protected_ships: collected.intensifyProtectedShips,
        reuse_target_inventory_baseline: collected.intensifyReuseTargetInventoryBaseline,
      },
    });
    model.updateGuiAutomation({
      expeditionInterval: collected.expeditionInterval,
      battleTimes: collected.battleTimes,
      autoDecisive: collected.autoDecisive,
      autoRecover: collected.autoRecover,
      decisiveTemplateId: collected.decisiveTemplateId,
      autoLoot: collected.autoLoot,
      lootPlanSource: collected.lootPlanSource,
      lootPlanId: collected.lootPlanId,
      lootPlans: collected.lootPlans,
      lootStopCount: collected.lootStopCount,
    });
  }

  /** 自动检测模拟器信息，仅在配置为空时填充 */
  async detectAndApplyEmulator(): Promise<void> {
    const bridge = this.gateway;
    if (!bridge?.detectEmulator) return;

    const cfg = this.host.configModel.current;
    if (cfg.emulator.path && cfg.emulator.serial) return;

    try {
      const result = await bridge.detectEmulator();
      if (!result) return;

      const patch: Partial<EmulatorConfig> = {};
      if (!cfg.emulator.path && result.path) patch.path = result.path;
      if (!cfg.emulator.serial && result.serial) patch.serial = result.serial;
      if (result.type) patch.type = result.type;

      if (Object.keys(patch).length > 0) {
        this.host.configModel.update({
          emulator: { ...cfg.emulator, ...patch },
        });
        const yamlStr = this.host.configModel.toYaml();
        await bridge.saveFile('usersettings.yaml', yamlStr);
        Logger.debug(`自动检测到模拟器: type=${result.type} path=${result.path} serial=${result.serial}`);
      }
    } catch (e) {
      Logger.debug(`模拟器自动检测失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 首次运行三步向导：选择模拟器 → 测试连接（截图确认）→ 完成。 */
  showSetupWizard(): Promise<void> {
    const view = this.host.setupView;
    const cfg = this.host.configModel.current;
    const emuType = cfg.emulator.type || '雷电';
    view.show({
      emuType,
      serial: cfg.emulator.serial || DEFAULT_SERIALS[emuType] || '',
      detectedPath: cfg.emulator.path || '',
    });

    const runTest = async (): Promise<void> => {
      const { serial } = view.collectValues();
      view.setTesting();
      const capture = this.gateway?.captureAdbScreenshot;
      if (!capture) {
        view.setTestResult({ success: false, message: '当前环境不支持截图测试，可以跳过' });
        return;
      }
      try {
        const result = await capture(serial);
        view.setTestResult(result);
        Logger.debug(`向导连接测试: serial=${serial} success=${result.success} ${result.message}`);
      } catch (error) {
        view.setTestResult({
          success: false,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };

    const goToFinish = (): void => {
      const vals = view.collectValues();
      view.setSummary(vals.emuType, vals.serial);
      view.showStep(3);
    };

    return new Promise<void>((resolve) => {
      view.onTypeChange = (type) => {
        const { serial } = view.collectValues();
        const knownDefaults = Object.values(DEFAULT_SERIALS);
        if (!serial || knownDefaults.includes(serial)) {
          view.setSerialValue(DEFAULT_SERIALS[type] ?? '');
        }
      };

      view.onCheckAdb = async () => {
        const bridge = this.gateway;
        if (!bridge?.checkAdbDevices) return;
        view.setCheckAdbLoading(true);
        try {
          const devices = await bridge.checkAdbDevices();
          const online = devices.filter(d => d.status === 'device');
          if (online.length > 0) {
            view.setSerialValue(online[0].serial);
            view.setSerialHint(`已检测到设备: ${online.map(d => d.serial).join(', ')}`, 'info');
          } else {
            view.setSerialHint('未发现在线设备，请确认模拟器已启动；网络地址形式的端口可直接填写后测试。', 'error');
          }
        } catch {
          view.setSerialHint('检测失败，请手动填写。', 'error');
        } finally {
          view.setCheckAdbLoading(false);
        }
      };

      view.onNext = () => {
        if (!view.collectValues().serial) {
          view.setSerialHint('请填写 ADB 地址（不能为空）', 'error');
          view.focusSerial();
          return;
        }
        view.showStep(2);
        void runTest();
      };
      view.onRetest = () => void runTest();
      view.onSkipTest = goToFinish;
      view.onConfirmScreen = goToFinish;
      view.onBack = (from) => view.showStep(from === 3 ? 2 : 1);

      view.onConfirm = async () => {
        const vals = view.collectValues();
        this.host.configModel.update({
          emulator: {
            ...this.host.configModel.current.emulator,
            type: vals.emuType,
            serial: vals.serial,
          },
        });

        const bridge = this.gateway;
        if (bridge) {
          await bridge.saveFile('usersettings.yaml', this.host.configModel.toYaml());
        }

        browserStorageStore.set('setupComplete', 'true');
        view.hide();
        Logger.info(`初始配置完成: 模拟器=${vals.emuType}, serial=${vals.serial}`);
        resolve();
      };
    });
  }

}
