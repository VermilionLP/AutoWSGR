"""执行层端口。调度器只通过本接口驱动设备，便于在测试中替换为假实现。

生产实现 ``autowsgr.server.scheduler_gateway.TaskManagerGateway`` 直接复用
``TaskManager``、``DeviceOperationLease`` 与任务路由的 executor，不走 HTTP 自调用。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol


if TYPE_CHECKING:
    from collections.abc import Callable


class TaskStartError(Exception):
    """任务未能启动 (已有任务、设备占用、系统未启动、请求非法等)。"""


@dataclass(frozen=True)
class BackendCompletion:
    """一次后端任务的最终结果 (等价于 ``task_completed`` WebSocket 消息)。"""

    task_id: str
    success: bool
    result: dict[str, Any] | None = None
    error: str | None = None


class SchedulerGateway(Protocol):
    """调度器使用的设备操作。所有方法都在事件循环线程上调用。"""

    async def start_task(
        self,
        request: dict[str, Any],
        *,
        on_completed: Callable[[BackendCompletion], None],
        on_progress: Callable[[dict[str, Any]], None],
    ) -> str:
        """启动单轮任务，返回后端任务 ID；失败时抛 :class:`TaskStartError`。

        ``on_completed`` / ``on_progress`` 必须在事件循环线程上调用。
        """
        ...

    async def stop_task(self) -> bool:
        """请求停止当前后端任务；没有运行中的任务时返回 ``False``。"""
        ...

    async def wait_task_finished(self, timeout_seconds: float) -> bool:
        """等待后端 worker 退出，超时返回 ``False``。"""
        ...

    def task_outcome(self, backend_task_id: str) -> BackendCompletion | None:
        """若该后端任务已结束，返回其结果。"""
        ...

    async def check_expedition(self) -> None:
        """收取远征。"""
        ...

    async def collect_rewards(self) -> bool:
        """领取任务奖励。"""
        ...

    async def damaged_ships(self) -> list[str]:
        """各舰队中血量未满的舰船名 (读内存，不操作设备)。"""
        ...

    async def repair_ship(self, ship_name: str) -> int:
        """把舰船送入浴室，返回修理秒数。"""
        ...

    async def read_acquisition(self) -> tuple[int | None, int | None]:
        """OCR 读取今日 (战利品数, 舰船数)，需要设备。"""
        ...

    async def game_in_foreground(self) -> bool | None:
        """游戏是否在运行且位于前台；无法判断（设备异常等）时返回 ``None``。"""
        ...

    async def recover_device(self) -> None:
        """掉线或游戏闪退后的恢复：重新连接设备并确保游戏回到主界面；失败时抛异常。"""
        ...

    def read_drop_counts(self) -> tuple[int | None, int | None]:
        """读取进程内的今日 (战利品数, 舰船数)，不操作设备。"""
        ...

    def reset_drop_counts(self) -> None:
        """跨日时清零进程内的掉落计数。"""
        ...
