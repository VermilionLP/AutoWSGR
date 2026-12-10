/** 渲染当前舰队舰船、等级和损伤状态预览。 */
import type { DailySortieStatsSnapshot } from '../../types/statistics.js';
import type { CurrentFleetShipVO, FleetShipDamage } from '../../types/view.js';
import { createShipArtwork } from '../plan/ShipArtwork';

const DAMAGE_LABELS: Record<FleetShipDamage, string> = {
  normal: '正常',
  moderate: '中破',
  severe: '大破',
};

function formatCount(count: number, limit?: number): string {
  if (count === 0) return '-';
  return limit === undefined ? String(count) : `${count}/${limit}`;
}

/** 在主页展示当前运行任务明确携带的舰队。 */
export class FleetPreviewView {
  private readonly grid: HTMLElement;
  private readonly empty: HTMLElement;
  private currentShips: readonly CurrentFleetShipVO[] = [];
  private renderedSignature = '';
  private currentStats: DailySortieStatsSnapshot | null = null;
  private shipDetailsPinned = false;
  private readonly statsRoot: HTMLElement;
  private readonly battleCount: HTMLElement;
  private readonly quickRepairCount: HTMLElement;
  private readonly bathRepairCount: HTMLElement;
  private readonly lootCount: HTMLElement;
  private readonly shipCount: HTMLElement;
  private readonly expeditionCount: HTMLElement;
  private readonly shipToggle: HTMLButtonElement;
  private readonly shipDetails: HTMLElement;
  private readonly shipDropList: HTMLElement;
  private readonly dropNotice: HTMLElement;
  private readonly gradeCounts: Record<string, HTMLElement>;

  constructor() {
    this.grid = document.getElementById('current-fleet-preview')!;
    this.empty = document.getElementById('current-fleet-empty')!;
    this.statsRoot = document.getElementById('daily-sortie-stats')!;
    this.battleCount = document.getElementById('daily-battle-count')!;
    this.quickRepairCount = document.getElementById(
      'daily-quick-repair-count',
    )!;
    this.bathRepairCount = document.getElementById(
      'daily-bath-repair-count',
    )!;
    this.lootCount = document.getElementById('daily-loot-count')!;
    this.shipCount = document.getElementById('daily-ship-count')!;
    this.expeditionCount = document.getElementById(
      'daily-expedition-count',
    )!;
    this.shipToggle = document.getElementById(
      'daily-ship-toggle',
    ) as HTMLButtonElement;
    this.shipDetails = document.getElementById('daily-ship-details')!;
    this.shipDropList = document.getElementById('daily-ship-drop-list')!;
    this.dropNotice = document.getElementById('daily-drop-notice')!;
    this.gradeCounts = {
      SS: document.getElementById('daily-grade-ss')!,
      S: document.getElementById('daily-grade-s')!,
      A: document.getElementById('daily-grade-a')!,
      B: document.getElementById('daily-grade-b')!,
      C: document.getElementById('daily-grade-c')!,
      D: document.getElementById('daily-grade-d')!,
    };
    this.shipToggle.addEventListener('click', () => {
      if (!this.currentStats) return;
      if (!this.shipDetailsPinned && this.currentStats.dropNotice) {
        this.shipDetailsPinned = true;
      } else {
        this.shipDetailsPinned = !this.shipDetailsPinned;
      }
      this.renderStats(this.currentStats);
    });
  }

  render(
    ships: readonly CurrentFleetShipVO[],
    hasRunningTask: boolean,
    stats: DailySortieStatsSnapshot,
  ): void {
    this.currentStats = stats;
    this.renderStats(stats);
    this.currentShips = ships
      .filter(ship => Boolean(ship.name) || ship.damage !== undefined)
      .slice(0, 6);
    const hasFleet = this.currentShips.length > 0;
    this.grid.hidden = !hasFleet;
    this.empty.hidden = hasFleet;
    this.empty.textContent = hasRunningTask
      ? '当前任务没有关联队伍'
      : '当前无任务执行';

    if (!hasFleet) {
      this.grid.replaceChildren();
      this.renderedSignature = '';
      return;
    }

    this.renderCards();
  }

  private renderStats(stats: DailySortieStatsSnapshot): void {
    this.battleCount.textContent = formatCount(stats.battleCount);
    this.quickRepairCount.textContent = formatCount(stats.quickRepairCount);
    this.bathRepairCount.textContent = formatCount(stats.bathRepairCount);
    this.lootCount.textContent = formatCount(
      stats.lootCount,
      stats.lootLimit,
    );
    this.shipCount.textContent = formatCount(
      stats.shipCount,
      stats.shipLimit,
    );
    this.expeditionCount.textContent = formatCount(
      stats.expeditionCount,
    );
    for (const [grade, element] of Object.entries(this.gradeCounts)) {
      element.textContent = formatCount(
        stats.grades[grade as keyof typeof stats.grades],
      );
    }

    const notice = stats.dropNotice;
    this.dropNotice.hidden = !notice;
    this.dropNotice.textContent = notice
      ? `获得「${notice.shipName}」！今日第 ${notice.dailyIndex} 艘了！0v0！`
      : '';
    this.statsRoot.classList.toggle('has-drop-notice', Boolean(notice));
    this.shipToggle.classList.toggle('has-drop-notice', Boolean(notice));

    const detailsExpanded = this.shipDetailsPinned || Boolean(notice);
    this.shipToggle.setAttribute(
      'aria-expanded',
      String(detailsExpanded),
    );
    this.shipDetails.hidden = !detailsExpanded;
    if (!detailsExpanded) return;

    const fragment = document.createDocumentFragment();
    if (stats.shipDrops.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'daily-ship-drop-empty';
      empty.textContent = '今日暂无舰船掉落';
      fragment.append(empty);
    } else {
      for (const drop of stats.shipDrops) {
        const row = document.createElement('div');
        row.className = 'daily-ship-drop-item';
        const name = document.createElement('span');
        name.textContent = drop.name;
        const count = document.createElement('b');
        count.textContent = `×${drop.count}`;
        row.append(name, count);
        fragment.append(row);
      }
    }
    this.shipDropList.replaceChildren(fragment);
  }

  private renderCards(): void {
    const signature = this.currentShips
      .map(ship => [
        ship.name,
        ship.ship?.id ?? '',
        ship.ship?.portraitUrl ?? '',
        ship.shipTypeLabel ?? '',
        ship.level ?? '',
        ship.damage ?? '',
      ].join('\u0001'))
      .join('\u0000');
    if (signature === this.renderedSignature) return;
    const fragment = document.createDocumentFragment();
    this.currentShips.forEach((ship, index) => {
      fragment.append(this.createCard(ship, index));
    });
    this.grid.replaceChildren(fragment);
    this.renderedSignature = signature;
  }

  private createCard(
    preview: CurrentFleetShipVO,
    index: number,
  ): HTMLElement {
    const card = document.createElement('div');
    card.className = 'current-fleet-card';
    const displayName = preview.name || `${index + 1} 号位`;
    const details = [
      displayName,
      preview.level ? `Lv.${preview.level}` : '',
      preview.damage ? DAMAGE_LABELS[preview.damage] : '',
    ].filter(Boolean).join(' · ');
    card.title = details;
    card.setAttribute('role', 'listitem');
    card.setAttribute('aria-label', `位置 ${index + 1}：${details}`);
    if (preview.damage) card.dataset['damage'] = preview.damage;

    const ship = preview.ship;
    if (ship) {
      card.append(createShipArtwork(ship, {
        shipTypeLabel: preview.shipTypeLabel ?? ship.ship_type,
        showNumber: false,
        displayName: preview.name,
      }));
    } else {
      const placeholder = document.createElement('div');
      placeholder.className = 'current-fleet-placeholder';
      const unknown = document.createElement('span');
      unknown.className = 'current-fleet-card-unknown';
      unknown.textContent = displayName;
      placeholder.append(unknown);
      card.append(placeholder);
    }

    // 实时状态放在立绘下方单独一行，避免被立绘自身的图层盖住。
    if (preview.level || preview.damage) {
      card.classList.add('has-status');
      const status = document.createElement('div');
      status.className = 'current-fleet-status';
      if (preview.damage) {
        const hp = document.createElement('div');
        hp.className = 'current-fleet-hp';
        hp.dataset['damage'] = preview.damage;
        const fill = document.createElement('span');
        fill.className = 'current-fleet-hp-fill';
        hp.append(fill);
        status.append(hp);
      }
      const text = document.createElement('div');
      text.className = 'current-fleet-status-text';
      if (preview.level) {
        const level = document.createElement('span');
        level.className = 'current-fleet-level';
        level.textContent = `Lv.${preview.level}`;
        text.append(level);
      }
      if (preview.damage && preview.damage !== 'normal') {
        const label = document.createElement('span');
        label.className = 'current-fleet-hp-label';
        label.textContent = DAMAGE_LABELS[preview.damage];
        text.append(label);
      }
      status.append(text);
      card.append(status);
    }
    return card;
  }
}
