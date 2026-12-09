"""后端调度器的生产执行层：直接调用 ``TaskManager`` 与 ops，不走 HTTP 自调用。

- 战斗任务通过 ``routes.task.launch_task`` 启动，与 ``POST /api/task/start`` 共用 executor、
  ``lifecycle_lock`` 和设备 lease；
- 远征、奖励、修理、获取数量识别在执行期间持有 ``DeviceOperationLease``，
  与手动操作互斥 (设备忙时抛出异常，由调度器按规格处理)。
"""

from __future__ import annotations

import asyncio
import contextlib
from typing import TYPE_CHECKING, Any

from pydantic import TypeAdapter, ValidationError

from autowsgr.infra.logger import get_logger
from autowsgr.scheduler.service.gateway import BackendCompletion, TaskStartError
from autowsgr.server.device_lease import DeviceOperationBusyError, device_operation_lease


if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Callable

    from autowsgr.server.task_manager import TaskInfo, TaskManager

_log = get_logger('scheduler')


def _task_routes() -> Any:
    from autowsgr.server.routes import task as task_routes

    return task_routes


def _server_main() -> Any:
    from autowsgr.server import main

    return main


def completion_from_task(info: TaskInfo) -> BackendCompletion:
    """把 ``TaskInfo`` 转换为与 ``task_completed`` 消息相同的结果。"""
    from autowsgr.server.task_manager import TaskStatus

    finished = info.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.STOPPED)
    return BackendCompletion(
        task_id=info.task_id,
        success=info.status == TaskStatus.COMPLETED,
        result=info.result_summary if finished else None,
        error=info.error,
    )


@contextlib.asynccontextmanager
async def _device_lease(owner: str) -> AsyncIterator[None]:
    token = device_operation_lease.acquire(owner)
    try:
        yield
    finally:
        device_operation_lease.release(token)


class TaskManagerGateway:
    """:class:`~autowsgr.scheduler.service.gateway.SchedulerGateway` 的生产实现。"""

    def __init__(self) -> None:
        self._request_adapter: TypeAdapter[Any] | None = None

    @property
    def _manager(self) -> TaskManager:
        return _task_routes().task_manager

    def _context(self) -> Any:
        return _server_main().get_context()

    def _validate(self, request: dict[str, Any]) -> Any:
        if self._request_adapter is None:
            self._request_adapter = TypeAdapter(_task_routes().TaskRequestUnion)
        return self._request_adapter.validate_python(request)

    # ── 战斗任务 ────────────────────────────────────────────────────────────

    async def start_task(
        self,
        request: dict[str, Any],
        *,
        on_completed: Callable[[BackendCompletion], None],
        on_progress: Callable[[dict[str, Any]], None],
    ) -> str:
        try:
            model = self._validate(request)
        except ValidationError as error:
            raise TaskStartError(f'任务请求不合法: {error}') from error

        main = _server_main()
        async with main.lifecycle_lock:
            if self._manager.is_running:
                raise TaskStartError('已有任务正在运行')
            try:
                ctx = main.get_context()
            except RuntimeError as error:
                raise TaskStartError(str(error)) from error

            def finished(info: TaskInfo) -> None:
                on_completed(completion_from_task(info))

            try:
                return _task_routes().launch_task(
                    ctx,
                    model,
                    on_finished=finished,
                    on_progress=on_progress,
                )
            except (DeviceOperationBusyError, RuntimeError, ValueError) as error:
                raise TaskStartError(str(error)) from error

    async def stop_task(self) -> bool:
        return self._manager.stop_task()

    async def wait_task_finished(self, timeout_seconds: float) -> bool:
        return await asyncio.to_thread(self._manager.wait_for_completion, timeout_seconds)

    def task_outcome(self, backend_task_id: str) -> BackendCompletion | None:
        from autowsgr.server.task_manager import TaskStatus

        info = self._manager.current_task
        if info is None or info.task_id != backend_task_id or info.status == TaskStatus.RUNNING:
            return None
        return completion_from_task(info)

    # ── 远征与日常 ──────────────────────────────────────────────────────────

    async def check_expedition(self) -> None:
        from autowsgr.ops.expedition import collect_expedition

        ctx = self._context()
        async with _device_lease('scheduler:expedition-check'):
            await asyncio.to_thread(collect_expedition, ctx)

    async def collect_rewards(self) -> bool:
        from autowsgr.ops.reward import collect_rewards

        ctx = self._context()
        async with _device_lease('scheduler:reward-collect'):
            return bool(await asyncio.to_thread(collect_rewards, ctx))

    async def damaged_ships(self) -> list[str]:
        ctx = self._context()
        names: list[str] = []
        for fleet in ctx.fleets:
            for ship in fleet.ships:
                name = getattr(ship, 'name', None)
                health = getattr(ship, 'health', None)
                max_health = getattr(ship, 'max_health', None)
                if not name or not isinstance(health, int) or not isinstance(max_health, int):
                    continue
                if max_health > 0 and health < max_health:
                    names.append(name)
        return names

    async def repair_ship(self, ship_name: str) -> int:
        from autowsgr.ops.repair import repair_ship_by_name

        ctx = self._context()
        async with _device_lease('scheduler:repair-ship'):
            seconds = await asyncio.to_thread(repair_ship_by_name, ctx, ship_name)
        if seconds < 0:
            raise RuntimeError('浴室已满或修理失败')
        return int(seconds)

    # ── 掉线恢复 ────────────────────────────────────────────────────────────

    async def game_in_foreground(self) -> bool | None:
        ctx = self._context()
        package = ctx.config.account.package_name

        def check() -> bool | None:
            try:
                if not ctx.ctrl.is_app_running(package):
                    return False
                focus = ctx.ctrl.shell('dumpsys window | grep -E "mCurrentFocus|mFocusedApp"')
            except Exception as error:
                _log.debug('[Scheduler] 检查游戏前台状态失败: {}', error)
                return None
            if not focus.strip():
                return None
            return package in focus

        async with _device_lease('scheduler:check-game'):
            return await asyncio.to_thread(check)

    async def recover_device(self) -> None:
        from autowsgr.ops.startup import ensure_game_ready

        ctx = self._context()

        def recover() -> None:
            try:
                ctx.ctrl.disconnect()
            except Exception as error:
                _log.debug('[Scheduler] 恢复前断开设备失败: {}', error)
            ctx.ctrl.connect()
            ensure_game_ready(ctx, ctx.config.account.game_app)

        async with _device_lease('scheduler:recover-device'):
            await asyncio.to_thread(recover)

    # ── 掉落计数 ────────────────────────────────────────────────────────────

    async def read_acquisition(self) -> tuple[int | None, int | None]:
        from autowsgr.ops.navigate import goto_page
        from autowsgr.ui.map.page import MapPage

        ctx = self._context()

        def recognize() -> tuple[int | None, int | None]:
            goto_page(ctx, '地图页面')
            counts = MapPage(ctx).get_acquisition_counts()
            if counts.loot_count is not None:
                ctx.dropped_loot_count = counts.loot_count
            if counts.ship_count is not None:
                ctx.dropped_ship_count = counts.ship_count
            return counts.loot_count, counts.ship_count

        async with _device_lease('scheduler:acquisition'):
            return await asyncio.to_thread(recognize)

    def read_drop_counts(self) -> tuple[int | None, int | None]:
        ctx = _server_main()._ctx
        if ctx is None:
            return None, None
        return ctx.dropped_loot_count, ctx.dropped_ship_count

    def reset_drop_counts(self) -> None:
        ctx = _server_main()._ctx
        if ctx is None:
            return
        ctx.dropped_loot_count = 0
        ctx.dropped_ship_count = 0
