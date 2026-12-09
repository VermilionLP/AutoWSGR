"""可注入的时钟与定时器。生产环境使用 asyncio 事件循环和本机时区。"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime
from typing import TYPE_CHECKING, Protocol


if TYPE_CHECKING:
    from collections.abc import Callable


class TimerHandle(Protocol):
    def cancel(self) -> None: ...


class Clock(Protocol):
    """调度器需要的时间能力。"""

    def time(self) -> float:
        """Unix 时间戳 (秒)。"""
        ...

    def local_now(self) -> datetime:
        """本机时区的当前时间 (带时区)。"""
        ...

    def call_later(self, delay: float, callback: Callable[[], None]) -> TimerHandle:
        """``delay`` 秒后在事件循环上调用 ``callback``。"""
        ...


def date_key(moment: datetime) -> str:
    """本机日期键 ``YYYY-MM-DD``。"""
    return moment.strftime('%Y-%m-%d')


class AsyncioClock:
    """基于运行中事件循环的时钟。"""

    def time(self) -> float:
        return time.time()

    def local_now(self) -> datetime:
        return datetime.now().astimezone()

    def call_later(self, delay: float, callback: Callable[[], None]) -> TimerHandle:
        return asyncio.get_running_loop().call_later(max(0.0, delay), callback)
