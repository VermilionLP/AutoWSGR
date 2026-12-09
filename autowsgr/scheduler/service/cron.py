"""定时触发 — GUI ``CronScheduler`` 的移植。

每 60 秒 tick 一次 (启动时立即 tick)，使用后端所在机器的本机时区：

- 演习：0 / 12 / 18 点刷新，上次运行早于当前时段起点时触发；
- 战役：每天一次 (固定 8 次额度)；
- 常规出击：调度器完全空闲且额度有剩余时触发，没有日期限制；
- 决战、刷胖次：每天一次。

``last_*`` 时间戳持久化到 :class:`~autowsgr.scheduler.service.store.StateStore`
的 ``cron`` 分区；pending 标记只在内存中。
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Protocol

from autowsgr.scheduler.service.clock import date_key
from autowsgr.scheduler.service.models import (
    CRON_TICK_SECONDS,
    DAILY_CAMPAIGN_TIMES,
    EXERCISE_REFRESH_HOURS,
    AutomationConfig,
    CronStateView,
)


if TYPE_CHECKING:
    from collections.abc import Callable

    from autowsgr.scheduler.service.clock import Clock, TimerHandle
    from autowsgr.scheduler.service.store import StateStore


class CronCallbacks(Protocol):
    def on_exercise_due(self, fleet_id: int) -> None: ...

    def on_campaign_due(self, campaign_name: str, times: int) -> None: ...

    def can_start_normal_fight(self) -> bool: ...

    def on_normal_fight_due(self) -> None: ...

    def on_decisive_due(self) -> None: ...

    def on_loot_due(self, stop_count: int) -> None: ...


class CronScheduler:
    """每日 / 时段触发器。"""

    SECTION = 'cron'

    def __init__(
        self,
        store: StateStore,
        clock: Clock,
        callbacks: CronCallbacks,
        log: Callable[[str, str], None],
    ) -> None:
        self._store = store
        self._clock = clock
        self._callbacks = callbacks
        self._log = log
        self._config = AutomationConfig()
        self._timer: TimerHandle | None = None
        self._on_state_change: Callable[[], None] = lambda: None
        self.before_tick: Callable[[], None] = lambda: None
        """每次 tick 开始时调用 (服务用它检查日期切换)。"""

        self.last_exercise_run: datetime | None = None
        self.last_battle_run = ''
        self.last_decisive_run = ''
        self.last_loot_run = ''
        self.exercise_pending = False
        self.battle_pending = False
        self.normal_fight_pending = False
        self.decisive_pending = False
        self.loot_pending = False
        self._load_timestamps()

    def set_state_listener(self, listener: Callable[[], None]) -> None:
        self._on_state_change = listener

    @property
    def running(self) -> bool:
        return self._timer is not None

    def update_config(self, config: AutomationConfig) -> None:
        self._config = config

    def start(self) -> None:
        """加载时间戳，立即 tick 一次 (补上关闭期间错过的时段)，之后每 60 秒 tick。"""
        self.stop()
        self._load_timestamps()
        cfg = self._config
        self._log(
            'info',
            f'定时调度配置: 演习={cfg.auto_exercise}, 战役={cfg.auto_battle}, '
            f'常规出击={cfg.auto_normal_fight}, 决战={cfg.auto_decisive}, 刷胖次={cfg.auto_loot}',
        )
        self._schedule()
        self.tick()

    def stop(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _schedule(self) -> None:
        def fire() -> None:
            self._schedule()
            self.tick()

        self._timer = self._clock.call_later(CRON_TICK_SECONDS, fire)

    # ── 状态 ────────────────────────────────────────────────────────────────

    def snapshot(self) -> CronStateView:
        return CronStateView(
            last_exercise_run=(
                self.last_exercise_run.isoformat() if self.last_exercise_run else None
            ),
            last_battle_run=self.last_battle_run or None,
            last_decisive_run=self.last_decisive_run or None,
            last_loot_run=self.last_loot_run or None,
            exercise_pending=self.exercise_pending,
            battle_pending=self.battle_pending,
            normal_fight_pending=self.normal_fight_pending,
            decisive_pending=self.decisive_pending,
            loot_pending=self.loot_pending,
        )

    def _load_timestamps(self) -> None:
        data = self._store.get(self.SECTION)
        raw = data.get('last_exercise_run')
        self.last_exercise_run = None
        if isinstance(raw, str) and raw:
            try:
                parsed = datetime.fromisoformat(raw)
                self.last_exercise_run = (
                    parsed if parsed.tzinfo is not None else parsed.astimezone()
                )
            except ValueError:
                self.last_exercise_run = None
        self.last_battle_run = str(data.get('last_battle_run') or '')
        self.last_decisive_run = str(data.get('last_decisive_run') or '')
        self.last_loot_run = str(data.get('last_loot_run') or '')

    def _save(self) -> None:
        self._store.set(
            self.SECTION,
            {
                'last_exercise_run': (
                    self.last_exercise_run.isoformat() if self.last_exercise_run else None
                ),
                'last_battle_run': self.last_battle_run,
                'last_decisive_run': self.last_decisive_run,
                'last_loot_run': self.last_loot_run,
            },
        )
        self._on_state_change()

    def _today(self) -> str:
        return date_key(self._clock.local_now())

    # ── mark / clear ────────────────────────────────────────────────────────

    def mark_exercise_completed(self) -> None:
        self.last_exercise_run = self._clock.local_now()
        self.exercise_pending = False
        self._save()
        self._log('info', '演习任务完成，已记录运行时间')

    def mark_exercise_handled(self) -> None:
        self.last_exercise_run = self._clock.local_now()
        self.exercise_pending = False
        self._save()
        self._log('info', '演习任务已取消，本刷新时段不再重复触发')

    def clear_exercise_pending(self) -> None:
        self.exercise_pending = False
        self._on_state_change()

    def mark_battle_handled(self) -> None:
        self.last_battle_run = self._today()
        self.battle_pending = False
        self._save()
        self._log('info', '战役任务已处理，今日不再重复触发')

    def clear_battle_pending(self) -> None:
        self.battle_pending = False
        self._on_state_change()

    def mark_normal_fight_handled(self) -> None:
        self.normal_fight_pending = False
        self._on_state_change()

    def clear_normal_fight_pending(self) -> None:
        self.normal_fight_pending = False
        self._on_state_change()

    def mark_decisive_handled(self) -> None:
        self.last_decisive_run = self._today()
        self.decisive_pending = False
        self._save()
        self._log('info', '自动决战已处理，今日不再重复触发')

    def clear_decisive_pending(self) -> None:
        self.decisive_pending = False
        self._on_state_change()

    def mark_loot_handled(self) -> None:
        self.last_loot_run = self._today()
        self.loot_pending = False
        self._save()
        self._log('info', '自动刷胖次已处理，今日不再重复触发')

    def clear_loot_pending(self) -> None:
        self.loot_pending = False
        self._on_state_change()

    # ── tick ────────────────────────────────────────────────────────────────

    def tick(self) -> None:
        self.before_tick()
        now = self._clock.local_now()
        self._check_exercise(now)
        self._check_campaign(now)
        self._check_normal_fight()
        self._check_decisive(now)
        self._check_loot(now)

    def _check_exercise(self, now: datetime) -> None:
        if not self._config.auto_exercise or self.exercise_pending:
            return
        slot_hour = max(hour for hour in EXERCISE_REFRESH_HOURS if hour <= now.hour)
        slot_start = now.replace(hour=slot_hour, minute=0, second=0, microsecond=0)
        if self.last_exercise_run is None or self.last_exercise_run < slot_start:
            self.exercise_pending = True
            fleet_id = self._config.exercise_fleet_id
            self._log('info', f'自动演习触发 ({slot_hour}:00 时段, 舰队 {fleet_id})')
            self._on_state_change()
            self._callbacks.on_exercise_due(fleet_id)

    def _check_campaign(self, now: datetime) -> None:
        if not self._config.auto_battle or self.battle_pending:
            return
        if self.last_battle_run >= date_key(now):
            return
        self.battle_pending = True
        battle_type = self._config.battle_type
        self._log('info', f'自动战役触发 ({battle_type} x{DAILY_CAMPAIGN_TIMES})')
        self._on_state_change()
        self._callbacks.on_campaign_due(battle_type, DAILY_CAMPAIGN_TIMES)

    def _check_normal_fight(self) -> None:
        if not self._config.auto_normal_fight or self.normal_fight_pending:
            return
        if self._callbacks.can_start_normal_fight() is not True:
            return
        self.normal_fight_pending = True
        self._log('info', '调度器空闲，自动出征触发 (配置任务各执行一次)')
        self._on_state_change()
        self._callbacks.on_normal_fight_due()

    def _check_decisive(self, now: datetime) -> None:
        if not self._config.auto_decisive or self.decisive_pending:
            return
        if self.last_decisive_run >= date_key(now):
            return
        self.decisive_pending = True
        self._log('info', '自动决战触发 (轮数=1)')
        self._on_state_change()
        self._callbacks.on_decisive_due()

    def _check_loot(self, now: datetime) -> None:
        if not self._config.auto_loot or self.loot_pending:
            return
        if self.last_loot_run >= date_key(now):
            return
        self.loot_pending = True
        stop_count = self._config.loot_stop_count
        self._log('info', f'自动刷胖次触发 (停止数量={stop_count})')
        self._on_state_change()
        self._callbacks.on_loot_due(stop_count)
