"""决战船坞已满且未开启解装时, 先关闭弹窗再退出 (无设备单元测试)。

背景 (实机 2026-12-10): 弹窗留在决战页面上, 页面仍被识别为决战页面而返回键被挡住,
队列里后续任务连续 82 分钟卡在「决战 → 主页面」。
"""

from __future__ import annotations

import pytest

from autowsgr.infra import DockFullError
from autowsgr.ops.decisive import chapter
from autowsgr.vision import ImageChecker
from testing.ops.test_decisive_purchases import _controller


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(chapter.time, 'sleep', lambda _s: None)


def test_closes_dialog_before_raising(monkeypatch: pytest.MonkeyPatch) -> None:
    controller = _controller()
    shown = iter([True, False])
    monkeypatch.setattr(
        ImageChecker, 'template_exists', staticmethod(lambda *_a, **_k: next(shown))
    )
    with pytest.raises(DockFullError):
        controller._do_dock_full_destroy()
    controller._ctrl.click.assert_called_once_with(*chapter._CLICK_DOCK_FULL_CLOSE)


def test_gives_up_after_bounded_attempts(monkeypatch: pytest.MonkeyPatch) -> None:
    controller = _controller()
    monkeypatch.setattr(ImageChecker, 'template_exists', staticmethod(lambda *_a, **_k: True))
    with pytest.raises(DockFullError):
        controller._do_dock_full_destroy()
    assert controller._ctrl.click.call_count == chapter._DOCK_FULL_CLOSE_ATTEMPTS
