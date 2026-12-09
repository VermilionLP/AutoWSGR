"""错误码 — 把异常和底层报错文本归类为面向用户的错误码、中文说明与下一步建议。

供 HTTP 接口 (``autowsgr.server.errors``) 与后端调度器事件共用；不依赖 server 层。
分类优先按异常类型（``autowsgr.infra.exceptions`` 层级），其次按底层库的报错文本
（adbutils、设备租约和部分路由只抛出 ``RuntimeError`` / 字符串）。
"""

from __future__ import annotations

import re
from enum import StrEnum

from pydantic import BaseModel, Field

from autowsgr.infra.exceptions import (
    CombatRecognitionTimeoutError,
    ConfigError,
    DockFullError,
    EmulatorConnectionError,
    EmulatorNotFoundError,
    NetworkError,
    UIError,
    VisionError,
)


class ErrorCode(StrEnum):
    """面向用户的错误分类。"""

    SYSTEM_NOT_STARTED = 'SYSTEM_NOT_STARTED'
    EMULATOR_NOT_FOUND = 'EMULATOR_NOT_FOUND'
    EMULATOR_DISCONNECTED = 'EMULATOR_DISCONNECTED'
    GAME_NOT_RUNNING = 'GAME_NOT_RUNNING'
    DEVICE_BUSY = 'DEVICE_BUSY'
    TASK_RUNNING = 'TASK_RUNNING'
    DOCK_FULL = 'DOCK_FULL'
    BATH_FULL = 'BATH_FULL'
    NETWORK = 'NETWORK'
    RECOGNITION_FAILED = 'RECOGNITION_FAILED'
    NAVIGATION_FAILED = 'NAVIGATION_FAILED'
    CONFIG_INVALID = 'CONFIG_INVALID'
    UNKNOWN = 'UNKNOWN'


class ErrorInfo(BaseModel):
    """一条已分类的错误。"""

    code: ErrorCode
    message: str = Field(description='面向用户的中文说明')
    hint: str = Field(description='下一步该做什么')
    detail: str = Field(default='', description='底层原始报错文本')

    @property
    def text(self) -> str:
        """说明 + 原文（原文与说明不同时附上，便于排查）。

        无法分类的错误保留原文不加前缀：业务层自己的中文报错本身就是最好的说明。
        """
        if self.code is ErrorCode.UNKNOWN and self.detail:
            return self.detail
        if self.detail and self.detail not in self.message:
            return f'{self.message}（{self.detail}）'
        return self.message


_MESSAGES: dict[ErrorCode, tuple[str, str]] = {
    ErrorCode.SYSTEM_NOT_STARTED: (
        '系统还未启动（模拟器未连接）',
        '确认模拟器已经打开，然后点击「重新连接」。',
    ),
    ErrorCode.EMULATOR_NOT_FOUND: (
        '找不到模拟器',
        '请先打开模拟器；如果已经打开，到设置页检查模拟器类型和 ADB 地址是否正确。',
    ),
    ErrorCode.EMULATOR_DISCONNECTED: (
        '与模拟器的连接已断开',
        '检查模拟器是否被关闭或卡死，恢复后点击「重新连接」。',
    ),
    ErrorCode.GAME_NOT_RUNNING: (
        '游戏没有正常启动',
        '在模拟器里手动打开游戏并进入主界面，然后点击「重新连接」。',
    ),
    ErrorCode.DEVICE_BUSY: (
        '设备正在执行其他操作',
        '等当前任务或操作结束后再试。',
    ),
    ErrorCode.TASK_RUNNING: (
        '已有任务正在运行',
        '等当前任务结束，或先停止当前任务。',
    ),
    ErrorCode.DOCK_FULL: (
        '船坞已满',
        '在游戏里清理船坞，或在设置页开启自动解装。',
    ),
    ErrorCode.BATH_FULL: (
        '浴场已满',
        '等浴场有空位后再修理，或改用快速修理。',
    ),
    ErrorCode.NETWORK: (
        '游戏网络异常',
        '检查网络连接；如果游戏停在重连界面，重启游戏后再试。',
    ),
    ErrorCode.RECOGNITION_FAILED: (
        '画面识别失败',
        '确认游戏画面没有被弹窗遮挡；反复出现时请导出诊断包反馈。',
    ),
    ErrorCode.NAVIGATION_FAILED: (
        '游戏界面跳转失败',
        '游戏可能停在未知界面，手动回到主界面后再试。',
    ),
    ErrorCode.CONFIG_INVALID: (
        '配置无效',
        '检查设置页中的配置项后重新保存。',
    ),
    ErrorCode.UNKNOWN: (
        '发生了未知错误',
        '请导出诊断包并反馈。',
    ),
}

# 底层库只给出文本时的匹配规则，按顺序取第一条命中。
_TEXT_RULES: list[tuple[re.Pattern[str], ErrorCode]] = [
    (re.compile(r'系统未启动'), ErrorCode.SYSTEM_NOT_STARTED),
    (re.compile(r'已有任务正在运行'), ErrorCode.TASK_RUNNING),
    (
        re.compile(
            r'device\s+\S+\s+not found|no devices/emulators found|未发现已连接的 ADB 设备',
            re.IGNORECASE,
        ),
        ErrorCode.EMULATOR_NOT_FOUND,
    ),
    (
        re.compile(
            r'device offline|device unauthorized|connection (refused|reset|closed)|'
            r'设备未连接|连接可能已断开|scrcpy[\s\S]*未连接|无法连接 scrcpy',
            re.IGNORECASE,
        ),
        ErrorCode.EMULATOR_DISCONNECTED,
    ),
    (re.compile(r'游戏启动超时|未进入游戏'), ErrorCode.GAME_NOT_RUNNING),
    (re.compile(r'dock is full|船坞已满'), ErrorCode.DOCK_FULL),
    (re.compile(r'浴场已满'), ErrorCode.BATH_FULL),
    (
        re.compile(r'设备正由 .+ 使用|设备正在执行|device is busy', re.IGNORECASE),
        ErrorCode.DEVICE_BUSY,
    ),
]


# 异常类型 → 错误码，按顺序取第一条 isinstance 命中（子类写在父类之前）。
# adbutils 的“找不到设备”和“连接断开”是同一个异常类型，只能靠文本区分，交给文本规则。
_EXCEPTION_RULES: list[tuple[type[BaseException] | tuple[type[BaseException], ...], ErrorCode]] = [
    (EmulatorNotFoundError, ErrorCode.EMULATOR_NOT_FOUND),
    (EmulatorConnectionError, ErrorCode.EMULATOR_DISCONNECTED),
    (DockFullError, ErrorCode.DOCK_FULL),
    (NetworkError, ErrorCode.NETWORK),
    ((VisionError, CombatRecognitionTimeoutError), ErrorCode.RECOGNITION_FAILED),
    (UIError, ErrorCode.NAVIGATION_FAILED),
    (ConfigError, ErrorCode.CONFIG_INVALID),
]


def _code_for_exception(exc: BaseException) -> ErrorCode | None:
    for types, code in _EXCEPTION_RULES:
        if isinstance(exc, types):
            return code
    return None


def classify_text(text: str | None) -> ErrorCode:
    """按底层报错文本分类；无法识别时返回 UNKNOWN。"""
    if not text:
        return ErrorCode.UNKNOWN
    for pattern, code in _TEXT_RULES:
        if pattern.search(text):
            return code
    return ErrorCode.UNKNOWN


def classify_error(error: BaseException | str | None) -> ErrorInfo:
    """把异常或报错文本归类为 ErrorInfo。"""
    detail = str(error) if error is not None else ''
    code = _code_for_exception(error) if isinstance(error, BaseException) else None
    if code is None:
        code = classify_text(detail)
    message, hint = _MESSAGES[code]
    return ErrorInfo(code=code, message=message, hint=hint, detail=detail)
