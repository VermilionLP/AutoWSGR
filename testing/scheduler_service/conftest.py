"""后端调度服务测试的假时钟、假执行层与装配工具。"""

from __future__ import annotations

import asyncio
import functools
import heapq
import itertools
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any

import pytest

from autowsgr.scheduler.service.gateway import BackendCompletion, TaskStartError
from autowsgr.scheduler.service.models import (
    LogEvent,
    LogicalTaskCanceledEvent,
    LogicalTaskCompletedEvent,
    TaskCompletedEvent,
)
from autowsgr.scheduler.service.service import SchedulerService
from autowsgr.scheduler.service.store import StateStore


if TYPE_CHECKING:
    from collections.abc import Callable, Coroutine
    from pathlib import Path


LOCAL_TZ = timezone(timedelta(hours=8))


def async_test[**P](fn: Callable[P, Coroutine[Any, Any, None]]) -> Callable[P, None]:
    """在独立事件循环中运行异步测试 (项目未引入 pytest-asyncio)。"""

    @functools.wraps(fn)
    def wrapper(*args: P.args, **kwargs: P.kwargs) -> None:
        asyncio.run(fn(*args, **kwargs))

    return wrapper


class _Handle:
    def __init__(self) -> None:
        self.cancelled = False

    def cancel(self) -> None:
        self.cancelled = True


class FakeClock:
    """手动推进的时钟；定时器在 :meth:`advance` 中按到期顺序触发。"""

    def __init__(self, start: datetime | None = None) -> None:
        self.now = start or datetime(2026, 12, 9, 10, 0, tzinfo=LOCAL_TZ)
        self._timers: list[tuple[float, int, _Handle, Callable[[], None]]] = []
        self._seq = itertools.count()

    def time(self) -> float:
        return self.now.timestamp()

    def local_now(self) -> datetime:
        return self.now

    def call_later(self, delay: float, callback: Callable[[], None]) -> _Handle:
        handle = _Handle()
        heapq.heappush(
            self._timers, (self.time() + max(0.0, delay), next(self._seq), handle, callback)
        )
        return handle

    def pending(self) -> int:
        return sum(1 for timer in self._timers if not timer[2].cancelled)

    def pop_due(self, until: float) -> Callable[[], None] | None:
        while self._timers and self._timers[0][0] <= until:
            when, _seq, handle, callback = heapq.heappop(self._timers)
            if handle.cancelled:
                continue
            self.now = datetime.fromtimestamp(when, tz=self.now.tzinfo)
            return callback
        return None


@dataclass
class FakeGateway:
    """可编排的执行层。"""

    calls: list[str] = field(default_factory=list)
    started: list[dict[str, Any]] = field(default_factory=list)
    start_errors: list[Exception] = field(default_factory=list)
    complete_before_reply: BackendCompletion | None = None
    stop_mode: str = 'stopped'
    """stopped | completed | reject | timeout"""
    acquisition: tuple[int | None, int | None] = (None, None)
    acquisition_error: Exception | None = None
    drop_counts: tuple[int | None, int | None] = (None, None)
    damaged: list[str] = field(default_factory=list)
    repair_seconds: int = 600
    rewards: bool = True
    resets: int = 0
    running: str | None = None
    outcomes: dict[str, BackendCompletion] = field(default_factory=dict)
    _ids: itertools.count = field(default_factory=lambda: itertools.count(1))
    _on_completed: Callable[[BackendCompletion], None] | None = None
    _on_progress: Callable[[dict[str, Any]], None] | None = None

    async def start_task(
        self,
        request: dict[str, Any],
        *,
        on_completed: Callable[[BackendCompletion], None],
        on_progress: Callable[[dict[str, Any]], None],
    ) -> str:
        self.calls.append(f'start:{request.get("type")}')
        self.started.append(request)
        if self.start_errors:
            raise self.start_errors.pop(0)
        task_id = f'task_{next(self._ids)}'
        self.running = task_id
        self._on_completed = on_completed
        self._on_progress = on_progress
        if self.complete_before_reply is not None:
            completion = BackendCompletion(
                task_id=task_id,
                success=self.complete_before_reply.success,
                result=self.complete_before_reply.result,
                error=self.complete_before_reply.error,
            )
            self.complete_before_reply = None
            self.running = None
            self.outcomes[task_id] = completion
            on_completed(completion)
        return task_id

    def finish(
        self,
        success: bool = True,
        result: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> str:
        """模拟后端任务结束并发送完成通知。"""
        assert self.running is not None, '没有运行中的后端任务'
        task_id = self.running
        self.running = None
        if result is None:
            result = {
                'total_runs': 1,
                'success_runs': 1 if success else 0,
                'details': [{'round': 1, 'success': success}],
            }
        completion = BackendCompletion(task_id, success, result, error)
        self.outcomes[task_id] = completion
        assert self._on_completed is not None
        self._on_completed(completion)
        return task_id

    def send_completion(self, completion: BackendCompletion) -> None:
        assert self._on_completed is not None
        self._on_completed(completion)

    def progress(self, current: int, total: int, node: str | None = None) -> None:
        assert self._on_progress is not None
        self._on_progress({'current': current, 'total': total, 'node': node})

    async def stop_task(self) -> bool:
        self.calls.append('stop')
        if self.stop_mode == 'reject':
            raise RuntimeError('后端拒绝停止任务')
        return self.running is not None

    async def wait_task_finished(self, timeout_seconds: float) -> bool:  # noqa: ARG002
        self.calls.append('wait')
        if self.stop_mode == 'timeout':
            return False
        task_id = self.running
        if task_id is None:
            return True
        self.running = None
        if self.stop_mode == 'completed':
            completion = BackendCompletion(
                task_id,
                True,
                {'total_runs': 1, 'success_runs': 1, 'details': [{'round': 1, 'success': True}]},
            )
        else:
            completion = BackendCompletion(
                task_id,
                False,
                {'total_runs': 1, 'success_runs': 0, 'details': []},
                None,
            )
        self.outcomes[task_id] = completion
        # 生产环境中完成通知通过 call_soon_threadsafe 稍后到达。
        callback = self._on_completed
        if callback is not None:
            asyncio.get_running_loop().call_soon(callback, completion)
        return True

    def task_outcome(self, backend_task_id: str) -> BackendCompletion | None:
        return self.outcomes.get(backend_task_id)

    recover_error: Exception | None = None
    game_foreground: bool | None = True

    async def game_in_foreground(self) -> bool | None:
        self.calls.append('check-game')
        return self.game_foreground

    async def recover_device(self) -> None:
        self.calls.append('recover')
        if self.recover_error is not None:
            raise self.recover_error

    async def check_expedition(self) -> None:
        self.calls.append('expedition')

    async def collect_rewards(self) -> bool:
        self.calls.append('reward')
        return self.rewards

    async def damaged_ships(self) -> list[str]:
        self.calls.append('damaged')
        return list(self.damaged)

    async def repair_ship(self, ship_name: str) -> int:
        self.calls.append(f'repair:{ship_name}')
        return self.repair_seconds

    async def read_acquisition(self) -> tuple[int | None, int | None]:
        self.calls.append('acquisition')
        if self.acquisition_error is not None:
            raise self.acquisition_error
        return self.acquisition

    def read_drop_counts(self) -> tuple[int | None, int | None]:
        return self.drop_counts

    def reset_drop_counts(self) -> None:
        self.resets += 1
        self.drop_counts = (0, 0)


@dataclass
class Harness:
    service: SchedulerService
    gateway: FakeGateway
    clock: FakeClock
    store_path: Path

    @property
    def queue(self) -> Any:
        return self.service.queue

    @property
    def events(self) -> list[Any]:
        history = self.service.events.history
        assert history is not None
        return history

    async def settle(self) -> None:
        await self.service.queue.drain()

    async def activate(self) -> None:
        await self.service.activate()
        await self.settle()

    async def advance(self, seconds: float) -> None:
        """推进时钟，逐个触发到期定时器并等待由此产生的协程。"""
        target = self.clock.time() + seconds
        await self.settle()
        while True:
            callback = self.clock.pop_due(target)
            if callback is None:
                break
            callback()
            await self.settle()
        self.clock.now = datetime.fromtimestamp(target, tz=self.clock.now.tzinfo)
        await self.settle()

    async def finish(self, success: bool = True, **kwargs: Any) -> str:
        task_id = self.gateway.finish(success, **kwargs)
        await self.settle()
        return task_id

    def events_of(self, kind: type) -> list[Any]:
        return [event for event in self.events if isinstance(event, kind)]

    def logical_completions(self) -> list[LogicalTaskCompletedEvent]:
        return self.events_of(LogicalTaskCompletedEvent)

    def task_completions(self) -> list[TaskCompletedEvent]:
        return self.events_of(TaskCompletedEvent)

    def cancellations(self) -> list[tuple[str, str]]:
        return [(e.logical_id, e.reason.value) for e in self.events_of(LogicalTaskCanceledEvent)]

    def logs(self, level: str | None = None) -> list[str]:
        return [e.message for e in self.events_of(LogEvent) if level is None or e.level == level]

    def restart(self) -> Harness:
        """模拟后端重启：新的服务实例读取同一个状态文件。"""
        return make_harness(self.store_path, clock=self.clock)


def make_harness(
    store_path: Path,
    *,
    clock: FakeClock | None = None,
    gateway: FakeGateway | None = None,
) -> Harness:
    clock = clock or FakeClock()
    gateway = gateway or FakeGateway()
    service = SchedulerService(gateway, clock=clock, store=StateStore(store_path))
    service.events.history = []
    return Harness(service, gateway, clock, store_path)


@pytest.fixture
def harness(tmp_path: Path) -> Harness:
    return make_harness(tmp_path / 'scheduler_state.json')


def start_error(message: str = '已有任务正在运行') -> TaskStartError:
    return TaskStartError(message)
