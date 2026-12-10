/** 总览页“最近计划”卡片：一键运行或按次数加入队列。 */
import type { RecentPlanViewObject } from '../../types/view.js';

export class QuickLaunchView {
  private readonly list: HTMLElement | null = document.getElementById('quick-launch-list');

  onRun?: (index: number, times: number) => void;
  onQueue?: (index: number, times: number) => void;
  onRemove?: (index: number) => void;

  constructor(onMore: () => void) {
    document.getElementById('btn-quick-launch-more')?.addEventListener('click', onMore);
    this.list?.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-quick-action]');
      const row = button?.closest<HTMLElement>('[data-quick-index]');
      if (!button || !row) return;
      const index = Number(row.dataset['quickIndex']);
      const input = row.querySelector<HTMLInputElement>('input');
      // 留空表示使用计划文件里的次数。
      const times = Math.max(0, Math.trunc(Number(input?.value) || 0));
      const action = button.dataset['quickAction'];
      if (action === 'run') this.onRun?.(index, times);
      else if (action === 'queue') this.onQueue?.(index, times);
      else if (action === 'remove') this.onRemove?.(index);
    });
  }

  render(items: readonly RecentPlanViewObject[]): void {
    if (!this.list) return;
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'quick-launch-empty';
      empty.textContent = '运行或加入队列过的计划会显示在这里，下次一键启动。';
      this.list.replaceChildren(empty);
      return;
    }
    this.list.replaceChildren(...items.map((item, index) => {
      const row = document.createElement('div');
      row.className = 'quick-launch-item';
      row.dataset['quickIndex'] = String(index);

      const name = document.createElement('span');
      name.className = 'quick-launch-name';
      name.textContent = item.name;
      name.title = item.system ? `${item.name}（系统计划）` : item.name;

      const times = document.createElement('input');
      times.type = 'number';
      times.className = 'input input-sm quick-launch-times';
      times.min = '1';
      times.max = '99999';
      times.value = item.times > 0 ? String(item.times) : '';
      times.placeholder = '默认';
      times.title = '次数（留空使用计划设置的次数）';
      times.setAttribute('aria-label', `${item.name} 次数`);

      const button = (label: string, action: string, className: string, title?: string) => {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = `btn btn-small ${className}`.trim();
        element.dataset['quickAction'] = action;
        element.textContent = label;
        if (title) element.title = title;
        return element;
      };
      row.append(
        name,
        times,
        button('运行', 'run', 'btn-primary', '加入队列并开始执行'),
        button('加入队列', 'queue', ''),
        button('×', 'remove', 'quick-launch-remove', '从最近计划中移除'),
      );
      return row;
    }));
  }
}
