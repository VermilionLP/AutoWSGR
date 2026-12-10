"""跨页面导航 (``ops.navigate``) 的无设备单元测试 (mock, 不连真机)。

覆盖: 导航起点停在出征准备页 (未注册、不在导航图中) 时, 先点返回退出再重新识别
(实机 2026-12-09: 换船失败后停在出征准备页, 下一轮任务导航失败)。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, call

import pytest

from autowsgr.ops import navigate
from autowsgr.types import PageName
from autowsgr.ui.battle import BattlePreparationPage
from autowsgr.ui.battle.constants import CLICK_BACK
from autowsgr.ui.utils import NavigationError


def _make_ctx() -> SimpleNamespace:
    return SimpleNamespace(ctrl=MagicMock(), ui_stack=MagicMock(), current_page=None)


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(navigate.time, 'sleep', lambda *_: None)
    # NavigationError 会保存截图; 测试中不落盘
    monkeypatch.setattr('autowsgr.infra.logger.save_image', lambda *_a, **_k: None)
    # 决战地图退出另有测试 (test_navigate_escape_unit); 这里的假截图不是决战地图
    monkeypatch.setattr('autowsgr.ui.decisive.overlay.is_decisive_map_page', lambda _screen: False)


def test_unidentified_prep_page_clicks_back_then_continues(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """识别失败但画面是出征准备页 → 点返回 → 重新识别到地图页 (即目标) 后结束。"""
    ctx = _make_ctx()
    identify = MagicMock(side_effect=[None, str(PageName.MAP.value)])
    monkeypatch.setattr(navigate, 'identify_current_page', identify)
    monkeypatch.setattr(
        BattlePreparationPage, 'is_current_page', staticmethod(MagicMock(return_value=True))
    )

    navigate._goto_page(ctx, PageName.MAP.value)

    assert ctx.ctrl.click.call_args_list == [call(*CLICK_BACK)]
    ctx.ui_stack.observe.assert_called_once_with(PageName.MAP.value)


def test_unidentified_non_prep_page_raises_without_clicking(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """识别失败且不是出征准备页 → 不乱点, 直接 NavigationError (原行为)。"""
    ctx = _make_ctx()
    monkeypatch.setattr(navigate, 'identify_current_page', MagicMock(return_value=None))
    monkeypatch.setattr(
        BattlePreparationPage, 'is_current_page', staticmethod(MagicMock(return_value=False))
    )

    with pytest.raises(NavigationError, match='无法识别当前页面'):
        navigate._goto_page(ctx, PageName.MAP.value)

    ctx.ctrl.click.assert_not_called()


def test_prep_escape_still_unidentified_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    """点返回后仍无法识别 → 不在同一步里反复点返回, 直接 NavigationError。"""
    ctx = _make_ctx()
    monkeypatch.setattr(navigate, 'identify_current_page', MagicMock(return_value=None))
    monkeypatch.setattr(
        BattlePreparationPage, 'is_current_page', staticmethod(MagicMock(return_value=True))
    )

    with pytest.raises(NavigationError):
        navigate._goto_page(ctx, PageName.MAP.value)

    assert ctx.ctrl.click.call_args_list == [call(*CLICK_BACK)]
