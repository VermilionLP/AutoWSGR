"""决战地图上的等待在画面就绪时立即返回, 不再固定睡满 (无设备单元测试)。

背景 (实机 2026-12-10 决战日志): 点击编队前固定等 1 秒 (约 21 次)、战备舰队弹窗
固定等 1 秒 (约 20 次)、确认前进点后固定等 1.5 秒 (约 10 次), 画面通常早已就绪。
"""

from __future__ import annotations

import threading
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest

from autowsgr.emulator.frame import CapturedFrame
from autowsgr.infra import DecisiveConfig
from autowsgr.ui.decisive import map_controller as module
from autowsgr.ui.decisive.map_controller import DecisiveMapController


def make_controller() -> DecisiveMapController:
    ctx = SimpleNamespace(ctrl=MagicMock(), ocr=None, stop_event=threading.Event())
    return DecisiveMapController(ctx, DecisiveConfig(chapter=6))


def blank(value: int) -> np.ndarray:
    return np.full((720, 1280, 3), value, dtype=np.uint8)


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    calls: list[float] = []
    monkeypatch.setattr(module.time, 'sleep', calls.append)
    return calls


def test_overlay_settle_returns_on_first_matching_distinct_frame(sleeps: list[float]) -> None:
    controller = make_controller()
    controller._ctrl.capture_frame.side_effect = [
        CapturedFrame(blank(10), 1, 0.0),
        CapturedFrame(blank(120), 2, 0.1),  # 动画中
        CapturedFrame(blank(121), 3, 0.2),  # 已静止
    ]
    result = controller.wait_for_fleet_overlay_stable(screen=blank(0))
    assert int(result[0, 0, 0]) == 121
    assert sleeps == [module._SETTLE_POLL_S, module._SETTLE_POLL_S]


@pytest.mark.usefixtures('sleeps')
def test_overlay_settle_ignores_repeated_reads_of_the_same_frame() -> None:
    controller = make_controller()
    same = CapturedFrame(blank(50), 7, 0.0)
    controller._ctrl.capture_frame.side_effect = [same, same, CapturedFrame(blank(50), 8, 0.2)]
    controller.wait_for_fleet_overlay_stable(screen=blank(0))
    assert controller._ctrl.capture_frame.call_count == 3


def test_overlay_settle_without_frame_ids_waits_the_full_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    controller = make_controller()
    clock = iter(np.arange(0.0, 5.0, 0.1))
    monkeypatch.setattr(module.time, 'monotonic', lambda: float(next(clock)))
    monkeypatch.setattr(module.time, 'sleep', lambda _s: None)
    controller._ctrl.capture_frame.return_value = CapturedFrame(blank(50), None, 0.0)
    controller.wait_for_fleet_overlay_stable(screen=blank(0))
    assert controller._ctrl.capture_frame.call_count > 5


def test_advance_confirm_returns_once_overlay_closes(
    monkeypatch: pytest.MonkeyPatch, sleeps: list[float]
) -> None:
    controller = make_controller()
    states = iter([True, False])
    monkeypatch.setattr(module, 'is_advance_choice', lambda _screen: next(states))
    controller.select_advance_card(0)
    assert 1.5 not in sleeps
    assert sleeps.count(module._SETTLE_POLL_S) == 2


def test_enter_formation_clicks_immediately_when_map_is_shown(
    monkeypatch: pytest.MonkeyPatch, sleeps: list[float]
) -> None:
    controller = make_controller()
    monkeypatch.setattr(
        module.ImageChecker, 'template_exists', staticmethod(lambda *_a, **_k: True)
    )
    click_and_wait = MagicMock()
    monkeypatch.setattr(module, 'click_and_wait_for_page', click_and_wait)
    controller.enter_formation()
    assert sleeps == []
    click_and_wait.assert_called_once()
