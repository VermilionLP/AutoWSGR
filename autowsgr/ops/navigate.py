"""跨页面导航 — 从任意页面到达目标页面。

提供游戏层的核心导航能力: ``goto_page(ctx, PageName.目标)``
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING

from autowsgr.infra.logger import get_logger
from autowsgr.types import PageName
from autowsgr.ui.navigation import find_path
from autowsgr.ui.page import get_current_page
from autowsgr.ui.utils import NavigationError


if TYPE_CHECKING:
    from autowsgr.context import GameContext

_log = get_logger('ops')

# ═══════════════════════════════════════════════════════════════════════════════
# 常量
# ═══════════════════════════════════════════════════════════════════════════════

MAX_IDENTIFY_ATTEMPTS: int = 5
"""页面识别最大尝试次数。"""

IDENTIFY_INTERVAL: float = 1.0
"""页面识别重试间隔 (秒)。"""

MAX_PREP_ESCAPES: int = 3
"""单次导航中从导航图外页面 (出征准备页 / 决战地图) 退出的最多次数。"""

PREP_ESCAPE_WAIT: float = 1.5
"""从出征准备页点返回后等待画面切换的时间 (秒)。"""

DECISIVE_EXIT_DIALOG_TIMEOUT: float = 5.0
"""决战地图点击撤退按钮后等待确认退出弹窗的上限 (秒)。"""


# ═══════════════════════════════════════════════════════════════════════════════
# 页面识别
# ═══════════════════════════════════════════════════════════════════════════════


def identify_current_page(
    ctx: GameContext,
    candidates: set[str] | None = None,
) -> str | None:
    """截图并识别当前页面。

    尝试多次截图以应对动画或加载中的情况。候选集识别重试耗尽后
    追加一轮全量识别兜底 —— 栈漂移可能把真实页面排除在候选之外。

    Parameters
    ----------
    candidates:
        候选页面名集合。``None`` 时评估全部注册页;导航过程中由
        :func:`_goto_page` 从 :attr:`GameContext.ui_stack` 计算并传入,
        以收缩搜索空间。

    Returns
    -------
    str | None
        当前页面名称，无法识别返回 ``None``。
    """
    ctrl = ctx.ctrl
    for attempt in range(MAX_IDENTIFY_ATTEMPTS):
        screen = ctrl.screenshot()
        page = get_current_page(screen, candidates=candidates)
        if page is not None:
            return page
        _log.debug(
            '[OPS] 页面识别失败 (第 {} 次尝试), 等待重试',
            attempt + 1,
        )
        time.sleep(IDENTIFY_INTERVAL)

    if candidates is not None:
        # 候选耗尽:降级全量识别一轮(候选集可能因栈漂移漏掉真实页面)
        screen = ctrl.screenshot()
        page = get_current_page(screen)
        if page is not None:
            _log.warning('[OPS] 候选识别失败, 全量兜底命中: {}', page)
            return page
    return None


def _escape_battle_prep(ctx: GameContext) -> bool:
    """当前停在出征准备页时点一次返回箭头退出, 返回是否执行了退出。

    出征准备页 (BATTLE_PREP) 不在导航图中, 识别器也未注册, 因此导航起点落在
    该页时 :func:`identify_current_page` 必然返回 ``None``。常见于上一轮任务在
    准备页内失败 (如换船失败) 后直接结束 (实机 2026-12-09)。该页左上角返回
    箭头会退回进入它之前的页面 (地图/活动/演习等), 退出后即可重新识别。
    """
    from autowsgr.ui.battle import BattlePreparationPage
    from autowsgr.ui.battle.constants import CLICK_BACK

    if not BattlePreparationPage.is_current_page(ctx.ctrl.screenshot()):
        return False
    _log.warning('[OPS] 当前停在出征准备页 (不在导航图中), 点击返回退出后重新识别')
    ctx.ctrl.click(*CLICK_BACK)
    time.sleep(PREP_ESCAPE_WAIT)
    return True


def _escape_decisive_map(ctx: GameContext) -> bool:
    """当前停在决战地图页时「暂离」(保存进度) 回到决战总览, 返回是否执行了退出。

    决战地图页不在导航图中。决战在出征准备页内失败后, 下一轮导航会先从准备页
    返回到决战地图, 再无法识别而中止 (实机 2026-12-10 23:56, 之后连续失败直到
    队列暂停)。暂离保留进度, 决战总览入口显示「挑战中」, 下一轮可以继续。
    """
    from autowsgr.ui.decisive.overlay import (
        CLICK_LEAVE,
        CLICK_RETREAT_BUTTON,
        is_confirm_exit,
        is_decisive_map_page,
    )

    if not is_decisive_map_page(ctx.ctrl.screenshot()):
        return False
    _log.warning('[OPS] 当前停在决战地图 (不在导航图中), 暂离保存进度后重新识别')
    ctx.ctrl.click(*CLICK_RETREAT_BUTTON)
    deadline = time.monotonic() + DECISIVE_EXIT_DIALOG_TIMEOUT
    while not is_confirm_exit(ctx.ctrl.screenshot()):
        if time.monotonic() >= deadline:
            _log.warning('[OPS] 未出现确认退出弹窗, 放弃暂离')
            return False
        time.sleep(0.3)
    ctx.ctrl.click(*CLICK_LEAVE)
    time.sleep(PREP_ESCAPE_WAIT)
    return True


_ESCAPES = (
    ('battle_prep', _escape_battle_prep),
    ('decisive_map', _escape_decisive_map),
)


def _escape_unmapped_page(ctx: GameContext, tried: set[str]) -> str | None:
    """从导航图外的已知页面退出一步, 返回执行的退出方式; 无可用方式返回 ``None``。

    同一次识别中每种退出方式只尝试一次: 退出后仍停在原页面时不反复点击。
    """
    for name, escape in _ESCAPES:
        if name not in tried and escape(ctx):
            return name
    return None


def _sync_ctx_page(ctx: GameContext, name: str) -> None:
    """把识别结果同步到 ``ctx.current_page`` (deprecated 字段, server 上报用)。"""
    try:
        ctx.current_page = PageName(name)
    except ValueError:
        ctx.current_page = None


# ═══════════════════════════════════════════════════════════════════════════════
# 导航函数
# ═══════════════════════════════════════════════════════════════════════════════


def _goto_page(ctx: GameContext, target: str) -> None:
    """从当前页面导航到目标页面。

    采用逐步重规划策略 (Step-by-Step Re-planning):
    1. 识别当前页面, 并用 ``ctx.ui_stack.observe`` 对账
    2. BFS 查找路径
    3. 声明意图 (``ui_stack.push``) 后执行路径的第一步
    4. 循环回到 1，直到到达目标

    这允许处理不确定的导航动作 (如: build -> sidebar | main)。

    Raises
    ------
    NavigationError
        无法识别当前页面、找不到路径或步数超限。
    """
    max_steps = 20
    stack = ctx.ui_stack
    # 候选集:首轮全表扫描(真不知在哪);每步由栈给出
    # {current} + neighbors(current) + {parent} + {target} + neighbors(target),
    # 相比纯邻域机制多纳入 parent, 覆盖回退时序与无入边叶子页 (CHOOSE_SHIP 等)。
    candidates: set[str] | None = None
    prep_escapes = 0

    for step in range(max_steps):
        # 1. 识别 + 对账
        current = identify_current_page(ctx, candidates=candidates)
        # 出征准备页返回后可能落在决战地图, 所以依次尝试, 直到识别成功或无路可退。
        tried: set[str] = set()
        while current is None and prep_escapes < MAX_PREP_ESCAPES:
            escaped = _escape_unmapped_page(ctx, tried)
            if escaped is None:
                break
            tried.add(escaped)
            prep_escapes += 1
            candidates = None
            current = identify_current_page(ctx)
        if current is None:
            raise NavigationError(
                f'无法识别当前页面，导航中止 (目标: {target})',
                screen=ctx.ctrl.screenshot(),
            )
        stack.observe(current)
        _sync_ctx_page(ctx, current)

        # 2. 检查
        if current == target:
            _log.info('[OPS] 已在目标页面: {}', target)
            return

        # 3. 寻路
        path = find_path(current, target)
        if path is None:
            raise NavigationError(
                f"无法找到从 '{current}' 到 '{target}' 的路径",
                screen=ctx.ctrl.screenshot(),
            )

        if not path:  # Should be covered by current == target, but safe check
            _log.info('[OPS] 已在目标页面: {}', target)
            return

        # 4. 执行一步:先声明意图(下一轮识别的 observe 会纠正),
        #    动作失败未到达时, 识别到 parent 会被 pop 回收
        edge = path[0]
        _log.debug(
            '[OPS] 步骤 {} (总限 {}): {} → {} ({})',
            step + 1,
            max_steps,
            edge.source,
            edge.target,
            edge.description,
        )
        stack.push(edge.target)
        edge.action(ctx)
        candidates = stack.candidates(target) or None

    raise NavigationError(
        f'导航步数超限 ({max_steps})，目标: {target}',
        screen=ctx.ctrl.screenshot(),
    )


def goto_page(ctx: GameContext, target: str) -> None:
    """导航到目标页面，失败时自动重试一次。

    首次失败时先用 ``ui_stack.resync`` 全量识别重建栈 (漂移后的栈
    会把真实页面排除在候选外, 直接重试大概率再失败), 再重试导航。
    """
    try:
        _goto_page(ctx, target)
    except NavigationError as e:
        _log.error('[OPS] 导航失败: {}', e)
        resynced = ctx.ui_stack.resync(ctx.ctrl.screenshot())
        _log.info('[OPS] 栈重建 (resync): {}, 执行一次重试', resynced or '识别失败')
        current_page = identify_current_page(ctx)
        _log.info('[OPS] 当前页面: {}, 执行一次重试', current_page)
        _goto_page(ctx, target)
