"""统一错误模型：错误码分类、接口失败字段与 HTTP 错误体。

覆盖验收要求的四类常见故障（ADB 断开、模拟器未启动、游戏闪退、船坞满），
以及系统未启动、设备占用等接口错误。
"""

from __future__ import annotations

import asyncio
import sys
import types

import pytest
from adbutils.errors import AdbError

from autowsgr.infra.error_codes import ErrorCode, classify_error, classify_text
from autowsgr.infra.exceptions import (
    CombatRecognitionTimeoutError,
    ConfigError,
    DockFullError,
    EmulatorConnectionError,
    EmulatorNotFoundError,
    NavigationError,
    NetworkError,
)
from autowsgr.scheduler.service.models import LogicalTaskCompletedEvent, TaskCompletedEvent
from autowsgr.server import main as server_main
from autowsgr.server.errors import ApiHTTPException, api_error, api_error_body, error_fields
from autowsgr.server.routes import scheduler as scheduler_routes
from autowsgr.server.routes import system


@pytest.mark.parametrize(
    ('error', 'code'),
    [
        # 模拟器未启动：adbutils 只给出文本
        (AdbError("device 'emulator-5554' not found"), ErrorCode.EMULATOR_NOT_FOUND),
        (EmulatorConnectionError('未发现已连接的 ADB 设备'), ErrorCode.EMULATOR_DISCONNECTED),
        (EmulatorNotFoundError('MuMu'), ErrorCode.EMULATOR_NOT_FOUND),
        # ADB 断开
        (AdbError('device offline'), ErrorCode.EMULATOR_DISCONNECTED),
        (
            EmulatorConnectionError('未收到 scrcpy dummy byte，连接可能已断开'),
            ErrorCode.EMULATOR_DISCONNECTED,
        ),
        # 游戏闪退后重新拉起失败
        (TimeoutError('游戏启动超时 (120s)，未检测到任何已知页面'), ErrorCode.GAME_NOT_RUNNING),
        (TimeoutError('点击启动画面后超时，未进入游戏'), ErrorCode.GAME_NOT_RUNNING),
        # 船坞满
        (DockFullError('船坞已满'), ErrorCode.DOCK_FULL),
        ('dock is full', ErrorCode.DOCK_FULL),
        ('浴场已满，无法修理 胡德', ErrorCode.BATH_FULL),
        (RuntimeError('系统未启动，请先调用 POST /api/system/start'), ErrorCode.SYSTEM_NOT_STARTED),
        (RuntimeError('设备正由 task:abc 使用'), ErrorCode.DEVICE_BUSY),
        ('已有任务正在运行', ErrorCode.TASK_RUNNING),
        (NetworkError('断线'), ErrorCode.NETWORK),
        (CombatRecognitionTimeoutError(['A'], 3.0), ErrorCode.RECOGNITION_FAILED),
        (NavigationError('主页面', '地图页面'), ErrorCode.NAVIGATION_FAILED),
        (ConfigError('bad'), ErrorCode.CONFIG_INVALID),
        (ValueError('something odd'), ErrorCode.UNKNOWN),
        (None, ErrorCode.UNKNOWN),
    ],
)
def test_classify_error(error: BaseException | str | None, code: ErrorCode) -> None:
    info = classify_error(error)
    assert info.code is code
    assert info.message
    assert info.hint


def test_error_text_keeps_original_detail() -> None:
    info = classify_error(AdbError("device 'emulator-5554' not found"))
    assert info.text == "找不到模拟器（device 'emulator-5554' not found）"
    assert '模拟器' in info.hint


def test_unknown_error_keeps_original_text() -> None:
    info = classify_error(RuntimeError('强化快照会话不可用'))
    assert info.code is ErrorCode.UNKNOWN
    assert info.text == '强化快照会话不可用'


def test_error_fields_are_additive() -> None:
    fields = error_fields(RuntimeError('系统未启动，请先调用 POST /api/system/start'))
    assert fields['success'] is False
    assert fields['code'] == 'SYSTEM_NOT_STARTED'
    assert fields['hint']
    assert fields['error'].startswith('系统还未启动')


def test_api_error_body_keeps_detail_string() -> None:
    exc = api_error(409, RuntimeError('设备正由 task:abc 使用'))
    body = api_error_body(exc)
    assert exc.status_code == 409
    assert isinstance(body['detail'], str), '旧客户端读取的 detail 仍是字符串'
    assert body['code'] == 'DEVICE_BUSY'
    assert body['success'] is False


def test_system_start_failure_returns_code(monkeypatch: pytest.MonkeyPatch) -> None:
    """模拟器未启动时 system/start 返回错误码和中文提示。"""
    scheduler_module = types.ModuleType('autowsgr.scheduler')

    def launch(*, config_path: str) -> object:
        assert config_path == 'usersettings.yaml'
        raise AdbError("device 'emulator-5554' not found")

    scheduler_module.launch = launch  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, 'autowsgr.scheduler', scheduler_module)
    monkeypatch.setattr(server_main, '_ctx', None)

    response = asyncio.run(system.system_start(system.SystemStartRequest()))

    assert response.success is False
    assert response.code == 'EMULATOR_NOT_FOUND'
    assert response.hint
    assert 'emulator-5554' in (response.error or '')


def test_http_error_has_code_and_detail(monkeypatch: pytest.MonkeyPatch) -> None:
    """未启动系统时启动调度：状态码不变 (503)，响应体附带错误码且 detail 仍是字符串。"""
    import json

    monkeypatch.setattr(server_main, '_ctx', None)
    with pytest.raises(ApiHTTPException) as raised:
        asyncio.run(scheduler_routes.scheduler_start())
    response = asyncio.run(server_main._api_http_exception_handler(None, raised.value))  # type: ignore[arg-type]
    assert response.status_code == 503
    body = json.loads(response.body)
    assert isinstance(body['detail'], str)
    assert body['code'] == 'SYSTEM_NOT_STARTED'
    assert body['hint']


def test_scheduler_events_carry_error_code() -> None:
    from autowsgr.scheduler.service.service import _error_fields

    assert _error_fields(True, None) == {'error_code': None, 'error_hint': None}
    assert _error_fields(False, None) == {'error_code': None, 'error_hint': None}
    dock = _error_fields(False, 'dock is full')
    assert dock['error_code'] == 'DOCK_FULL'
    assert dock['error_hint']
    assert (
        _error_fields(False, "device 'emulator-5554' not found")['error_code']
        == 'EMULATOR_NOT_FOUND'
    )
    assert classify_text('') is ErrorCode.UNKNOWN
    for event in (TaskCompletedEvent, LogicalTaskCompletedEvent):
        assert {'error_code', 'error_hint'} <= set(event.model_fields)
