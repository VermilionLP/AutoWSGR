"""队列调度器 — GUI ``Scheduler`` / ``TaskQueue`` / ``StopConditionChecker`` /
``ExpeditionTimer`` 的移植。

一次只有一个物理任务在执行。生产者有三类：定时器 (远征)、手动添加、
任务结束后的后续轮次。所有公开方法都必须在事件循环线程上调用。

与 GUI 的有意差异 (均为修复已知 bug)：

- 手动停止后队列保持暂停：等待计时器到点、远征触发、Cron 入队都不会恢复消费，
  只有 :meth:`QueueScheduler.start_consuming` 能恢复。
- 手动停止与自然完成竞争时，若后端已成功完成，按完成处理 (计数、排后续轮)，不重跑。
- 战役次数用尽按 ``ConditionFlag.BATTLE_TIMES_EXCEED`` 判定为终止，不重试。
- 终点节点兜底忽略自动补上的 ``'0'``。
- 掉落计数来自进程内 ``GameContext``，并在本机日期切换时清零。
"""

from __future__ import annotations

import asyncio
import math
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

from autowsgr.infra.error_codes import ErrorCode, classify_text
from autowsgr.infra.logger import get_logger
from autowsgr.scheduler.service.clock import date_key
from autowsgr.scheduler.service.gateway import TaskStartError
from autowsgr.scheduler.service.models import (
    COMBAT_TASK_TYPES,
    DEFAULT_EXPEDITION_INTERVAL_MINUTES,
    MAX_EXPEDITION_INTERVAL_MINUTES,
    MIN_EXPEDITION_INTERVAL_MINUTES,
    RETRY_DELAY_SECONDS,
    STOP_CONFIRM_TIMEOUT_SECONDS,
    CancelReason,
    CompletionReason,
    DropCountersView,
    SchedulerStatus,
    StopCondition,
    TaskPriority,
    TaskProgressView,
    WaitingReason,
    WaitingTaskView,
)
from autowsgr.scheduler.service.policy import (
    SchedulerTask,
    build_follow_up,
    create_task,
    find_insertion_index,
    get_endpoint_nodes,
    get_non_retryable_result,
    should_count_round,
    stop_condition_enabled,
    stop_condition_met,
    threshold_enabled,
)


if TYPE_CHECKING:
    from collections.abc import Coroutine, Iterable, Sequence

    from autowsgr.scheduler.service.clock import Clock, TimerHandle
    from autowsgr.scheduler.service.gateway import BackendCompletion, SchedulerGateway


_log = get_logger('scheduler.service')

MIN_REPAIR_SECONDS = 60
MAX_REPAIR_SECONDS = 86400
STOP_MONITOR_INTERVAL_SECONDS = 1.0
EXPEDITION_TICK_SECONDS = 1.0
FAILURE_STREAK_LIMIT = 3
"""连续这么多轮因相同原因失败 (每轮重试已耗尽) 后暂停队列, 等用户处理。"""


# 自动恢复只处理设备或游戏状态问题；船坞满、识别失败等不会因重连而好转。
_RECOVERABLE_CODES = frozenset(
    {
        ErrorCode.EMULATOR_DISCONNECTED,
        ErrorCode.EMULATOR_NOT_FOUND,
        ErrorCode.GAME_NOT_RUNNING,
    }
)

# 可能由游戏闪退或被切到后台引起的失败：需要先确认游戏是否在前台再决定是否恢复。
_GAME_STATE_CODES = frozenset(
    {
        ErrorCode.RECOGNITION_FAILED,
        ErrorCode.NAVIGATION_FAILED,
        ErrorCode.UNKNOWN,
    }
)


class SchedulerStopError(RuntimeError):
    """手动停止失败 (后端拒绝或超时未确认)，调度器已恢复为运行状态。"""


class SchedulerListener:
    """调度器事件回调，默认全部为空实现。"""

    def on_status_change(self, status: SchedulerStatus, paused: bool) -> None: ...

    def on_progress(self, task_id: str, progress: TaskProgressView) -> None: ...

    def on_task_completed(
        self,
        task: SchedulerTask,
        success: bool,
        result: dict[str, Any] | None,
        error: str | None,
    ) -> None: ...

    def on_logical_task_completed(
        self,
        task: SchedulerTask,
        success: bool,
        error: str | None,
        counted_round: bool,
        reason: CompletionReason,
    ) -> None: ...

    def on_logical_task_canceled(self, logical_id: str, reason: CancelReason) -> None: ...

    def on_queue_change(self) -> None: ...

    def on_expedition_tick(self, remaining_seconds: int) -> None: ...

    def on_drop_counters_change(self) -> None: ...

    def on_log(self, level: str, message: str) -> None: ...


@dataclass
class _WaitingEntry:
    task: SchedulerTask
    reason: WaitingReason
    ready_at: float
    handle: TimerHandle


@dataclass
class _StopRequest:
    task_id: str
    reason: Literal['manual', 'condition']


class QueueScheduler:
    """优先级任务队列与消费循环。"""

    def __init__(self, gateway: SchedulerGateway, clock: Clock) -> None:
        self._gateway = gateway
        self._clock = clock
        self._listeners: list[SchedulerListener] = []
        self._next_id = 1

        self._queue: list[SchedulerTask] = []
        self._current: SchedulerTask | None = None
        self._starting_task_id: str | None = None
        self._pending_completions: dict[str, BackendCompletion] = {}
        self._waiting: dict[str, _WaitingEntry] = {}
        self._progress: TaskProgressView | None = None

        self._status = SchedulerStatus.NOT_CONNECTED
        self._system_active = False
        self._paused = False
        self._stop_request: _StopRequest | None = None

        # 远征
        self._auto_expedition = False
        self._expedition_interval = DEFAULT_EXPEDITION_INTERVAL_MINUTES * 60
        self._expedition_last_check = 0.0
        self._expedition_trigger: TimerHandle | None = None
        self._expedition_ticker: TimerHandle | None = None
        self._expedition_remaining: int | None = None
        self._bathing: dict[str, float] = {}

        # 掉线自动恢复：每个物理轮次最多一次
        self._auto_recover = True
        self._recovering = False
        self._recovered_ids: set[str] = set()

        # 连续相同失败熔断: 画面卡住时 (如弹窗挡住返回键) 后续任务会以同一原因
        # 反复失败, 不暂停就会空转数小时 (实机 2026-12-10, 7-4 连续失败 279 次)。
        self._failure_streak_key: str | None = None
        self._failure_streak = 0

        # 停止条件
        self._tracked_date = ''
        self._tracked_loot: int | None = None
        self._tracked_ship: int | None = None
        self._stop_monitor: TimerHandle | None = None

        self._background: set[asyncio.Task[Any]] = set()

    # ── 基础属性 ────────────────────────────────────────────────────────────

    def add_listener(self, listener: SchedulerListener) -> None:
        self._listeners.append(listener)

    @property
    def status(self) -> SchedulerStatus:
        return self._status

    @property
    def system_active(self) -> bool:
        return self._system_active

    @property
    def paused(self) -> bool:
        return self._paused

    @property
    def current_task(self) -> SchedulerTask | None:
        return self._current

    @property
    def queue(self) -> Sequence[SchedulerTask]:
        return tuple(self._queue)

    @property
    def progress(self) -> TaskProgressView | None:
        return self._progress

    @property
    def auto_expedition(self) -> bool:
        return self._auto_expedition

    @property
    def expedition_interval_seconds(self) -> float:
        return self._expedition_interval

    @property
    def expedition_remaining_seconds(self) -> int | None:
        return self._expedition_remaining if self._expedition_trigger is not None else None

    @property
    def waiting(self) -> list[WaitingTaskView]:
        entries = sorted(self._waiting.values(), key=lambda entry: entry.ready_at)
        return [
            WaitingTaskView(task=entry.task.view(), reason=entry.reason, ready_at=entry.ready_at)
            for entry in entries
        ]

    @property
    def is_completely_idle(self) -> bool:
        """没有运行、排队或等待中的任务，且未手动暂停，可接收空闲自动任务。"""
        return (
            self._system_active
            and not self._paused
            and self._status == SchedulerStatus.IDLE
            and self._current is None
            and not self._queue
            and not self._waiting
        )

    def find_task(self, task_id: str) -> SchedulerTask | None:
        if self._current is not None and self._current.id == task_id:
            return self._current
        for task in self._queue:
            if task.id == task_id:
                return task
        entry = self._waiting.get(task_id)
        return entry.task if entry else None

    def has_logical_task(self, logical_id: str) -> bool:
        if self._current is not None and self._current.logical_id == logical_id:
            return True
        if any(task.logical_id == logical_id for task in self._queue):
            return True
        return any(entry.task.logical_id == logical_id for entry in self._waiting.values())

    def drop_counters(self) -> DropCountersView:
        self._ensure_tracked_today()
        return DropCountersView(
            date_key=self._tracked_date,
            loot_count=self._tracked_loot,
            ship_count=self._tracked_ship,
        )

    async def drain(self) -> None:
        """等待所有后台协程结束 (测试用)。"""
        for _ in range(1000):
            pending = [task for task in self._background if not task.done()]
            if not pending:
                await asyncio.sleep(0)
                if not [task for task in self._background if not task.done()]:
                    return
                continue
            await asyncio.gather(*pending, return_exceptions=True)

    # ── 生命周期 ────────────────────────────────────────────────────────────

    async def activate(self) -> None:
        """系统启动后激活调度器 (GUI ``start``)。启用自动远征时立即检查一次。"""
        self._system_active = True
        self._stop_request = None
        self._paused = False
        self._set_status(SchedulerStatus.IDLE)
        if self._auto_expedition:
            await self._check_expedition()
            if self._system_active and self._auto_expedition:
                self._start_expedition_timer()

    def deactivate(self) -> list[str]:
        """系统停止：取消全部任务 (``system_stopped``)，返回被取消的逻辑 ID。

        后端任务本身由调用方 (``/api/system/stop``) 负责停止。
        """
        tasks = ([self._current] if self._current else []) + self._queue + self._waiting_tasks()
        logical_ids = _unique_logical_ids(tasks)
        self._system_active = False
        self._stop_request = None
        self._stop_expedition_timer()
        self._cancel_stop_monitor()
        self._clear_waiting()
        self._queue.clear()
        self._current = None
        self._progress = None
        for logical_id in logical_ids:
            self._emit_canceled(logical_id, CancelReason.SYSTEM_STOPPED)
        self._set_status(SchedulerStatus.NOT_CONNECTED)
        self._notify_queue_change()
        return logical_ids

    # ── 配置 ────────────────────────────────────────────────────────────────

    def set_expedition_interval(self, minutes: float) -> None:
        """设置远征检查间隔 (分钟，夹在 1..120，可为小数)。运行中立即重启定时器。"""
        if not math.isfinite(minutes):
            minutes = DEFAULT_EXPEDITION_INTERVAL_MINUTES
        clamped = max(
            MIN_EXPEDITION_INTERVAL_MINUTES, min(MAX_EXPEDITION_INTERVAL_MINUTES, minutes)
        )
        interval = round(clamped * 60 * 1000) / 1000
        if interval == self._expedition_interval:
            return
        self._expedition_interval = interval
        if self._expedition_trigger is not None:
            self._start_expedition_timer()

    def set_auto_recover(self, enabled: bool) -> None:
        """开关掉线自动恢复（模拟器断开、游戏闪退后重新连接并启动游戏再重试）。"""
        self._auto_recover = enabled

    def set_auto_expedition(self, enabled: bool) -> None:
        self._auto_expedition = enabled
        if not enabled:
            self._stop_expedition_timer()
        elif self._system_active and self._expedition_trigger is None:
            self._start_expedition_timer()

    # ── 队列操作 ────────────────────────────────────────────────────────────

    def generate_task_id(self) -> str:
        task_id = f'sched_{self._next_id}'
        self._next_id += 1
        return task_id

    def add_task(
        self,
        name: str,
        task_type: str,
        request: dict[str, Any],
        *,
        priority: int = TaskPriority.USER_TASK,
        times: float = 1,
        stop_condition: StopCondition | None = None,
        force_retry: bool = False,
        allow_polling: bool = False,
        endpoint_nodes: Sequence[str] | None = None,
        endpoint_result: str | None = None,
        sort_key: float | None = None,
        extra: dict[str, Any] | None = None,
    ) -> SchedulerTask:
        """加入逻辑任务 (不自动开始消费)。"""
        task = create_task(
            self.generate_task_id(),
            name=name,
            task_type=task_type,
            request=request,
            priority=priority,
            times=times,
            stop_condition=stop_condition,
            force_retry=force_retry,
            allow_polling=allow_polling,
            endpoint_nodes=endpoint_nodes,
            endpoint_result=endpoint_result,
            sort_key=sort_key,
        )
        if extra:
            task.extra.update(extra)
        self._insert(task, before_same_priority=False)
        self._notify_queue_change()
        return task

    def start_consuming(self) -> None:
        """显式开始 / 恢复消费，解除手动暂停。"""
        self._paused = False
        if self._current is None:
            self._stop_request = None
        if self._status == SchedulerStatus.IDLE:
            self._emit_status()
        if self._status == SchedulerStatus.IDLE and self._current is None and self._queue:
            self._spawn(self._consume_next())

    def request_consume(self) -> None:
        """自动任务入队后尝试消费；手动暂停时不恢复 (与 GUI 的 ``startConsuming`` 不同)。"""
        if self._paused:
            return
        if self._current is None:
            self._stop_request = None
        if self._status == SchedulerStatus.IDLE and self._current is None and self._queue:
            self._spawn(self._consume_next())

    def remove_task(self, task_id: str) -> bool:
        """移除排队或等待中的任务 (不能移除运行中的任务)。"""
        removed = self._remove_from_queue(task_id) or self._remove_waiting(task_id)
        if removed is None:
            return False
        if not self.has_logical_task(removed.logical_id):
            self._emit_canceled(removed.logical_id, CancelReason.REMOVED)
        self._notify_queue_change()
        return True

    def move_task(self, from_index: int, to_index: int) -> bool:
        """调整就绪队列中的顺序。"""
        if not (0 <= from_index < len(self._queue) and 0 <= to_index < len(self._queue)):
            return False
        task = self._queue.pop(from_index)
        self._queue.insert(to_index, task)
        self._notify_queue_change()
        return True

    def clear_queue(self) -> list[str]:
        """清空就绪与等待中的任务 (不影响运行中的任务)。"""
        logical_ids = _unique_logical_ids(self._queue + self._waiting_tasks())
        self._clear_waiting()
        self._queue.clear()
        self._bathing.clear()
        for logical_id in logical_ids:
            self._emit_canceled(logical_id, CancelReason.QUEUE_CLEARED)
        self._notify_queue_change()
        return logical_ids

    async def stop_running(self) -> None:
        """手动停止：等待后端 worker 退出后把当前轮放回队列，并保持暂停。

        Raises
        ------
        SchedulerStopError
            后端拒绝停止或 30 秒内未确认结束；此时恢复为运行状态。
        """
        task = self._current
        self._paused = True
        if task is None:
            self._set_status(SchedulerStatus.IDLE)
            self._emit_status()
            self._notify_queue_change()
            return
        if task.backend_task_id is None:
            # 远征或正在启动：保持暂停，当前步骤结束后不再消费。
            self._emit_status()
            return

        self._stop_request = _StopRequest(task.id, 'manual')
        self._set_status(SchedulerStatus.STOPPING)
        try:
            await self._gateway.stop_task()
        except Exception as error:
            if self._current is task:
                self._revert_stop()
            raise SchedulerStopError(str(error) or '后端拒绝停止任务') from error
        if self._current is not task:
            return

        confirmed = await self._gateway.wait_task_finished(STOP_CONFIRM_TIMEOUT_SECONDS)
        if self._current is not task:
            return
        if not confirmed:
            self._revert_stop()
            raise SchedulerStopError('停止请求已发送，但后端在 30 秒内未确认任务结束')

        outcome = self._gateway.task_outcome(task.backend_task_id or '')
        if outcome is not None and outcome.success:
            # 后端已经完成：按完成处理，不重跑 (队列仍保持暂停)。
            await self._handle_finished(outcome)
            return
        self._finish_manual_stop(task)

    # ── 消费循环 ────────────────────────────────────────────────────────────

    async def _consume_next(self) -> None:  # noqa: PLR0911
        if not self._system_active or self._current is not None or self._recovering:
            return
        if self._paused or not self._queue:
            self._set_status(SchedulerStatus.IDLE)
            return

        task = self._queue.pop(0)
        self._current = task
        self._progress = None
        self._set_status(SchedulerStatus.RUNNING)
        self._notify_queue_change()

        if task.type == 'expedition':
            await self._check_expedition()
            if not self._alive(task):
                return
            await self._handle_post_expedition()
            if not self._alive(task):
                return
            self._current = None
            await self._consume_next()
            return

        if stop_condition_enabled(task.stop_condition):
            assert task.stop_condition is not None
            met = await self._preflight_check(task.stop_condition, task.name)
            if not self._alive(task):
                return
            if met:
                self._emit_log('info', f'任务「{task.name}」启动前已满足停止条件，跳过')
                self._emit_task_completed(task, True, None, None)
                self._emit_logical_completed(
                    task, True, None, False, CompletionReason.STOP_CONDITION
                )
                self._current = None
                await self._consume_next()
                return

        await self._execute_start(task)

    async def _execute_start(self, task: SchedulerTask) -> None:
        self._starting_task_id = task.id
        self._pending_completions.clear()
        try:
            try:
                backend_id = await self._gateway.start_task(
                    task.request,
                    on_completed=self._on_backend_completed,
                    on_progress=self._on_backend_progress,
                )
            except Exception as error:
                if not self._alive(task):
                    return
                reason = str(error) or '任务启动失败'
                label = '启动失败' if isinstance(error, TaskStartError) else '启动异常'
                self._current = None
                if self._schedule_retry(task, reason):
                    return
                self._emit_log('error', f'任务「{task.name}」{label}，重试已耗尽：{reason}')
                self._emit_task_completed(task, False, None, reason)
                self._emit_logical_completed(task, False, reason, False, CompletionReason.FAILED)
                self._note_exhausted_failure(reason)
                self._spawn(self._consume_next())
                return

            if not self._alive(task):
                return
            task.backend_task_id = backend_id
            pending = self._pending_completions.get(backend_id)
            self._pending_completions.clear()
            if stop_condition_enabled(task.stop_condition):
                self._schedule_stop_monitor(task)
            if pending is not None:
                self._on_backend_completed(pending)
        finally:
            if self._starting_task_id == task.id:
                self._starting_task_id = None
                self._pending_completions.clear()

    async def _try_recover(self, task: SchedulerTask, error: str | None) -> None:
        """掉线或游戏闪退导致的失败：重新连接设备并启动游戏，然后照常进入重试流程。

        每个物理轮次最多尝试一次；恢复期间不启动其他任务，避免与恢复操作争用设备。
        """
        if not self._auto_recover or not self._system_active or task.id in self._recovered_ids:
            return
        code = classify_text(error)
        if code not in _RECOVERABLE_CODES:
            # 游戏在战斗或导航途中被关掉、切到后台时，表现为识别超时或导航失败；
            # 这类失败先确认游戏是否还在前台，不在才恢复。
            if code not in _GAME_STATE_CODES or await self._game_in_foreground() is not False:
                return
            self._emit_log(
                'warn', f'任务「{task.name}」失败时游戏不在前台（可能已闪退或被切到后台）'
            )
        self._recovered_ids.add(task.id)
        self._recovering = True
        self._emit_log(
            'warn',
            f'任务「{task.name}」因设备或游戏异常失败，正在自动恢复（重新连接模拟器并启动游戏）…',
        )
        try:
            await self._gateway.recover_device()
        except Exception as recover_error:
            self._emit_log('error', f'自动恢复失败：{recover_error}')
        else:
            self._emit_log('info', '自动恢复完成，按原计划重试')
        finally:
            self._recovering = False

    async def _game_in_foreground(self) -> bool | None:
        try:
            return await self._gateway.game_in_foreground()
        except Exception as error:
            _log.debug('[Scheduler] 检查游戏前台状态失败: {}', error)
            return None

    def _note_exhausted_failure(self, error: str | None) -> None:
        """记录一轮重试耗尽的失败; 连续相同原因达到上限时暂停队列。

        剩余轮次已放回队列, 用户处理后点「开始」即可继续。数字 (截图次数、轮次)
        不影响判定是否为同一原因; 没有错误信息的失败无法证明卡在同一处, 不计入。
        """
        if not error:
            return
        key = re.sub(r'\d+', '#', error)
        if key == self._failure_streak_key:
            self._failure_streak += 1
        else:
            self._failure_streak_key, self._failure_streak = key, 1
        if self._failure_streak < FAILURE_STREAK_LIMIT:
            return
        self._failure_streak_key, self._failure_streak = None, 0
        self._paused = True
        self._emit_log(
            'error',
            f'连续 {FAILURE_STREAK_LIMIT} 轮因相同原因失败，已暂停队列：{error}。'
            '请检查游戏画面，处理后点击开始继续',
        )
        self._emit_status()

    def _schedule_retry(self, task: SchedulerTask, reason: str) -> bool:
        """5 秒后重试；重试已耗尽或系统未激活时返回 ``False``。"""
        if not self._system_active or task.retry_count >= task.max_retries:
            return False
        task.retry_count += 1
        hint = '，强制重试' if task.force_retry else ''
        self._emit_log(
            'warn',
            f'任务「{task.name}」{reason}，{task.retry_count}/{task.max_retries} 次重试{hint} (5s 后)',
        )
        self._schedule_waiting(
            task,
            RETRY_DELAY_SECONDS,
            WaitingReason.RETRY,
            before_same_priority=task.force_retry or not task.allow_polling,
        )
        return True

    # ── 完成处理 ────────────────────────────────────────────────────────────

    def _on_backend_completed(self, completion: BackendCompletion) -> None:
        current = self._current
        if current is not None and current.backend_task_id == completion.task_id:
            self._spawn(self._handle_finished(completion))
            return
        if current is not None and self._starting_task_id == current.id:
            self._pending_completions[completion.task_id] = completion

    def _on_backend_progress(self, progress: dict[str, Any]) -> None:
        current = self._current
        if current is None:
            return
        view = TaskProgressView(
            current=int(progress.get('current') or 0),
            total=int(progress.get('total') or 0),
            node=progress.get('node'),
        )
        self._progress = view
        for listener in self._listeners:
            listener.on_progress(current.id, view)

    async def _handle_finished(self, completion: BackendCompletion) -> None:  # noqa: C901, PLR0911, PLR0912, PLR0915
        if not self._system_active:
            return
        finished = self._current
        if finished is None or finished.backend_task_id != completion.task_id:
            return
        self._cancel_stop_monitor()

        stop_reason = (
            self._stop_request.reason
            if self._stop_request is not None and self._stop_request.task_id == finished.id
            else None
        )
        if stop_reason == 'manual' and not completion.success:
            self._finish_manual_stop(finished)
            return
        if stop_reason == 'manual':
            # 停止请求与自然完成竞争且后端已完成：按完成处理，暂停保持。
            self._stop_request = None
        if stop_reason == 'condition':
            self._finish_stop_condition(finished)
            return

        result, error = completion.result, completion.error
        if not completion.success:
            self._emit_task_completed(finished, False, result, error)
            self._current = None
            terminal = get_non_retryable_result(finished, result)
            if terminal is not None:
                self._emit_log(
                    'warn', f'任务「{finished.name}」返回不可重试结果：{terminal}，逻辑任务已结束'
                )
                self._emit_logical_completed(
                    finished, False, error, False, CompletionReason.TERMINAL
                )
                await self._consume_next()
                return
            reason = f'执行失败：{error}' if error else '执行失败'
            await self._try_recover(finished, error)
            if self._schedule_retry(finished, reason):
                return
            self._emit_log(
                'error',
                f'任务「{finished.name}」执行失败，重试已耗尽{f"：{error}" if error else ""}',
            )
            # 重试耗尽：失败轮计入次数并继续剩余轮次 (无间隔)。
            next_remaining = 1 if finished.unlimited else finished.remaining_times - 1
            if next_remaining > 0:
                follow_up = build_follow_up(finished, next_remaining, self.generate_task_id())
                self._insert(follow_up, before_same_priority=not finished.allow_polling)
            else:
                self._emit_logical_completed(finished, False, error, False, CompletionReason.FAILED)
            self._note_exhausted_failure(error)
            await self._consume_next()
            return

        counted = should_count_round(finished, result)
        if not counted:
            endpoints = get_endpoint_nodes(finished)
            if endpoints:
                hint = (
                    f'或终点战果未达到 {finished.endpoint_result}'
                    if finished.endpoint_result
                    else ''
                )
                self._emit_log(
                    'info',
                    f'任务「{finished.name}」未到达终点节点 {"/".join(endpoints)}{hint}，本轮不计入次数',
                )

        self._emit_task_completed(finished, True, result, error)
        self._failure_streak_key, self._failure_streak = None, 0

        if finished.unlimited:
            next_remaining = 1
        elif counted:
            next_remaining = finished.remaining_times - 1
        else:
            next_remaining = finished.remaining_times

        if next_remaining > 0:
            if stop_condition_enabled(finished.stop_condition):
                assert finished.stop_condition is not None
                should_stop = self._check_condition(finished.stop_condition)
                if should_stop:
                    self._emit_log('info', f'任务「{finished.name}」满足停止条件，不再继续')
                    self._current = None
                    self._emit_logical_completed(
                        finished, True, None, False, CompletionReason.STOP_CONDITION
                    )
                    await self._consume_next()
                    return

            follow_up = build_follow_up(finished, next_remaining, self.generate_task_id())
            gap = _request_gap(finished.request)
            if counted and gap > 0:
                self._emit_log(
                    'info', f'任务「{follow_up.name}」将在 {_format_seconds(gap)} 秒后开始下一轮'
                )
                self._schedule_waiting(
                    follow_up,
                    gap,
                    WaitingReason.GAP,
                    before_same_priority=not follow_up.allow_polling,
                )
            else:
                self._insert(follow_up, before_same_priority=not finished.allow_polling)
        else:
            self._emit_logical_completed(finished, True, None, counted, CompletionReason.COMPLETED)

        self._current = None
        await self._consume_next()

    def _finish_manual_stop(self, task: SchedulerTask) -> None:
        if self._current is not task:
            return
        self._cancel_stop_monitor()
        task.retry_count = 0
        task.backend_task_id = None
        self._current = None
        self._progress = None
        self._insert(task, before_same_priority=not task.allow_polling)
        self._stop_request = None
        self._set_status(SchedulerStatus.IDLE)
        self._emit_status()
        self._notify_queue_change()

    def _finish_stop_condition(self, task: SchedulerTask) -> None:
        if self._current is not task:
            return
        task.backend_task_id = None
        self._current = None
        self._progress = None
        self._stop_request = None
        self._emit_log('info', f'任务「{task.name}」满足停止条件，逻辑任务已结束')
        self._emit_logical_completed(task, True, None, False, CompletionReason.STOP_CONDITION)
        self._set_status(SchedulerStatus.IDLE)
        self._notify_queue_change()
        self._spawn(self._consume_next())

    def _revert_stop(self) -> None:
        self._stop_request = None
        self._paused = False
        self._set_status(SchedulerStatus.RUNNING)
        self._emit_status()

    # ── 等待中的任务 ────────────────────────────────────────────────────────

    def _schedule_waiting(
        self,
        task: SchedulerTask,
        delay: float,
        reason: WaitingReason,
        *,
        before_same_priority: bool,
    ) -> None:
        self._remove_waiting(task.id)
        ready_at = self._clock.time() + delay
        holder: dict[str, TimerHandle] = {}

        def fire() -> None:
            entry = self._waiting.get(task.id)
            if entry is None or entry.handle is not holder.get('handle'):
                return
            del self._waiting[task.id]
            if not self._system_active:
                return
            self._insert(task, before_same_priority=before_same_priority)
            self._notify_queue_change()
            self._spawn(self._consume_next())

        holder['handle'] = self._clock.call_later(delay, fire)
        self._waiting[task.id] = _WaitingEntry(task, reason, ready_at, holder['handle'])
        if self._current is None:
            self._set_status(SchedulerStatus.IDLE)
        self._notify_queue_change()

    def _remove_waiting(self, task_id: str) -> SchedulerTask | None:
        entry = self._waiting.pop(task_id, None)
        if entry is None:
            return None
        entry.handle.cancel()
        return entry.task

    def _clear_waiting(self) -> None:
        for entry in self._waiting.values():
            entry.handle.cancel()
        self._waiting.clear()

    def _waiting_tasks(self) -> list[SchedulerTask]:
        return [entry.task for entry in self._waiting.values()]

    # ── 停止条件 ────────────────────────────────────────────────────────────

    def _ensure_tracked_today(self) -> None:
        today = date_key(self._clock.local_now())
        if self._tracked_date == today:
            return
        first = not self._tracked_date
        self._tracked_date = today
        self._tracked_loot = None
        self._tracked_ship = None
        if first:
            return
        self._emit_log('info', '日期切换，今日掉落计数已清零')
        try:
            self._gateway.reset_drop_counts()
        except Exception as error:
            _log.warning('[Scheduler] 清零掉落计数失败: {}', error)
        for listener in self._listeners:
            listener.on_drop_counters_change()

    def check_day_rollover(self) -> None:
        """检查本机日期是否切换 (Cron tick 调用)。"""
        self._ensure_tracked_today()

    def _update_tracked(self, loot: int | None, ship: int | None) -> None:
        self._ensure_tracked_today()
        changed = False
        if loot is not None and loot != self._tracked_loot:
            self._tracked_loot = loot
            changed = True
        if ship is not None and ship != self._tracked_ship:
            self._tracked_ship = ship
            changed = True
        if changed:
            for listener in self._listeners:
                listener.on_drop_counters_change()

    def _refresh_tracked_from_context(self) -> None:
        try:
            loot, ship = self._gateway.read_drop_counts()
        except Exception as error:
            _log.debug('[Scheduler] 读取掉落计数失败: {}', error)
            return
        self._update_tracked(loot, ship)

    async def _preflight_check(self, condition: StopCondition, task_name: str) -> bool:
        """启动前检查：OCR 读取今日获取数量。出错视为未满足。"""
        try:
            loot, ship = await self._gateway.read_acquisition()
        except Exception as error:
            self._emit_log('warn', f'任务「{task_name}」掉落检查失败，继续执行: {error}')
            return False
        self._update_tracked(loot, ship)
        met = stop_condition_met(condition, loot, ship)
        if met:
            self._emit_log('info', f'掉落检查：战利品 {loot}，舰船 {ship}，已满足停止条件')
        return met

    def _check_running(self, condition: StopCondition) -> bool:
        """运行中检查：只看进程内跟踪的计数。"""
        met = False
        if (
            threshold_enabled(condition.loot_count_ge)
            and self._tracked_loot is not None
            and self._tracked_loot >= condition.loot_count_ge  # type: ignore[operator]
        ):
            self._emit_log(
                'info', f'战利品已达 {self._tracked_loot}/{condition.loot_count_ge}，实时触发停止'
            )
            met = True
        if (
            threshold_enabled(condition.ship_count_ge)
            and self._tracked_ship is not None
            and self._tracked_ship >= condition.ship_count_ge  # type: ignore[operator]
        ):
            self._emit_log(
                'info', f'舰船已达 {self._tracked_ship}/{condition.ship_count_ge}，实时触发停止'
            )
            met = True
        return met

    def _check_condition(self, condition: StopCondition) -> bool:
        """轮后检查：先刷新进程内计数再判断。"""
        self._refresh_tracked_from_context()
        return stop_condition_met(condition, self._tracked_loot, self._tracked_ship)

    def _schedule_stop_monitor(self, task: SchedulerTask) -> None:
        self._cancel_stop_monitor()

        def poll() -> None:
            self._stop_monitor = None
            if self._current is not task or task.stop_condition is None:
                return
            self._refresh_tracked_from_context()
            if self._stop_request is None and self._check_running(task.stop_condition):
                self._stop_request = _StopRequest(task.id, 'condition')
                self._set_status(SchedulerStatus.STOPPING)
                self._spawn(self._stop_for_condition(task))
                return
            self._stop_monitor = self._clock.call_later(STOP_MONITOR_INTERVAL_SECONDS, poll)

        self._stop_monitor = self._clock.call_later(STOP_MONITOR_INTERVAL_SECONDS, poll)

    def _cancel_stop_monitor(self) -> None:
        if self._stop_monitor is not None:
            self._stop_monitor.cancel()
            self._stop_monitor = None

    def poll_stop_condition(self) -> None:
        """立即执行一次运行中停止条件检查 (测试与日志驱动用)。"""
        task = self._current
        if task is None or task.stop_condition is None or task.backend_task_id is None:
            return
        self._refresh_tracked_from_context()
        if self._stop_request is None and self._check_running(task.stop_condition):
            self._cancel_stop_monitor()
            self._stop_request = _StopRequest(task.id, 'condition')
            self._set_status(SchedulerStatus.STOPPING)
            self._spawn(self._stop_for_condition(task))

    async def _stop_for_condition(self, task: SchedulerTask) -> None:
        def still_stopping() -> bool:
            return (
                self._current is task
                and self._stop_request is not None
                and self._stop_request.reason == 'condition'
            )

        try:
            await self._gateway.stop_task()
        except Exception as error:
            if self._current is task:
                self._stop_request = None
                self._set_status(SchedulerStatus.RUNNING)
                self._emit_log('warn', f'任务「{task.name}」停止条件已满足，但停止失败: {error}')
            return
        if not still_stopping():
            return
        confirmed = await self._gateway.wait_task_finished(STOP_CONFIRM_TIMEOUT_SECONDS)
        if not still_stopping():
            return
        if not confirmed:
            self._stop_request = None
            self._set_status(SchedulerStatus.RUNNING)
            self._emit_log('warn', f'任务「{task.name}」停止条件已满足，但后端未确认停止')
            return
        self._finish_stop_condition(task)

    # ── 远征 ────────────────────────────────────────────────────────────────

    async def _check_expedition(self) -> None:
        self._emit_log('info', '正在检查远征...')
        try:
            await self._gateway.check_expedition()
            self._emit_log('info', '远征检查完成')
        except Exception as error:
            self._emit_log('debug', f'远征检查跳过: {error}')

    async def _handle_post_expedition(self) -> None:
        """远征后：领取奖励；没有排队的战斗任务时把受损舰船送去浴室。"""
        try:
            if await self._gateway.collect_rewards():
                self._emit_log('info', '任务奖励已自动领取')
        except Exception:
            self._emit_log('debug', '任务奖励领取跳过')

        if any(task.type in COMBAT_TASK_TYPES for task in self._queue):
            return
        if self._current is not None and self._current.type in COMBAT_TASK_TYPES:
            return

        try:
            damaged = await self._gateway.damaged_ships()
        except Exception:
            self._emit_log('debug', '远征后自动维修检查跳过')
            return
        now = self._clock.time()
        damaged_set = set(damaged)
        # 已经恢复的舰船或已到修理结束时间的记录移出浴室表。
        for name in list(self._bathing):
            end = self._bathing[name]
            if name not in damaged_set or (end > 0 and end <= now):
                del self._bathing[name]
        need_repair = [name for name in damaged if name not in self._bathing]
        if not need_repair:
            return
        self._emit_log('info', f'远征后自动送修: {"、".join(need_repair)}')
        for name in need_repair:
            try:
                seconds = await self._gateway.repair_ship(name)
            except Exception as error:
                self._emit_log('warn', f'{name} 送修失败: {error}')
                continue
            valid = MIN_REPAIR_SECONDS <= seconds <= MAX_REPAIR_SECONDS
            self._bathing[name] = self._clock.time() + seconds if valid else 0.0

    def _start_expedition_timer(self) -> None:
        self._stop_expedition_timer()
        self._expedition_last_check = self._clock.time()
        interval = self._expedition_interval

        def trigger() -> None:
            self._expedition_last_check = self._clock.time()
            self._expedition_trigger = self._clock.call_later(interval, trigger)
            self._handle_expedition_trigger()

        def tick() -> None:
            elapsed = self._clock.time() - self._expedition_last_check
            remaining = max(0.0, interval - elapsed)
            self._expedition_ticker = self._clock.call_later(EXPEDITION_TICK_SECONDS, tick)
            self._emit_expedition_tick(math.ceil(remaining))

        self._expedition_trigger = self._clock.call_later(interval, trigger)
        self._expedition_ticker = self._clock.call_later(EXPEDITION_TICK_SECONDS, tick)
        self._emit_expedition_tick(math.ceil(interval))

    def _stop_expedition_timer(self) -> None:
        for handle in (self._expedition_trigger, self._expedition_ticker):
            if handle is not None:
                handle.cancel()
        self._expedition_trigger = None
        self._expedition_ticker = None
        self._expedition_remaining = None

    def _handle_expedition_trigger(self) -> None:
        """远征定时器触发：插到队首，等当前单轮完整结束后执行，不打断运行中的任务。"""
        if not self._system_active or not self._auto_expedition:
            return
        if self._current is not None and self._current.type == 'expedition':
            return
        if any(task.type == 'expedition' for task in self._queue):
            return
        task_id = self.generate_task_id()
        task = SchedulerTask(
            id=task_id,
            logical_id=task_id,
            name='远征检查',
            type='expedition',
            priority=TaskPriority.EXPEDITION,
            request={'type': 'expedition'},
            remaining_times=1,
            total_times=1,
            max_retries=1,
        )
        self._insert(task, before_same_priority=False)
        self._notify_queue_change()
        if self._current is None and self._status == SchedulerStatus.IDLE:
            self._spawn(self._consume_next())

    def trigger_expedition(self) -> None:
        """立即触发一次远征定时器回调 (测试用)。"""
        self._handle_expedition_trigger()

    # ── 内部工具 ────────────────────────────────────────────────────────────

    def _alive(self, task: SchedulerTask) -> bool:
        return self._system_active and self._current is task

    def _insert(self, task: SchedulerTask, *, before_same_priority: bool) -> None:
        index = find_insertion_index(self._queue, task, before_same_priority=before_same_priority)
        self._queue.insert(index, task)

    def _remove_from_queue(self, task_id: str) -> SchedulerTask | None:
        for index, task in enumerate(self._queue):
            if task.id == task_id:
                return self._queue.pop(index)
        return None

    def _spawn(self, coro: Coroutine[Any, Any, None]) -> None:
        task = asyncio.get_running_loop().create_task(coro)
        self._background.add(task)

        def done(finished: asyncio.Task[Any]) -> None:
            self._background.discard(finished)
            if not finished.cancelled() and finished.exception() is not None:
                _log.opt(exception=finished.exception()).error('[Scheduler] 后台协程异常')

        task.add_done_callback(done)

    def _set_status(self, status: SchedulerStatus) -> None:
        if self._status == status:
            return
        self._status = status
        self._emit_status()

    def _emit_status(self) -> None:
        for listener in self._listeners:
            listener.on_status_change(self._status, self._paused)

    def _emit_task_completed(
        self,
        task: SchedulerTask,
        success: bool,
        result: dict[str, Any] | None,
        error: str | None,
    ) -> None:
        for listener in self._listeners:
            listener.on_task_completed(task, success, result, error)

    def _emit_logical_completed(
        self,
        task: SchedulerTask,
        success: bool,
        error: str | None,
        counted_round: bool,
        reason: CompletionReason,
    ) -> None:
        for listener in self._listeners:
            listener.on_logical_task_completed(task, success, error, counted_round, reason)

    def _emit_canceled(self, logical_id: str, reason: CancelReason) -> None:
        for listener in self._listeners:
            listener.on_logical_task_canceled(logical_id, reason)

    def _emit_expedition_tick(self, remaining: int) -> None:
        self._expedition_remaining = remaining
        for listener in self._listeners:
            listener.on_expedition_tick(remaining)

    def _notify_queue_change(self) -> None:
        for listener in self._listeners:
            listener.on_queue_change()

    def _emit_log(self, level: str, message: str) -> None:
        log_level = {'warn': 'WARNING', 'error': 'ERROR', 'debug': 'DEBUG'}.get(level, 'INFO')
        _log.log(log_level, '[Scheduler] {}', message)
        for listener in self._listeners:
            listener.on_log(level, message)


def _unique_logical_ids(tasks: Iterable[SchedulerTask]) -> list[str]:
    seen: list[str] = []
    for task in tasks:
        if task.logical_id not in seen:
            seen.append(task.logical_id)
    return seen


def _request_gap(request: dict[str, Any]) -> float:
    value = request.get('gap')
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    if not math.isfinite(value):
        return 0.0
    return max(0.0, float(value))


def _format_seconds(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else str(value)
