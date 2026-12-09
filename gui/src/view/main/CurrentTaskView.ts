/** 总览页标题栏运行状态、当前任务卡片摘要和最新日志条。 */
import type { LogEntryVO, MainViewObject } from '../../types/view.js';
import { resolveTaskProgressPercent } from './TaskQueueView';

type TaskType = NonNullable<MainViewObject['currentTask']>['type'];

const TASK_TYPE_LABELS: Record<TaskType, string> = {
  normal_fight: '常规出征',
  event_fight: '活动',
  campaign: '战役',
  exercise: '演习',
  expedition: '远征',
  decisive: '决战',
};

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export class CurrentTaskView {
  private readonly runState = byId('main-run-state');
  private readonly runStateText = byId('main-run-state-text');
  private readonly dateLine = byId('main-date-line');
  private readonly tag = byId('current-task-tag');
  private readonly elapsed = byId('current-task-elapsed');
  private readonly summary = byId('current-task-summary');
  private readonly name = byId('current-task-name');
  private readonly meta = byId('current-task-meta');
  private readonly rounds = byId('current-task-rounds');
  private readonly roundsLabel = byId('current-task-rounds-label');
  private readonly track = byId('current-task-track');
  private readonly fill = byId('current-task-fill');
  private readonly logTime = byId('latest-log-time');
  private readonly logChannel = byId('latest-log-channel');
  private readonly logMessage = byId('latest-log-message');

  private runningTaskId: string | null = null;
  private startedAt = 0;
  private elapsedTimer: number | null = null;

  constructor() {
    byId('latest-log-strip')?.addEventListener('click', () => {
      document.querySelector<HTMLElement>('.nav-tab[data-page="logs"]')?.click();
    });
    this.renderDateLine();
  }

  render(vo: MainViewObject): void {
    this.renderDateLine();
    if (this.runState) this.runState.dataset['state'] = vo.status;
    if (this.runStateText) this.runStateText.textContent = vo.statusText;

    const item = vo.runningTaskId
      ? vo.taskQueue.find(task => task.id === vo.runningTaskId)
      : undefined;
    const task = vo.currentTask;

    if (!task || !item) {
      this.runningTaskId = null;
      this.stopElapsedTimer();
      if (this.summary) this.summary.hidden = true;
      if (this.track) this.track.hidden = true;
      if (this.tag) this.tag.hidden = true;
      if (this.elapsed) this.elapsed.textContent = '';
      return;
    }

    if (item.id !== this.runningTaskId) {
      this.runningTaskId = item.id;
      this.startedAt = Date.now();
    }
    this.startElapsedTimer();

    if (this.summary) this.summary.hidden = false;
    if (this.name) this.name.textContent = task.name;
    if (this.meta) {
      const parts = [TASK_TYPE_LABELS[task.type] ?? '任务'];
      if (item.acquisitionText) parts.push(item.acquisitionText);
      this.meta.textContent = parts.join(' · ');
    }
    if (this.tag) {
      this.tag.hidden = !item.priorityLabel;
      this.tag.textContent = item.priorityLabel;
    }

    const { value, label } = this.describeProgress(item);
    if (this.rounds) this.rounds.textContent = value;
    if (this.roundsLabel) this.roundsLabel.textContent = label;

    if (this.track && this.fill) {
      this.track.hidden = false;
      const pct = resolveTaskProgressPercent(item, true);
      this.fill.style.width = `${(pct * 100).toFixed(1)}%`;
    }
  }

  appendLog(entry: LogEntryVO): void {
    if (entry.level === 'debug') return;
    if (this.logTime) this.logTime.textContent = entry.time;
    if (this.logChannel) {
      this.logChannel.hidden = !entry.channel;
      this.logChannel.textContent = entry.channel;
      this.logChannel.dataset['level'] = entry.level === 'warn' ? 'warning' : entry.level;
    }
    if (this.logMessage) this.logMessage.textContent = entry.message;
  }

  private describeProgress(
    item: MainViewObject['taskQueue'][number],
  ): { value: string; label: string } {
    if (item.unlimited) {
      return { value: item.progress || '∞', label: '无限轮次' };
    }
    if (item.totalTimes > 1) {
      const parts = item.progress?.split('/') ?? [];
      const backendTotal = parts.length === 2 ? parseInt(parts[1], 10) : NaN;
      if (Number.isFinite(backendTotal) && backendTotal > 1) {
        return { value: `${parts[0].trim()} / ${backendTotal}`, label: '轮次' };
      }
      const current = item.totalTimes - item.remaining + 1;
      return { value: `${current} / ${item.totalTimes}`, label: '轮次' };
    }
    return { value: item.progress?.replace('/', ' / ') || '-', label: '进度' };
  }

  private renderDateLine(): void {
    if (!this.dateLine) return;
    const now = new Date();
    this.dateLine.textContent =
      `${now.getMonth() + 1}月${now.getDate()}日 星期${WEEKDAYS[now.getDay()]} · 每日额度 00:00 重置`;
  }

  private updateElapsed(): void {
    if (this.elapsed) {
      this.elapsed.textContent = `已用时 ${formatElapsed(Date.now() - this.startedAt)}`;
    }
  }

  private startElapsedTimer(): void {
    this.updateElapsed();
    if (this.elapsedTimer !== null) return;
    this.elapsedTimer = window.setInterval(() => this.updateElapsed(), 1000);
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer === null) return;
    window.clearInterval(this.elapsedTimer);
    this.elapsedTimer = null;
  }
}
