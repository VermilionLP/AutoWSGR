"""决战章节管理操作。

提供章节重置、入口状态准备、船坞满处理等辅助操作。
继承 :class:`~autowsgr.ops.decisive.base.DecisiveBase`。
"""

from __future__ import annotations

import time

from autowsgr.infra import DockFullError
from autowsgr.infra.logger import get_logger
from autowsgr.ops.decisive.base import DecisiveBase
from autowsgr.types import PageName


_log = get_logger('ops.decisive')

_CLICK_DOCK_FULL_CLOSE: tuple[float, float] = (0.681, 0.282)
"""「舰船船坞已满」弹窗右上角关闭按钮 (1280x720 下约 872, 203)。"""
_DOCK_FULL_CLOSE_ATTEMPTS = 3
_DOCK_FULL_CLOSE_WAIT_S = 0.5


class DecisiveChapterOps(DecisiveBase):
    """章节管理操作子类。

    提供章节生命周期管理:
    - :meth:`_prepare_entry_state` — 推断入口状态并导航到正确位置
    - :meth:`_do_dock_full_destroy` — 船坞满处理
    """

    def _prepare_entry_state(self) -> None:
        """进入决战总览并推断入口状态。"""
        from autowsgr.ops.navigate import goto_page

        goto_page(self._ctx, PageName.DECISIVE_BATTLE)
        self._battle_page.navigate_to_chapter(self._config.chapter)

    def _do_dock_full_destroy(self) -> None:
        """船坞满处理：按配置自动解装或抛错。"""
        if self._config.full_destroy:
            from autowsgr.ops.destroy import destroy_ships_auto

            _log.warning('[决战] 船坞已满，执行自动解装')
            self._ctrl.click(0.38, 0.565)
            if not destroy_ships_auto(self._ctx):
                # 保留舰种覆盖全部舰种, 无可解装对象, 船坞仍满
                raise DockFullError('决战中船坞已满，且无可解装舰种')
            return
        self._close_dock_full_dialog()
        raise DockFullError('决战中检测到船坞已满，且未开启 full_destroy')

    def _close_dock_full_dialog(self) -> None:
        """关闭「舰船船坞已满」弹窗, 让后续任务能离开决战页面。

        弹窗盖在决战页面上时, 页面识别仍判为决战页面, 返回键却被弹窗挡住;
        不关掉它, 队列中后续任务会一直卡在「决战 → 主页面」(实机 2026-12-10,
        连续失败 82 分钟)。
        """
        from autowsgr.image_resources import Templates
        from autowsgr.vision import ImageChecker

        for _ in range(_DOCK_FULL_CLOSE_ATTEMPTS):
            if not ImageChecker.template_exists(
                self._ctrl.screenshot(), Templates.Build.SHIP_FULL_DEPOT, confidence=0.8
            ):
                return
            self._ctrl.click(*_CLICK_DOCK_FULL_CLOSE)
            time.sleep(_DOCK_FULL_CLOSE_WAIT_S)
        _log.warning('[决战] 船坞已满弹窗未能关闭')
