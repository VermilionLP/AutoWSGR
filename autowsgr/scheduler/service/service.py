"""调度服务装配：队列调度器 + Cron + 自动任务协调 + 持久化 + 事件广播。"""

from __future__ import annotations

import asyncio
import contextlib
import math
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from autowsgr.infra.error_codes import classify_error
from autowsgr.infra.logger import get_logger
from autowsgr.scheduler.service.automation import AutomationCoordinator
from autowsgr.scheduler.service.clock import AsyncioClock, date_key
from autowsgr.scheduler.service.cron import CronScheduler
from autowsgr.scheduler.service.models import (
    AutomationConfig,
    CancelReason,
    CompletionReason,
    ExpeditionTimerTickEvent,
    LogEvent,
    LogicalTaskCanceledEvent,
    LogicalTaskCompletedEvent,
    ProgressUpdateEvent,
    QueueChangeEvent,
    QuotaChangeEvent,
    QuotaSnapshot,
    SchedulerSnapshot,
    SchedulerStatus,
    StatusChangeEvent,
    StopCondition,
    TaskCompletedEvent,
    TaskPriority,
    TaskProgressView,
)
from autowsgr.scheduler.service.queue import QueueScheduler, SchedulerListener
from autowsgr.scheduler.service.quota import CampaignDailyQuota, NormalFightDailyQuota
from autowsgr.scheduler.service.store import StateStore


if TYPE_CHECKING:
    from collections.abc import Sequence

    from pydantic import BaseModel

    from autowsgr.scheduler.service.clock import Clock
    from autowsgr.scheduler.service.gateway import SchedulerGateway
    from autowsgr.scheduler.service.policy import SchedulerTask


_log = get_logger('scheduler.service')

SCHEDULER_LOG_CHANNEL = 'scheduler.service'
EVENT_QUEUE_SIZE = 2000


def _error_fields(success: bool, error: str | None) -> dict[str, str | None]:
    """失败事件附带错误码与建议，GUI 据此展示中文提示和操作按钮。"""
    if success or not error:
        return {'error_code': None, 'error_hint': None}
    info = classify_error(error)
    return {'error_code': info.code.value, 'error_hint': info.hint}


class EventHub:
    """把调度事件扇出给所有 ``/ws/events`` 订阅者。"""

    def __init__(self) -> None:
        self._subscribers: set[asyncio.Queue[BaseModel]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self.history: list[BaseModel] | None = None
        """测试时设为列表即可记录全部事件。"""

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def subscribe(self) -> asyncio.Queue[BaseModel]:
        queue: asyncio.Queue[BaseModel] = asyncio.Queue(maxsize=EVENT_QUEUE_SIZE)
        self._subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue[BaseModel]) -> None:
        self._subscribers.discard(queue)

    def publish(self, event: BaseModel) -> None:
        if self.history is not None:
            self.history.append(event)
        for queue in list(self._subscribers):
            with contextlib.suppress(asyncio.QueueFull):
                queue.put_nowait(event)

    def publish_threadsafe(self, event: BaseModel) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            self.publish(event)
        else:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(self.publish, event)


class _EventPublisher(SchedulerListener):
    """把调度器回调转换为 pydantic 事件。"""

    def __init__(self, service: SchedulerService) -> None:
        self._service = service

    @property
    def _hub(self) -> EventHub:
        return self._service.events

    def on_status_change(self, status: SchedulerStatus, paused: bool) -> None:
        self._hub.publish(StatusChangeEvent(status=status, paused=paused))

    def on_progress(self, task_id: str, progress: TaskProgressView) -> None:
        self._hub.publish(ProgressUpdateEvent(task_id=task_id, progress=progress))

    def on_task_completed(
        self,
        task: SchedulerTask,
        success: bool,
        result: dict[str, Any] | None,
        error: str | None,
    ) -> None:
        self._hub.publish(
            TaskCompletedEvent(
                task_id=task.id,
                success=success,
                result=result,
                error=error,
                **_error_fields(success, error),
            )
        )

    def on_logical_task_completed(
        self,
        task: SchedulerTask,
        success: bool,
        error: str | None,
        counted_round: bool,
        reason: CompletionReason,
    ) -> None:
        self._hub.publish(
            LogicalTaskCompletedEvent(
                logical_id=task.logical_id,
                success=success,
                error=error,
                **_error_fields(success, error),
                counted_round=counted_round,
                reason=reason,
            )
        )

    def on_logical_task_canceled(self, logical_id: str, reason: CancelReason) -> None:
        self._hub.publish(LogicalTaskCanceledEvent(logical_id=logical_id, reason=reason))

    def on_queue_change(self) -> None:
        queue = self._service.queue
        current = queue.current_task
        self._hub.publish(
            QueueChangeEvent(
                queue=[task.view() for task in queue.queue],
                waiting=queue.waiting,
                current_task=current.view() if current else None,
            )
        )

    def on_expedition_tick(self, remaining_seconds: int) -> None:
        self._hub.publish(ExpeditionTimerTickEvent(remaining_seconds=remaining_seconds))

    def on_drop_counters_change(self) -> None:
        self._service.publish_quota_change()

    def on_log(self, level: str, message: str) -> None:
        self._hub.publish(
            LogEvent(
                timestamp=datetime.now(UTC).isoformat(),
                level=level,
                channel='scheduler',
                message=message,
            )
        )


class SchedulerService:
    """后端唯一的调度所有者。"""

    def __init__(
        self,
        gateway: SchedulerGateway,
        *,
        clock: Clock | None = None,
        store: StateStore | None = None,
    ) -> None:
        self._clock = clock or AsyncioClock()
        self.events = EventHub()
        self.queue = QueueScheduler(gateway, self._clock)
        self._config = AutomationConfig()
        self._store = store or StateStore.in_memory()
        self._quota_ready = False

        self.campaign_quota = CampaignDailyQuota(self._store, self._today)
        self.normal_fight_quota = NormalFightDailyQuota(self._store, self._today)
        self.automation = AutomationCoordinator(
            self.queue,
            self.campaign_quota,
            self.normal_fight_quota,
            self._log,
            self.publish_quota_change,
        )
        self.cron = self._build_cron()
        self.queue.add_listener(_EventPublisher(self))
        self.queue.add_listener(self.automation)
        self._quota_ready = True

    # ── 装配 ────────────────────────────────────────────────────────────────

    def _today(self) -> str:
        return date_key(self._clock.local_now())

    def _build_cron(self) -> CronScheduler:
        cron = CronScheduler(self._store, self._clock, self.automation, self._log)
        cron.update_config(self._config)
        cron.set_state_listener(self.publish_quota_change)
        cron.before_tick = self.queue.check_day_rollover
        self.automation.bind_cron(cron)
        return cron

    def use_store(self, store: StateStore) -> None:
        """切换持久化位置 (系统启动时根据数据目录调用)，重新加载额度和 Cron 时间戳。"""
        was_running = self.cron.running
        self.cron.stop()
        self._store = store
        self.campaign_quota = CampaignDailyQuota(store, self._today)
        self.normal_fight_quota = NormalFightDailyQuota(store, self._today)
        self.automation._campaign_quota = self.campaign_quota
        self.automation._normal_fight_quota = self.normal_fight_quota
        self.cron = self._build_cron()
        if was_running:
            self.cron.start()
        self.publish_quota_change()

    @property
    def store(self) -> StateStore:
        return self._store

    @property
    def automation_config(self) -> AutomationConfig:
        return self._config

    # ── 生命周期 ────────────────────────────────────────────────────────────

    async def activate(self, store: StateStore | None = None) -> None:
        """系统启动后调用：激活队列，立即检查远征 (若启用)，启动 Cron。"""
        self.events.bind_loop(asyncio.get_running_loop())
        if store is not None:
            self.use_store(store)
        await self.queue.activate()
        if self.queue.system_active:
            self.cron.start()

    def deactivate(self) -> list[str]:
        """系统停止时调用：停止 Cron，取消全部任务 (``system_stopped``)。"""
        self.cron.stop()
        return self.queue.deactivate()

    # ── 队列操作 ────────────────────────────────────────────────────────────

    def add_task(
        self,
        name: str,
        request: dict[str, Any],
        *,
        priority: int = TaskPriority.USER_TASK,
        times: int = 1,
        unlimited: bool = False,
        stop_condition: StopCondition | None = None,
        force_retry: bool = False,
        allow_polling: bool = False,
        endpoint_nodes: Sequence[str] | None = None,
        endpoint_result: str | None = None,
        sort_key: float | None = None,
    ) -> SchedulerTask:
        return self.queue.add_task(
            name,
            str(request.get('type')),
            request,
            priority=priority,
            times=math.inf if unlimited else times,
            stop_condition=stop_condition,
            force_retry=force_retry,
            allow_polling=allow_polling,
            endpoint_nodes=endpoint_nodes,
            endpoint_result=endpoint_result,
            sort_key=sort_key,
        )

    def update_automation(self, config: AutomationConfig) -> None:
        self._config = config
        self.queue.set_expedition_interval(config.expedition_interval_minutes)
        self.queue.set_auto_expedition(config.auto_expedition)
        self.queue.set_auto_recover(config.auto_recover)
        self.cron.update_config(config)
        self.automation.update_config(config)

    # ── 快照与事件 ──────────────────────────────────────────────────────────

    def quota_snapshot(self) -> QuotaSnapshot:
        date, campaign = self.campaign_quota.snapshot()
        _, normal = self.normal_fight_quota.snapshot()
        return QuotaSnapshot(
            date_key=date,
            campaign_completed=campaign,
            normal_fight_completed=normal,
        )

    def snapshot(self) -> SchedulerSnapshot:
        queue = self.queue
        current = queue.current_task
        return SchedulerSnapshot(
            status=queue.status,
            system_active=queue.system_active,
            paused=queue.paused,
            current_task=current.view() if current else None,
            progress=queue.progress if current else None,
            queue=[task.view() for task in queue.queue],
            waiting=queue.waiting,
            completely_idle=queue.is_completely_idle,
            expedition_remaining_seconds=queue.expedition_remaining_seconds,
            quotas=self.quota_snapshot(),
            cron=self.cron.snapshot(),
            drop_counters=queue.drop_counters(),
            automation=self._config,
        )

    def publish_quota_change(self) -> None:
        if not getattr(self, '_quota_ready', False):
            return
        self.events.publish(
            QuotaChangeEvent(
                quotas=self.quota_snapshot(),
                cron=self.cron.snapshot(),
                drop_counters=self.queue.drop_counters(),
            )
        )

    def _log(self, level: str, message: str) -> None:
        log_level = {'warn': 'WARNING', 'error': 'ERROR', 'debug': 'DEBUG'}.get(level, 'INFO')
        _log.log(log_level, '[Scheduler] {}', message)
        self.events.publish(
            LogEvent(
                timestamp=datetime.now(UTC).isoformat(),
                level=level,
                channel='scheduler',
                message=message,
            )
        )

    # ── 后端日志转发 ────────────────────────────────────────────────────────

    def install_log_sink(self, level: str = 'INFO') -> int:
        """把后端 loguru 日志转发到 ``/ws/events`` (调度器自己的日志已直接发布，过滤掉)。"""
        from loguru import logger

        def sink(message: Any) -> None:
            record = message.record
            self.events.publish_threadsafe(
                LogEvent(
                    timestamp=record['time'].astimezone(UTC).isoformat(),
                    level=record['level'].name,
                    channel=str(record['extra'].get('ch', '')),
                    message=str(record['message']),
                )
            )

        return logger.add(
            sink,
            level=level,
            filter=lambda record: record['extra'].get('ch') != SCHEDULER_LOG_CHANNEL,
            enqueue=False,
        )
