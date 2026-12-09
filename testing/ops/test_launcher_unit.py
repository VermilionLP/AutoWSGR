"""Launcher OCR 路由单元测试（无设备）。"""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from autowsgr.scheduler.launcher import Launcher


def _launcher_with_enhanced_ship_ocr(enabled: bool) -> Launcher:
    launcher = Launcher()
    launcher.set_config(
        SimpleNamespace(
            ocr=SimpleNamespace(enhanced_ship_ocr=enabled),
        ),
    )
    return launcher


def test_create_ship_ocr_disabled_uses_default_easyocr():
    launcher = _launcher_with_enhanced_ship_ocr(False)

    with patch('autowsgr.scheduler.launcher.OCREngine.create') as create:
        assert launcher.create_ship_ocr() is None

    create.assert_not_called()


def test_create_ship_ocr_enabled_uses_fastocr():
    launcher = _launcher_with_enhanced_ship_ocr(True)
    fastocr = MagicMock()

    with patch(
        'autowsgr.scheduler.launcher.OCREngine.create',
        return_value=fastocr,
    ) as create:
        assert launcher.create_ship_ocr() is fastocr

    create.assert_called_once_with(engine='fastocr', gpu=False)


def test_launch_loads_ocr_while_connecting():
    """OCR 引擎在连接设备的同时加载, 两者都完成后才构造上下文。"""
    import threading

    launcher = Launcher()
    ocr_started = threading.Event()
    order: list[str] = []

    def create_ocr() -> MagicMock:
        ocr_started.set()
        order.append('ocr')
        launcher._ocr = MagicMock()
        return launcher._ocr

    def connect() -> None:
        assert ocr_started.wait(5), 'OCR 应在连接设备前开始加载'
        order.append('connect')

    with (
        patch.object(launcher, 'load_config'),
        patch.object(launcher, 'create_ocr', side_effect=create_ocr),
        patch.object(launcher, 'connect', side_effect=connect),
        patch.object(launcher, 'build_context', return_value=MagicMock()) as build,
    ):
        launcher.launch(ensure_game=False)

    assert sorted(order) == ['connect', 'ocr']
    build.assert_called_once()


def test_launch_reports_connect_failure_without_waiting_for_ocr():
    """连接失败立即抛出, 不等后台 OCR 加载完。"""
    import threading

    import pytest

    launcher = Launcher()
    release = threading.Event()

    def slow_ocr() -> None:
        release.wait(5)

    with (
        patch.object(launcher, 'load_config'),
        patch.object(launcher, 'create_ocr', side_effect=slow_ocr),
        patch.object(launcher, 'connect', side_effect=ConnectionError('no device')),
        pytest.raises(ConnectionError),
    ):
        launcher.launch(ensure_game=False)
    assert not release.is_set()
    release.set()
