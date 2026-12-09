"""导航等待只在超时时做全量页面识别 (无设备单元测试)。

背景 (实机 2026-12-09/10 日志): wait_for_page / wait_leave_page 每轮未命中都会调用
get_current_page 做全量识别 (实测每次约 0.67 秒), 结果只用于 debug 日志,
一次常规出击运行累计 160+ 次。现在只在超时时识别一次, 写进错误信息。
"""

from __future__ import annotations

from unittest.mock import MagicMock

import numpy as np
import pytest

from autowsgr.ui.utils import navigation
from autowsgr.ui.utils.navigation import NavigationError, wait_for_page, wait_leave_page


@pytest.fixture
def ctrl() -> MagicMock:
    mock = MagicMock()
    mock.screenshot.return_value = np.zeros((540, 960, 3), dtype=np.uint8)
    return mock


@pytest.fixture
def identify_calls(monkeypatch: pytest.MonkeyPatch) -> list[object]:
    calls: list[object] = []

    def fake_get_current_page(_screen: np.ndarray, candidates: set[str] | None = None) -> str:
        calls.append(candidates)
        return '主页面'

    monkeypatch.setattr('autowsgr.ui.page.get_current_page', fake_get_current_page)
    monkeypatch.setattr(navigation.time, 'sleep', lambda *_: None)
    return calls


def test_wait_for_page_polls_without_identifying(
    ctrl: MagicMock, identify_calls: list[object]
) -> None:
    results = iter([False, False, False, True])
    wait_for_page(ctrl, lambda _: next(results), timeout=10)
    assert ctrl.screenshot.call_count == 4
    assert identify_calls == []


def test_wait_for_page_identifies_once_on_timeout(
    ctrl: MagicMock, identify_calls: list[object]
) -> None:
    with pytest.raises(NavigationError, match='当前: 主页面'):
        wait_for_page(ctrl, lambda _: False, timeout=0, candidates={'主页面'})
    assert identify_calls == [{'主页面'}]


def test_wait_leave_page_never_identifies(ctrl: MagicMock, identify_calls: list[object]) -> None:
    results = iter([True, True, False])
    wait_leave_page(ctrl, lambda _: next(results), timeout=10)
    assert identify_calls == []
