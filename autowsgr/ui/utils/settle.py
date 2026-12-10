"""等待画面静止。

页面签名往往在切换动画刚开始时就已匹配; 动画期间的点击会被游戏丢弃。
需要紧接着点击的地方先等两张不同的解码帧几乎一致, 再点击。
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING

import cv2


if TYPE_CHECKING:
    import numpy as np

    from autowsgr.emulator import AndroidController


SETTLE_POLL_S = 0.1
"""两次取帧的间隔 (秒)。"""

SETTLED_MEAN_DIFF = 2.0
"""缩到 1/4 的灰度图平均差低于此值视为静止。"""


def frames_match(a: np.ndarray, b: np.ndarray) -> bool:
    """两帧是否几乎一致 (缩到 1/4 的灰度图平均差)。"""
    if a.shape != b.shape:
        return False
    small_a = cv2.cvtColor(cv2.resize(a, None, fx=0.25, fy=0.25), cv2.COLOR_RGB2GRAY)
    small_b = cv2.cvtColor(cv2.resize(b, None, fx=0.25, fy=0.25), cv2.COLOR_RGB2GRAY)
    return float(cv2.absdiff(small_a, small_b).mean()) < SETTLED_MEAN_DIFF


def wait_screen_settled(ctrl: AndroidController, *, max_wait: float) -> np.ndarray:
    """等两张不同的解码帧几乎一致后返回最后一帧, 最多等 *max_wait* 秒。

    控制器不提供帧序号时无法区分重复读取, 退回固定等待 *max_wait* 秒。
    """
    deadline = time.monotonic() + max_wait
    previous = ctrl.capture_frame()
    last_screen = previous.image
    while time.monotonic() < deadline:
        time.sleep(SETTLE_POLL_S)
        frame = ctrl.capture_frame()
        last_screen = frame.image
        if frame.sequence is None or previous.sequence is None:
            continue
        if frame.sequence == previous.sequence:
            continue
        if frames_match(previous.image, frame.image):
            return frame.image
        previous = frame
    return last_screen
