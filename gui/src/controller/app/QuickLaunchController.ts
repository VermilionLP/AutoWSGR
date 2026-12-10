/**
 * 总览页“最近计划”：记录最近运行或加入队列的出征计划，提供一键运行和按次数加入队列。
 * 计划的读取、展开和入队复用 loadManagedPlanToQueue，与“加载计划”完全一致。
 */
import { browserStorageStore, type StorageStore } from '../../adapter/StorageAdapter';
import type { Scheduler } from '../../model/scheduler';
import type { PlanPresetSource } from '../../types/ipc.js';
import type { RecentPlanViewObject } from '../../types/view.js';
import { Logger } from '../../utils/Logger';
import { showAlert } from '../../view/shared/DialogHelper';
import type { QuickLaunchView } from '../../view/main/QuickLaunchView';
import { loadManagedPlanToQueue } from '../taskGroup/queueLoader';

export interface RecentPlanRef {
  readonly source: PlanPresetSource;
  readonly file: string;
  readonly kind: 'battle' | 'preset';
  readonly name: string;
  /** 0 表示使用计划文件里的次数。 */
  readonly times: number;
}

export interface QuickLaunchHost {
  readonly scheduler: Scheduler;
  getShipNameAliases(): Readonly<Record<string, string>>;
  renderMain(): void;
  startQueue(): void;
}

const STORAGE_KEY = 'recentBattlePlans';
const MAX_RECENT = 5;

function parseRecent(raw: string | null): RecentPlanRef[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry): RecentPlanRef[] => {
      const item = entry as Partial<RecentPlanRef>;
      if (typeof item.file !== 'string' || typeof item.name !== 'string') return [];
      return [{
        source: item.source === 'system' ? 'system' : 'user',
        file: item.file,
        kind: item.kind === 'preset' ? 'preset' : 'battle',
        name: item.name,
        times: Number.isFinite(item.times) ? Math.max(0, Math.trunc(Number(item.times))) : 0,
      }];
    }).slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

export class QuickLaunchController {
  private recent: RecentPlanRef[];

  constructor(
    private readonly host: QuickLaunchHost,
    private readonly view: QuickLaunchView,
    private readonly storage: StorageStore = browserStorageStore,
  ) {
    this.recent = parseRecent(storage.get(STORAGE_KEY));
    view.onRun = (index, times) => void this.launch(index, times, true);
    view.onQueue = (index, times) => void this.launch(index, times, false);
    view.onRemove = index => this.remove(index);
  }

  render(): void {
    const items: RecentPlanViewObject[] = this.recent.map(ref => ({
      name: ref.name,
      times: ref.times,
      system: ref.source === 'system',
    }));
    this.view.render(items);
  }

  /** 记录一次运行或入队，最近的排在最前。 */
  record(ref: RecentPlanRef): void {
    this.recent = [
      ref,
      ...this.recent.filter(item => item.source !== ref.source || item.file !== ref.file),
    ].slice(0, MAX_RECENT);
    this.persist();
    this.render();
  }

  /** 把计划加入队列；start 为 true 时随后开始执行。 */
  async queuePlan(ref: RecentPlanRef, times: number, start: boolean): Promise<boolean> {
    try {
      await loadManagedPlanToQueue({ plan: { ...ref, times } }, this.host);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      Logger.error(`加入队列失败：${message}`);
      await showAlert('加入队列失败', message);
      return false;
    }
    this.record({ ...ref, times });
    if (start) this.host.startQueue();
    return true;
  }

  private async launch(index: number, times: number, start: boolean): Promise<void> {
    const ref = this.recent[index];
    if (!ref) return;
    await this.queuePlan(ref, Math.max(0, Math.trunc(times) || 0), start);
  }

  private remove(index: number): void {
    if (!this.recent[index]) return;
    this.recent = this.recent.filter((_, itemIndex) => itemIndex !== index);
    this.persist();
    this.render();
  }

  private persist(): void {
    this.storage.set(STORAGE_KEY, JSON.stringify(this.recent));
  }
}
