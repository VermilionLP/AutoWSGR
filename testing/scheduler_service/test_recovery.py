"""掉线自动恢复：设备或游戏异常导致的失败先恢复再重试，每轮最多一次。"""

from __future__ import annotations

from typing import TYPE_CHECKING

from autowsgr.scheduler.service.models import AutomationConfig
from testing.scheduler_service.conftest import async_test


if TYPE_CHECKING:
    from testing.scheduler_service.conftest import Harness


def _exercise() -> dict:
    return {'type': 'exercise'}


@async_test
async def test_emulator_disconnect_recovers_then_retries(harness: Harness) -> None:
    """ADB 断开：先重新连接并启动游戏，再按原计划重试。"""
    await harness.activate()
    harness.service.add_task('演习', _exercise())
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(success=False, error='device offline')
    assert harness.gateway.calls.count('recover') == 1
    assert any('正在自动恢复' in m for m in harness.logs('warn'))
    assert any('自动恢复完成' in m for m in harness.logs('info'))
    await harness.advance(5)
    assert harness.gateway.calls.count('start:exercise') == 2, '恢复后照常重试'


@async_test
async def test_game_crash_recovers(harness: Harness) -> None:
    """游戏闪退后重新拉起：GAME_NOT_RUNNING 同样触发恢复。"""
    await harness.activate()
    harness.service.add_task('演习', _exercise())
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(success=False, error='游戏启动超时 (120s)，未检测到任何已知页面')
    assert harness.gateway.calls.count('recover') == 1


@async_test
async def test_emulator_not_started_recovery_failure_still_retries(harness: Harness) -> None:
    """模拟器未启动：恢复失败只记录原因，不打断重试流程。"""
    await harness.activate()
    harness.gateway.recover_error = RuntimeError("device 'emulator-5554' not found")
    harness.service.add_task('演习', _exercise())
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(success=False, error="device 'emulator-5554' not found")
    assert harness.gateway.calls.count('recover') == 1
    assert any('自动恢复失败' in m for m in harness.logs('error'))
    await harness.advance(5)
    assert harness.gateway.calls.count('start:exercise') == 2


@async_test
async def test_recovery_runs_at_most_once_per_round(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('演习', _exercise())
    harness.queue.start_consuming()
    await harness.settle()
    for _ in range(3):
        await harness.finish(success=False, error='device offline')
        await harness.advance(5)
    assert harness.gateway.calls.count('recover') == 1, '同一轮的重试不再重复恢复'


@async_test
async def test_dock_full_does_not_recover(harness: Harness) -> None:
    """船坞满不是设备问题，重连无济于事。"""
    await harness.activate()
    harness.service.add_task('演习', _exercise())
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(success=False, error='dock is full')
    assert 'recover' not in harness.gateway.calls


@async_test
async def test_auto_recover_can_be_disabled(harness: Harness) -> None:
    await harness.activate()
    harness.service.update_automation(AutomationConfig(auto_recover=False))
    harness.service.add_task('演习', _exercise())
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(success=False, error='device offline')
    assert 'recover' not in harness.gateway.calls
