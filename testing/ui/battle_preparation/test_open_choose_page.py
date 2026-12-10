"""打开选船页: 先等画面静止, 点击丢失时补点一次 (无设备单元测试)。

背景 (实机 2026-12-10 23:56 决战日志): 选完第 1 艘船后 0.3 秒就点击舰船位 1,
编队页返回动画尚未结束, 点击被游戏丢弃, 5 秒后超时, 决战异常退出。
"""

from __future__ import annotations

import itertools
from typing import Any
from unittest.mock import MagicMock, patch

import numpy as np
import pytest

from autowsgr.emulator import AndroidController
from autowsgr.emulator.frame import CapturedFrame
from autowsgr.ui.battle.fleet_change import _selection
from autowsgr.ui.battle.preparation import BattlePreparationPage
from autowsgr.ui.utils import settle
from autowsgr.ui.utils.navigation import NavigationError


CHOOSE = np.full((4, 4, 3), 1, dtype=np.uint8)
PREP = np.full((4, 4, 3), 2, dtype=np.uint8)
OTHER = np.full((4, 4, 3), 3, dtype=np.uint8)


def blank(value: int) -> np.ndarray:
    return np.full((720, 1280, 3), value, dtype=np.uint8)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """假时钟: sleep 只推进时间。"""
    now = [0.0]
    monkeypatch.setattr(_selection.time, 'monotonic', lambda: now[0])
    monkeypatch.setattr(settle.time, 'monotonic', lambda: now[0])

    def fake_sleep(seconds: float) -> None:
        now[0] += seconds

    monkeypatch.setattr(_selection.time, 'sleep', fake_sleep)
    return now


def make_page(screens: list[np.ndarray]) -> tuple[BattlePreparationPage, MagicMock]:
    ctrl = MagicMock(spec=AndroidController)
    ctrl.screenshot.side_effect = itertools.chain(screens, itertools.repeat(screens[-1]))
    ctrl.capture_frame.side_effect = (
        CapturedFrame(blank(0), seq, float(seq)) for seq in itertools.count(1)
    )
    ctx = MagicMock()
    ctx.ctrl = ctrl
    page = BattlePreparationPage(ctx)
    return page, ctrl


def _patch_checkers() -> tuple[Any, Any]:
    return (
        patch(
            'autowsgr.ui.choose_ship_page.ChooseShipPage.is_current_page',
            side_effect=lambda screen: screen is CHOOSE,
        ),
        patch.object(
            BattlePreparationPage,
            'is_current_page',
            side_effect=lambda screen: screen is PREP,
        ),
    )


@pytest.mark.usefixtures('clock')
def test_settles_then_clicks_once_when_page_opens() -> None:
    page, ctrl = make_page([PREP, CHOOSE])
    choose_check, prep_check = _patch_checkers()
    with choose_check, prep_check, patch.object(page, 'click_ship_slot') as click:
        page._open_choose_page(1)
    click.assert_called_once_with(1)
    # 点击前至少取了两帧判断静止
    assert ctrl.capture_frame.call_count >= 2


@pytest.mark.usefixtures('clock')
def test_reclicks_once_when_still_on_preparation_page() -> None:
    page, _ctrl = make_page([PREP] * 12 + [CHOOSE])
    choose_check, prep_check = _patch_checkers()
    with choose_check, prep_check, patch.object(page, 'click_ship_slot') as click:
        page._open_choose_page(1)
    assert click.call_count == 2


@pytest.mark.usefixtures('clock')
def test_does_not_reclick_on_unknown_page() -> None:
    page, _ctrl = make_page([OTHER])
    choose_check, prep_check = _patch_checkers()
    with (
        choose_check,
        prep_check,
        patch.object(page, 'click_ship_slot') as click,
        patch('autowsgr.ui.page.get_current_page', return_value=None),
        pytest.raises(NavigationError),
    ):
        page._open_choose_page(1)
    click.assert_called_once_with(1)


def test_wait_screen_settled_returns_on_matching_distinct_frames(clock: list[float]) -> None:
    ctrl = MagicMock()
    ctrl.capture_frame.side_effect = [
        CapturedFrame(blank(10), 1, 0.0),
        CapturedFrame(blank(120), 2, 0.1),
        CapturedFrame(blank(120), 2, 0.1),  # 重复读取同一帧不算
        CapturedFrame(blank(121), 3, 0.2),
    ]
    sleeps: list[float] = []
    with patch.object(settle.time, 'sleep', side_effect=sleeps.append):
        result = settle.wait_screen_settled(ctrl, max_wait=1.0)
    assert int(result[0, 0, 0]) == 121
    assert len(sleeps) == 3
    assert clock == [0.0]
