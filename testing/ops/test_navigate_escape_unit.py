"""导航起点落在决战地图时先暂离再识别 (无设备单元测试)。

背景 (实机 2026-12-10 23:56): 决战在出征准备页内失败, 下一轮导航从准备页
返回后落在决战地图, 该页不在导航图中, 导航中止; 之后连续失败直到队列暂停。
"""

from __future__ import annotations

from unittest.mock import MagicMock

import numpy as np
import pytest

from autowsgr.ops import navigate
from autowsgr.types import PageName
from autowsgr.ui.decisive import overlay


MAP = np.full((4, 4, 3), 1, dtype=np.uint8)
DIALOG = np.full((4, 4, 3), 2, dtype=np.uint8)
DECISIVE = np.full((4, 4, 3), 3, dtype=np.uint8)


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(navigate.time, 'sleep', lambda _s: None)
    # NavigationError 会保存截图; 测试中不落盘
    monkeypatch.setattr('autowsgr.infra.logger.save_image', lambda *_a, **_k: None)


def make_ctx(screens: list[np.ndarray]) -> MagicMock:
    ctx = MagicMock()
    shown = iter(screens)
    last = [screens[0]]

    def screenshot() -> np.ndarray:
        last[0] = next(shown, last[0])
        return last[0]

    ctx.ctrl.screenshot.side_effect = screenshot
    return ctx


@pytest.fixture
def detectors(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(overlay, 'is_decisive_map_page', lambda s: s is MAP)
    monkeypatch.setattr(overlay, 'is_confirm_exit', lambda s: s is DIALOG)


@pytest.mark.usefixtures('detectors')
def test_decisive_map_escape_clicks_leave_not_retreat() -> None:
    ctx = make_ctx([MAP, MAP, DIALOG])
    assert navigate._escape_decisive_map(ctx)
    clicks = [c.args for c in ctx.ctrl.click.call_args_list]
    assert clicks == [overlay.CLICK_RETREAT_BUTTON, overlay.CLICK_LEAVE]
    assert overlay.CLICK_RETREAT_CONFIRM not in clicks


@pytest.mark.usefixtures('detectors')
def test_decisive_map_escape_gives_up_without_dialog(monkeypatch: pytest.MonkeyPatch) -> None:
    now = [0.0]

    def tick() -> float:
        now[0] += 1.0
        return now[0]

    monkeypatch.setattr(navigate.time, 'monotonic', tick)
    ctx = make_ctx([MAP])
    assert not navigate._escape_decisive_map(ctx)
    clicks = [c.args for c in ctx.ctrl.click.call_args_list]
    assert clicks == [overlay.CLICK_RETREAT_BUTTON]


@pytest.mark.usefixtures('detectors')
def test_not_on_decisive_map_does_nothing() -> None:
    ctx = make_ctx([DECISIVE])
    assert not navigate._escape_decisive_map(ctx)
    ctx.ctrl.click.assert_not_called()


def test_goto_escapes_prep_then_map_then_arrives(monkeypatch: pytest.MonkeyPatch) -> None:
    pages = iter([None, None, PageName.DECISIVE_BATTLE])
    monkeypatch.setattr(navigate, 'identify_current_page', lambda *_a, **_k: next(pages))
    escapes = iter(['battle_prep', 'decisive_map'])
    monkeypatch.setattr(navigate, '_escape_unmapped_page', lambda _ctx, _tried: next(escapes))
    ctx = MagicMock()
    navigate._goto_page(ctx, PageName.DECISIVE_BATTLE)
    ctx.ui_stack.observe.assert_called_once_with(PageName.DECISIVE_BATTLE)


def test_each_escape_tried_once_per_identification(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(navigate, 'identify_current_page', lambda *_a, **_k: None)
    calls: list[str] = []

    def fake(name: str) -> object:
        def escape(_ctx: object) -> bool:
            calls.append(name)
            return True

        return escape

    monkeypatch.setattr(
        navigate, '_ESCAPES', (('battle_prep', fake('prep')), ('decisive_map', fake('map')))
    )
    with pytest.raises(navigate.NavigationError):
        navigate._goto_page(MagicMock(), PageName.DECISIVE_BATTLE)
    assert calls == ['prep', 'map']
