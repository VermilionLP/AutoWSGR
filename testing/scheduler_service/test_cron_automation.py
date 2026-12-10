"""Cron 触发与自动任务协调。

对应 GUI ``test-scheduler-domain.mjs`` 的 Cron、SchedulerBinder 与生命周期段落。
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

import pytest

from autowsgr.scheduler.service.models import (
    AutomationConfig,
    NormalFightAutomationTask,
    PrebuiltTask,
    StopCondition,
)
from testing.scheduler_service.conftest import async_test, start_error


if TYPE_CHECKING:
    from testing.scheduler_service.conftest import Harness


def _configure(harness: Harness, **kwargs: Any) -> None:
    harness.service.update_automation(AutomationConfig(**kwargs))


def _normal_fight_task(name: str = '8-5.yaml', **kwargs: Any) -> NormalFightAutomationTask:
    defaults: dict[str, Any] = {
        'name': f'自动出征·{name}',
        'plan_name': name,
        'source': 'user',
        'request': {'type': 'normal_fight', 'plan_id': f'/tmp/{name}', 'times': 1, 'gap': 0},
    }
    defaults.update(kwargs)
    return NormalFightAutomationTask(**defaults)


def _decisive_task() -> PrebuiltTask:
    return PrebuiltTask(
        name='自动决战·系统预设',
        request={'type': 'decisive', 'chapter': 6, 'decisive_rounds': 1},
    )


def _loot_task() -> PrebuiltTask:
    return PrebuiltTask(
        name='自动刷胖次·9-2',
        request={
            'type': 'normal_fight',
            'plan_id': '/tmp/runtime/9-2.yaml',
            'times': 1,
            'plan': {'selected_nodes': ['A', '0'], 'fleet_id': 3},
        },
        gap=4,
    )


def _campaign_result(success: bool, flag: str | None = None) -> dict[str, Any]:
    detail: dict[str, Any] = {'round': 1, 'success': success}
    if flag:
        detail['flag'] = flag
    return {'total_runs': 1, 'success_runs': 1 if success else 0, 'details': [detail]}


def _state(harness: Harness) -> dict[str, Any]:
    return json.loads(harness.store_path.read_text(encoding='utf-8'))


# ── 触发参数 ────────────────────────────────────────────────────────────────


@async_test
async def test_all_triggers_fire_on_start_with_right_arguments(harness: Harness) -> None:
    _configure(
        harness,
        auto_exercise=True,
        exercise_fleet_id=3,
        auto_battle=True,
        battle_type='困难航母',
        auto_decisive=True,
        decisive_task=_decisive_task(),
        auto_loot=True,
        loot_task=_loot_task(),
        loot_stop_count=23,
    )
    await harness.activate()
    queue = [harness.queue.current_task, *harness.queue.queue]
    shapes = [(t.name, t.type, t.request, t.priority, t.total_times) for t in queue]
    assert shapes[0] == ('自动演习', 'exercise', {'type': 'exercise', 'fleet_id': 3}, 20, 1)
    assert shapes[1] == (
        '自动战役·困难航母',
        'campaign',
        {'type': 'campaign', 'campaign_name': '困难航母', 'times': 1},
        20,
        8,
    )
    assert shapes[2] == (
        '自动决战·系统预设',
        'decisive',
        {'type': 'decisive', 'chapter': 6, 'decisive_rounds': 1},
        20,
        1,
    )
    loot = queue[3]
    assert loot.name == '自动刷胖次·9-2'
    assert loot.total_times == 99
    assert loot.request['gap'] == 4
    assert loot.request['times'] == 1
    assert loot.request['plan'] == {'selected_nodes': ['A', '0'], 'fleet_id': 3}
    assert loot.stop_condition == StopCondition(loot_count_ge=23)
    assert loot.stop_condition.ship_count_ge is None


# ── 演习 ────────────────────────────────────────────────────────────────────


@async_test
async def test_exercise_slots_and_persistence(harness: Harness) -> None:
    _configure(harness, auto_exercise=True)
    await harness.activate()
    assert harness.queue.current_task.name == '自动演习'
    await harness.finish()
    assert harness.service.cron.last_exercise_run is not None
    assert _state(harness)['cron']['last_exercise_run'].startswith('2026-12-09T10:00')

    await harness.advance(60 * 60)  # 11:00，仍在 0 点时段
    assert len(harness.gateway.started) == 1
    await harness.advance(60 * 60)  # 12:00 新时段
    assert len(harness.gateway.started) == 2


@async_test
async def test_exercise_failure_refires_next_tick(harness: Harness) -> None:
    _configure(harness, auto_exercise=True)
    await harness.activate()
    for _ in range(3):
        await harness.finish(success=False)
        await harness.advance(5)
    assert harness.service.cron.exercise_pending is False
    await harness.advance(60)
    assert len(harness.gateway.started) == 4


@async_test
async def test_pending_task_does_not_reenqueue_across_slot_or_day(harness: Harness) -> None:
    _configure(
        harness,
        auto_exercise=True,
        auto_battle=True,
        auto_decisive=True,
        decisive_task=_decisive_task(),
        auto_loot=True,
        loot_task=_loot_task(),
    )
    harness.clock.now = harness.clock.now.replace(hour=11, minute=59)
    await harness.activate()
    before = len(harness.queue.queue) + 1
    await harness.advance(60 * 60 * 13)  # 跨 12 点、18 点与次日 0 点
    assert len(harness.queue.queue) + 1 == before


# ── 战役 ────────────────────────────────────────────────────────────────────


@async_test
async def test_campaign_quota_counts_success_and_refires_on_partial_progress(
    harness: Harness,
) -> None:
    _configure(harness, auto_battle=True, battle_type='困难航母')
    harness.service.campaign_quota.mark_completed('困难航母', 8)
    harness.service.campaign_quota.mark_completed('困难航母', 8)
    await harness.activate()
    task = harness.queue.current_task
    assert task.total_times == 6, '只入队剩余额度'

    await harness.finish(result=_campaign_result(True))  # D/C 也算结算
    assert harness.service.campaign_quota.remaining('困难航母', 8) == 5
    for _ in range(3):
        await harness.finish(success=False, result=_campaign_result(False))
        await harness.advance(5)
    # 失败轮计数后继续；剩余 4 轮里全部失败 → 部分进展 → 清 pending
    for _ in range(4):
        for _ in range(3):
            if harness.queue.current_task is None:
                break
            await harness.finish(success=False, result=_campaign_result(False))
            await harness.advance(5)
    assert harness.service.campaign_quota.remaining('困难航母', 8) == 5
    assert harness.service.cron.battle_pending is False
    assert harness.service.cron.last_battle_run == ''
    await harness.advance(60)
    assert harness.queue.current_task.total_times == 5, '补跑剩余次数'


@async_test
async def test_campaign_out_of_times_marks_handled_without_counting(harness: Harness) -> None:
    _configure(harness, auto_battle=True, battle_type='困难航母')
    await harness.activate()
    await harness.finish(success=False, result=_campaign_result(False, 'out of times'))
    assert harness.service.campaign_quota.remaining('困难航母', 8) == 8
    assert harness.service.cron.last_battle_run == '2026-12-09'
    assert len(harness.gateway.started) == 1, '次数用尽不重试'
    await harness.advance(120)
    assert len(harness.gateway.started) == 1


@async_test
async def test_campaign_no_progress_failure_marks_handled(harness: Harness) -> None:
    _configure(harness, auto_battle=True, battle_type='困难航母')
    harness.service.campaign_quota.mark_completed('困难航母', 8)
    for _ in range(6):
        harness.service.campaign_quota.mark_completed('困难航母', 8)
    await harness.activate()
    assert harness.queue.current_task.total_times == 1
    for _ in range(3):
        await harness.finish(success=False, result=_campaign_result(False))
        await harness.advance(5)
    assert harness.service.cron.last_battle_run == '2026-12-09'


@async_test
async def test_campaign_completed_quota_marks_handled_and_skips_next_day_only(
    harness: Harness,
) -> None:
    _configure(harness, auto_battle=True, battle_type='困难航母')
    for _ in range(8):
        harness.service.campaign_quota.mark_completed('困难航母', 8)
    await harness.activate()
    assert harness.gateway.started == []
    assert harness.service.cron.last_battle_run == '2026-12-09'
    harness.clock.now = harness.clock.now.replace(hour=23, minute=59, second=30)
    await harness.advance(60)
    assert harness.queue.current_task.total_times == 8, '次日额度重置后重新触发'


# ── 常规出击 ────────────────────────────────────────────────────────────────


@async_test
async def test_normal_fight_respects_idle_quota_and_counted_round(harness: Harness) -> None:
    _configure(
        harness,
        auto_normal_fight=True,
        normal_fight_tasks=[_normal_fight_task(times=2), _normal_fight_task(times=2)],
    )
    harness.service.add_task('用户任务', {'type': 'exercise'})
    await harness.activate()
    assert harness.gateway.started == [], '队列非空时不触发'
    harness.queue.clear_queue()
    await harness.advance(60)
    task = harness.queue.current_task
    assert task.name == '自动出征·8-5.yaml'
    assert len(harness.queue.queue) == 0, '重复配置只入队一次'
    assert task.request['times'] == 1
    await harness.finish()
    key = '["user:8-5.yaml",null,null]'
    assert harness.service.normal_fight_quota.remaining(key, 2) == 1
    await harness.advance(60)
    await harness.finish()
    assert harness.service.normal_fight_quota.remaining(key, 2) == 0
    await harness.advance(120)
    assert len(harness.gateway.started) == 2, '额度用尽后不再触发'


@async_test
async def test_normal_fight_uncounted_round_does_not_consume_quota(harness: Harness) -> None:
    _configure(
        harness,
        auto_normal_fight=True,
        normal_fight_tasks=[_normal_fight_task(endpoint_nodes=['C'])],
    )
    await harness.activate()
    await harness.finish(
        result={'total_runs': 1, 'success_runs': 1, 'details': [{'success': True, 'nodes': ['A']}]}
    )
    await harness.finish(
        result={
            'total_runs': 1,
            'success_runs': 1,
            'details': [{'success': True, 'nodes': ['A', 'C']}],
        }
    )
    key = '["user:8-5.yaml",null,null]'
    assert harness.service.normal_fight_quota.snapshot()[1] == {key: 1}


@async_test
async def test_normal_fight_failures_leave_quota_and_refire(harness: Harness) -> None:
    _configure(harness, auto_normal_fight=True, normal_fight_tasks=[_normal_fight_task()])
    harness.gateway.start_errors = [start_error()] * 3
    await harness.activate()
    await harness.advance(5)
    await harness.advance(5)
    assert harness.service.normal_fight_quota.snapshot()[1] == {}
    assert harness.service.cron.normal_fight_pending is False
    await harness.advance(60)
    assert len(harness.gateway.started) == 4

    await harness.finish(success=False)
    await harness.advance(5)
    await harness.finish(success=False)
    await harness.advance(5)
    await harness.finish(success=False)
    assert harness.service.normal_fight_quota.snapshot()[1] == {}
    await harness.advance(60)
    assert len(harness.gateway.started) == 7, '逻辑任务失败后下一个 tick 重新触发'


@async_test
async def test_normal_fight_cancel_reasons(harness: Harness) -> None:
    _configure(harness, auto_normal_fight=True, normal_fight_tasks=[_normal_fight_task()])
    harness.gateway.start_errors = [start_error()]
    await harness.activate()
    assert harness.service.cron.normal_fight_pending is True
    harness.queue.clear_queue()  # 等待重试中 → queue_cleared → handled
    assert harness.service.cron.normal_fight_pending is False

    await harness.advance(60)
    assert harness.service.cron.normal_fight_pending is True
    harness.service.deactivate()
    assert harness.service.cron.normal_fight_pending is False


@async_test
async def test_normal_fight_empty_list_never_fires(harness: Harness) -> None:
    _configure(harness, auto_normal_fight=True)
    await harness.activate()
    await harness.advance(120)
    assert harness.gateway.started == []
    assert harness.service.cron.normal_fight_pending is False


@async_test
async def test_clear_queue_keeps_running_normal_fight_pending(harness: Harness) -> None:
    _configure(
        harness,
        auto_normal_fight=True,
        normal_fight_tasks=[_normal_fight_task('a.yaml'), _normal_fight_task('b.yaml')],
    )
    await harness.activate()
    harness.queue.clear_queue()
    assert harness.service.cron.normal_fight_pending is True
    await harness.advance(60)
    assert len(harness.gateway.started) == 1, '运行中任务未结束前不重新加载'
    await harness.finish()
    assert harness.service.cron.normal_fight_pending is False


# ── 决战 ────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize('result', ['chapter_clear', 'leave'])
@async_test
async def test_decisive_handled_on_chapter_clear_or_leave(harness: Harness, result: str) -> None:
    _configure(harness, auto_decisive=True, decisive_task=_decisive_task())
    await harness.activate()
    await harness.finish(
        result={'total_runs': 1, 'success_runs': 1, 'details': [{'result': result}]},
    )
    assert harness.service.cron.last_decisive_run == '2026-12-09'
    assert _state(harness)['cron']['last_decisive_run'] == '2026-12-09'
    await harness.advance(120)
    assert len(harness.gateway.started) == 1


@async_test
async def test_decisive_failure_refires_next_tick(harness: Harness) -> None:
    """修复：GUI 在决战失败时也标记“今日已处理”；后端改为下一个 tick 重新触发。"""
    _configure(harness, auto_decisive=True, decisive_task=_decisive_task())
    await harness.activate()
    for _ in range(3):
        await harness.finish(
            success=False,
            result={'total_runs': 1, 'success_runs': 0, 'details': [{'result': 'error'}]},
        )
        await harness.advance(5)
    assert harness.service.cron.last_decisive_run == ''
    assert harness.service.cron.decisive_pending is False
    await harness.advance(60)
    assert len(harness.gateway.started) == 4


@async_test
async def test_decisive_cancel_reasons_and_missing_request(harness: Harness) -> None:
    _configure(harness, auto_decisive=True)
    await harness.activate()
    assert harness.gateway.started == []
    assert harness.service.cron.decisive_pending is False, '缺少请求时清除 pending'

    _configure(harness, auto_decisive=True, decisive_task=_decisive_task())
    harness.service.add_task('占位', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    await harness.advance(60)
    assert harness.service.cron.decisive_pending is True
    harness.queue.clear_queue()
    assert harness.service.cron.last_decisive_run == '2026-12-09'


@async_test
async def test_decisive_system_stopped_clears_pending(harness: Harness) -> None:
    _configure(harness, auto_decisive=True, decisive_task=_decisive_task())
    await harness.activate()
    harness.service.deactivate()
    assert harness.service.cron.decisive_pending is False
    assert harness.service.cron.last_decisive_run == ''
    await harness.activate()
    assert len(harness.gateway.started) == 2, '重新启动后重新触发'


# ── 刷胖次 ──────────────────────────────────────────────────────────────────


@async_test
async def test_loot_stop_condition_end_marks_handled(harness: Harness) -> None:
    _configure(harness, auto_loot=True, loot_task=_loot_task(), loot_stop_count=23)
    harness.gateway.acquisition = (20, 0)
    await harness.activate()
    harness.gateway.drop_counts = (23, 0)
    await harness.finish()
    assert harness.service.cron.last_loot_run == '2026-12-09'


@async_test
async def test_loot_failure_refires_next_tick(harness: Harness) -> None:
    """修复：GUI 在刷胖次失败时也标记“今日已处理”；后端改为下一个 tick 重新触发。"""
    _configure(
        harness,
        auto_loot=True,
        loot_task=_loot_task().model_copy(update={'request': {'type': 'decisive'}}),
    )
    harness.gateway.start_errors = [start_error()] * 3
    await harness.activate()
    await harness.advance(5)
    await harness.advance(5)
    assert harness.service.cron.last_loot_run == ''
    assert harness.service.cron.loot_pending is False
    await harness.advance(60)
    assert len(harness.gateway.started) == 4


@async_test
async def test_loot_cancel_by_user_marks_handled(harness: Harness) -> None:
    _configure(harness, auto_loot=True, loot_task=_loot_task())
    harness.service.add_task('占位', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    await harness.activate()
    harness.queue.clear_queue()
    assert harness.service.cron.last_loot_run == '2026-12-09'


# ── 暂停与重启 ──────────────────────────────────────────────────────────────


@async_test
async def test_cron_enqueue_does_not_resume_manual_pause(harness: Harness) -> None:
    """修复：手动暂停后 Cron 入队不会恢复消费。"""
    await harness.activate()
    await harness.service.queue.stop_running()
    _configure(harness, auto_exercise=True)
    await harness.advance(60)
    assert [t.name for t in harness.queue.queue] == ['自动演习']
    assert harness.gateway.started == []
    harness.queue.start_consuming()
    await harness.settle()
    assert len(harness.gateway.started) == 1


@async_test
async def test_manual_pause_blocks_normal_fight_idle_trigger(harness: Harness) -> None:
    _configure(harness, auto_normal_fight=True, normal_fight_tasks=[_normal_fight_task()])
    harness.service.update_automation(harness.service.automation_config)
    await harness.service.queue.activate()
    await harness.service.queue.stop_running()
    harness.service.cron.start()
    await harness.settle()
    assert harness.queue.queue == ()
    assert harness.service.cron.normal_fight_pending is False


@async_test
async def test_restart_only_normal_fight_refires(harness: Harness) -> None:
    config = {
        'auto_exercise': True,
        'auto_battle': True,
        'auto_decisive': True,
        'decisive_task': _decisive_task(),
        'auto_loot': True,
        'loot_task': _loot_task(),
        'auto_normal_fight': True,
        'normal_fight_tasks': [_normal_fight_task(times=5)],
    }
    _configure(harness, **config)
    harness.gateway.acquisition = (0, 0)
    await harness.activate()
    # 依次完成演习、战役 (次数用尽)、决战、刷胖次 (达到停止条件)
    await harness.finish()
    await harness.finish(success=False, result=_campaign_result(False, 'out of times'))
    await harness.finish(
        result={'total_runs': 1, 'success_runs': 1, 'details': [{'result': 'chapter_clear'}]}
    )
    harness.gateway.drop_counts = (50, 0)
    await harness.finish()
    await harness.advance(60)
    assert harness.queue.current_task.name == '自动出征·8-5.yaml'
    await harness.finish()

    restarted = harness.restart()
    _configure(restarted, **config)
    await restarted.activate()
    assert [t.name for t in [restarted.queue.current_task, *restarted.queue.queue]] == [
        '自动出征·8-5.yaml'
    ]


@async_test
async def test_cron_keeps_ticking_every_sixty_seconds(harness: Harness) -> None:
    _configure(harness, auto_normal_fight=True, normal_fight_tasks=[_normal_fight_task(times=3)])
    await harness.activate()
    await harness.finish()
    await harness.advance(59)
    assert len(harness.gateway.started) == 1
    await harness.advance(1)
    assert len(harness.gateway.started) == 2
    await harness.finish()
    await harness.advance(60)
    assert len(harness.gateway.started) == 3
