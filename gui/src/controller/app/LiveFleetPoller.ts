/** 任务运行时定时读取后端上下文，取出本次出击舰队的实时等级和血量。 */
import type { ApiResponse, GameContextData } from '../../types/api.js';
import type { FleetShipDamage } from '../../types/view.js';

export interface LiveFleetShip {
  readonly name: string;
  readonly level: number;
  readonly damage: FleetShipDamage;
}

export interface LiveFleetApi {
  gameContext(): Promise<ApiResponse<GameContextData>>;
}

const POLL_INTERVAL_MS = 4000;
/** 后端与 GUI 同机运行，留一点余量避免任务刚开始时的出击被判成旧数据。 */
const START_SKEW_SECONDS = 5;

function toDamage(state: number): FleetShipDamage | null {
  if (state === 0) return 'normal';
  if (state === 1) return 'moderate';
  if (state === 2) return 'severe';
  return null;
}

/** 把 /api/game/context 的结果转换成本次任务的出击舰队；不属于本次任务时返回 null。 */
export function liveFleetFromContext(
  data: GameContextData | undefined,
  taskStartedAtSeconds: number,
): LiveFleetShip[] | null {
  if (!data) return null;
  const fleetId = data.active_fleet_id;
  const updatedAt = data.active_fleet_updated_at ?? 0;
  if (fleetId == null || updatedAt < taskStartedAtSeconds) return null;
  const fleet = data.fleets?.find(item => item.fleet_id === fleetId);
  if (!fleet) return null;
  const ships: LiveFleetShip[] = [];
  for (const ship of fleet.ships.slice(0, 6)) {
    const damage = toDamage(ship.damage_state);
    if (!damage) continue;
    ships.push({ name: ship.name ?? '', level: ship.level ?? 0, damage });
  }
  return ships.length > 0 ? ships : null;
}

function signature(ships: readonly LiveFleetShip[] | null): string {
  return ships
    ? ships.map(ship => `${ship.name}|${ship.level}|${ship.damage}`).join(';')
    : '';
}

export class LiveFleetPoller {
  private taskId: string | null = null;
  private taskStartedAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private ships: LiveFleetShip[] | null = null;

  constructor(
    private readonly api: LiveFleetApi,
    private readonly onChange: () => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** 当前任务的实时舰队；还没有出击数据时为 null。 */
  get current(): readonly LiveFleetShip[] | null {
    return this.ships;
  }

  /** 每次渲染时调用：运行任务变化时重置，没有任务时停止轮询。 */
  sync(runningTaskId: string | null): void {
    if (runningTaskId === this.taskId) return;
    this.taskId = runningTaskId;
    this.ships = null;
    this.stop();
    if (runningTaskId === null) return;
    this.taskStartedAt = this.now() / 1000 - START_SKEW_SECONDS;
    this.timer = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
    void this.poll();
  }

  dispose(): void {
    this.taskId = null;
    this.ships = null;
    this.stop();
  }

  private stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async poll(): Promise<void> {
    if (this.inFlight || this.taskId === null) return;
    const taskId = this.taskId;
    this.inFlight = true;
    try {
      const response = await this.api.gameContext();
      if (taskId !== this.taskId || !response.success) return;
      const next = liveFleetFromContext(response.data, this.taskStartedAt);
      if (signature(next) === signature(this.ships)) return;
      this.ships = next;
      this.onChange();
    } catch {
      // 后端暂时不可用时保留上一次的状态，下次轮询再试。
    } finally {
      this.inFlight = false;
    }
  }
}
