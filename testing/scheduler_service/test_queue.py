"""队列调度器行为。

对应 GUI ``test-scheduler-round-boundary.js`` 与 ``test-scheduler-domain.mjs`` 的
Scheduler 段落；标注“修复”的用例描述与 GUI 有意不同的新语义。
"""

from __future__ import annotations

import math
from typing import TYPE_CHECKING

import pytest

from autowsgr.scheduler.service.gateway import BackendCompletion
from autowsgr.scheduler.service.models import (
    ExpeditionTimerTickEvent,
    ProgressUpdateEvent,
    SchedulerStatus,
    StatusChangeEvent,
    StopCondition,
    TaskPriority,
)
from autowsgr.scheduler.service.queue import SchedulerStopError
from testing.scheduler_service.conftest import async_test, start_error


if TYPE_CHECKING:
    from testing.scheduler_service.conftest import Harness


def _fight_request(times: int = 1, gap: float = 0, nodes: list[str] | None = None) -> dict:
    request: dict = {'type': 'normal_fight', 'plan_id': 'plan.yaml', 'times': times, 'gap': gap}
    if nodes is not None:
        request['plan'] = {'selected_nodes': nodes}
    return request


# ── 单轮拆分与轮次推进 ──────────────────────────────────────────────────────


@async_test
async def test_round_tasks_send_times_one_and_follow_up(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('出征', _fight_request(times=4), times=2)
    assert task.total_times == 4
    harness.queue.start_consuming()
    await harness.settle()
    assert harness.gateway.started[-1]['times'] == 1

    await harness.finish()
    current = harness.queue.current_task
    assert current is not None
    assert current.logical_id == task.logical_id
    assert current.id != task.id
    assert current.remaining_times == 3
    assert harness.gateway.started[-1]['times'] == 1
    assert harness.logical_completions() == []


@async_test
async def test_logical_task_completes_after_last_round(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('出征', _fight_request(times=2))
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()
    await harness.finish()
    completions = harness.logical_completions()
    assert [(c.logical_id, c.success, c.counted_round, c.reason.value) for c in completions] == [
        (task.logical_id, True, True, 'completed')
    ]
    assert len(harness.task_completions()) == 2
    assert harness.queue.status == SchedulerStatus.IDLE
    assert harness.queue.is_completely_idle


@async_test
async def test_decisive_times_ten_reruns_same_request(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('决战', {'type': 'decisive', 'chapter': 6}, times=10)
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()
    current = harness.queue.current_task
    assert current is not None
    assert current.remaining_times == 9
    assert current.logical_id == task.logical_id
    assert harness.gateway.started == [{'type': 'decisive', 'chapter': 6}] * 2
    assert harness.logical_completions() == []


@async_test
async def test_add_task_does_not_start_consuming(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('演习', {'type': 'exercise', 'fleet_id': 1})
    await harness.settle()
    assert harness.gateway.started == []
    assert not harness.queue.is_completely_idle
    harness.queue.start_consuming()
    await harness.settle()
    assert harness.gateway.started == [{'type': 'exercise', 'fleet_id': 1}]


@async_test
async def test_completion_before_start_reply_is_replayed(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.complete_before_reply = BackendCompletion('x', True, None)
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    assert [c.reason.value for c in harness.logical_completions()] == ['completed']
    assert harness.queue.current_task is None


@async_test
async def test_stale_backend_completion_is_ignored(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    harness.gateway.send_completion(BackendCompletion('task_old', True, None))
    await harness.settle()
    assert harness.queue.current_task is not None
    await harness.finish()
    assert harness.queue.is_completely_idle


@async_test
async def test_progress_is_forwarded_for_current_task(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    harness.gateway.progress(1, 1, '演习')
    current = harness.queue.current_task
    events = harness.events_of(ProgressUpdateEvent)
    assert events[-1].task_id == current.id
    assert events[-1].progress.node == '演习'
    assert harness.service.snapshot().progress.current == 1


# ── 优先级与轮询 ────────────────────────────────────────────────────────────


@async_test
async def test_default_runs_rounds_back_to_back(harness: Harness) -> None:
    await harness.activate()
    a = harness.service.add_task('A', {'type': 'decisive'}, times=2)
    harness.service.add_task('B', {'type': 'decisive'}, times=1)
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()
    assert harness.queue.current_task.logical_id == a.logical_id


@async_test
async def test_allow_polling_round_robins_with_peers(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('A', {'type': 'decisive'}, times=2, allow_polling=True)
    b = harness.service.add_task('B', {'type': 'decisive'}, times=1)
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()
    assert harness.queue.current_task.logical_id == b.logical_id


@async_test
async def test_priorities_order_queue(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('日常', {'type': 'exercise'}, priority=TaskPriority.DAILY)
    user = harness.service.add_task('用户', {'type': 'exercise'})
    assert harness.queue.queue[0].id == user.id


@async_test
async def test_move_and_remove(harness: Harness) -> None:
    await harness.activate()
    a = harness.service.add_task('A', {'type': 'exercise'})
    b = harness.service.add_task('B', {'type': 'exercise'})
    assert harness.queue.move_task(1, 0) is True
    assert [t.id for t in harness.queue.queue] == [b.id, a.id]
    assert harness.queue.move_task(0, 5) is False
    assert harness.queue.remove_task(a.id) is True
    assert harness.cancellations() == [(a.logical_id, 'removed')]
    assert harness.queue.remove_task('missing') is False


# ── 重试 ────────────────────────────────────────────────────────────────────


@async_test
async def test_start_failure_waits_five_seconds_and_is_removable(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.start_errors = [start_error()]
    task = harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    waiting = harness.queue.waiting
    assert len(waiting) == 1
    assert waiting[0].reason.value == 'retry'
    assert waiting[0].task.id == task.id, '重试保留物理任务 ID'
    assert waiting[0].ready_at == pytest.approx(harness.clock.time() + 5)
    assert harness.queue.status == SchedulerStatus.IDLE
    assert harness.queue.remove_task(task.id) is True
    assert harness.cancellations() == [(task.logical_id, 'removed')]
    await harness.advance(10)
    assert len(harness.gateway.started) == 1


@async_test
async def test_start_failure_retry_runs_after_delay(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.start_errors = [start_error()]
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    await harness.advance(4.9)
    assert len(harness.gateway.started) == 1
    await harness.advance(0.2)
    assert len(harness.gateway.started) == 2
    assert harness.queue.current_task.retry_count == 1


@async_test
async def test_start_failure_exhausted_ends_whole_logical_task(harness: Harness) -> None:
    """有意保留的不对称：启动失败耗尽重试后整个逻辑任务结束 (即使还有剩余轮次)。"""
    await harness.activate()
    harness.gateway.start_errors = [start_error('设备正由 api:repair 使用')] * 3
    task = harness.service.add_task('出征', _fight_request(times=5))
    harness.queue.start_consuming()
    await harness.settle()
    await harness.advance(5)
    await harness.advance(5)
    assert len(harness.gateway.started) == 3
    completions = harness.logical_completions()
    assert [(c.logical_id, c.success, c.reason.value) for c in completions] == [
        (task.logical_id, False, 'failed')
    ]
    assert completions[0].error == '设备正由 api:repair 使用'
    assert any('重试已耗尽：设备正由 api:repair 使用' in m for m in harness.logs('error'))
    assert harness.queue.queue == ()


@async_test
async def test_execution_failure_exhausted_counts_round_and_continues(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('出征', _fight_request(times=3))
    harness.queue.start_consuming()
    await harness.settle()
    for _ in range(3):
        await harness.finish(success=False, error='战斗异常')
        await harness.advance(5)
    current = harness.queue.current_task
    assert current is not None
    assert current.logical_id == task.logical_id
    assert current.remaining_times == 2, '失败轮计入次数后继续剩余轮次'
    assert harness.logical_completions() == []
    assert any('执行失败，重试已耗尽：战斗异常' in m for m in harness.logs('error'))


@async_test
async def test_execution_failure_on_last_round_fails_logical(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(success=False, error='boom')
    await harness.advance(5)
    await harness.finish(success=False, error='boom')
    await harness.advance(5)
    await harness.finish(success=False, error='boom')
    assert [(c.success, c.reason.value) for c in harness.logical_completions()] == [
        (False, 'failed')
    ]


@pytest.mark.parametrize(
    ('force_retry', 'expected_first'),
    [(True, 'A'), (False, 'B')],
)
@async_test
async def test_retry_insertion_with_polling(
    harness: Harness, force_retry: bool, expected_first: str
) -> None:
    """轮询任务重试时：forceRetry 插到同优先级最前，否则排到末尾。"""
    await harness.activate()
    harness.gateway.start_errors = [start_error()]
    harness.service.add_task('A', {'type': 'exercise'}, allow_polling=True, force_retry=force_retry)
    harness.service.add_task('B', {'type': 'decisive'})
    harness.queue.start_consuming()
    await harness.settle()
    # 与 GUI 一致：安排重试后不立即消费下一个任务。
    assert harness.queue.current_task is None
    assert harness.queue.status == SchedulerStatus.IDLE
    await harness.advance(5)
    assert harness.queue.current_task.name == expected_first
    if force_retry:
        assert any('强制重试' in m for m in harness.logs('warn'))


@async_test
async def test_campaign_out_of_times_is_terminal_without_retry(harness: Harness) -> None:
    """修复：战役次数用尽 (ConditionFlag.BATTLE_TIMES_EXCEED) 直接终止，不重试。"""
    await harness.activate()
    task = harness.service.add_task(
        '战役', {'type': 'campaign', 'campaign_name': '困难航母', 'times': 1}, times=8
    )
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(
        success=False,
        error='一个或多个任务轮次失败',
        result={
            'total_runs': 1,
            'success_runs': 0,
            'details': [{'round': 1, 'success': False, 'flag': 'out of times'}],
        },
    )
    assert len(harness.gateway.started) == 1
    assert harness.queue.waiting == []
    assert [(c.logical_id, c.reason.value) for c in harness.logical_completions()] == [
        (task.logical_id, 'terminal')
    ]
    assert harness.queue.is_completely_idle


# ── 间隔与终点 ──────────────────────────────────────────────────────────────


@async_test
async def test_unlimited_gap_follow_up_waits_and_can_be_removed(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('刷图', _fight_request(gap=30), unlimited=True)
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()
    waiting = harness.queue.waiting
    assert len(waiting) == 1
    assert waiting[0].reason.value == 'gap'
    assert waiting[0].task.id != task.id
    assert waiting[0].task.logical_id == task.logical_id
    assert waiting[0].ready_at == pytest.approx(harness.clock.time() + 30)
    assert any('30 秒后开始下一轮' in m for m in harness.logs())
    assert harness.queue.remove_task(waiting[0].task.id)
    assert harness.cancellations() == [(task.logical_id, 'removed')]
    await harness.advance(60)
    assert len(harness.gateway.started) == 1


@async_test
async def test_gap_follow_up_starts_after_gap(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('刷图', _fight_request(times=2, gap=10))
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()
    await harness.advance(9)
    assert len(harness.gateway.started) == 1
    await harness.advance(1)
    assert len(harness.gateway.started) == 2


@async_test
async def test_uncounted_round_keeps_remaining_and_skips_gap(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('刷图', _fight_request(times=2, gap=10), endpoint_nodes=['C'])
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish(
        result={'total_runs': 1, 'success_runs': 1, 'details': [{'success': True, 'nodes': ['A']}]}
    )
    assert harness.queue.waiting == [], '未计数的轮次不等待 gap'
    current = harness.queue.current_task
    assert current.remaining_times == 2
    assert any('未到达终点节点 C，本轮不计入次数' in m for m in harness.logs())


# ── 停止条件 ────────────────────────────────────────────────────────────────


@async_test
async def test_disabled_stop_condition_makes_no_calls(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task(
        '刷图', _fight_request(), stop_condition=StopCondition(loot_count_ge=-1)
    )
    harness.queue.start_consuming()
    await harness.settle()
    assert 'acquisition' not in harness.gateway.calls


@async_test
async def test_preflight_met_skips_task(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.acquisition = (0, 10)
    task = harness.service.add_task(
        '刷图', _fight_request(times=5), stop_condition=StopCondition(loot_count_ge=0)
    )
    harness.queue.start_consuming()
    await harness.settle()
    assert harness.gateway.started == []
    assert [(c.task_id, c.success) for c in harness.task_completions()] == [(task.id, True)]
    assert [(c.counted_round, c.reason.value) for c in harness.logical_completions()] == [
        (False, 'stop_condition')
    ]
    assert any('启动前已满足停止条件，跳过' in m for m in harness.logs())


@async_test
async def test_preflight_error_is_treated_as_not_met(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.acquisition_error = RuntimeError('设备忙')
    harness.service.add_task(
        '刷图', _fight_request(), stop_condition=StopCondition(loot_count_ge=10)
    )
    harness.queue.start_consuming()
    await harness.settle()
    assert len(harness.gateway.started) == 1


@async_test
async def test_running_stop_condition_stops_round(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.acquisition = (5, 0)
    harness.gateway.drop_counts = (5, 0)
    task = harness.service.add_task(
        '刷图', _fight_request(times=5), stop_condition=StopCondition(loot_count_ge=10)
    )
    harness.queue.start_consuming()
    await harness.settle()
    await harness.advance(3)
    assert 'stop' not in harness.gateway.calls

    harness.gateway.drop_counts = (10, 0)
    await harness.advance(1)
    assert 'stop' in harness.gateway.calls
    assert harness.queue.current_task is None
    assert harness.task_completions() == [], '条件停止的轮次不发 task_completed'
    assert [(c.logical_id, c.reason.value) for c in harness.logical_completions()] == [
        (task.logical_id, 'stop_condition')
    ]
    statuses = [e.status for e in harness.events_of(StatusChangeEvent)]
    assert SchedulerStatus.STOPPING in statuses
    assert harness.queue.status == SchedulerStatus.IDLE


@async_test
async def test_post_round_stop_condition_ends_logical_task(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.acquisition = (0, 0)
    harness.service.add_task(
        '刷图', _fight_request(times=5), stop_condition=StopCondition(ship_count_ge=3)
    )
    harness.queue.start_consuming()
    await harness.settle()
    harness.gateway.drop_counts = (0, 3)
    await harness.finish()
    completions = harness.logical_completions()
    assert [(c.counted_round, c.reason.value) for c in completions] == [(False, 'stop_condition')]
    assert len(harness.gateway.started) == 1


@async_test
async def test_drop_counters_reset_on_local_day_change(harness: Harness) -> None:
    """修复：GUI 的跟踪计数永不清零；后端在本机日期切换时清零。"""
    await harness.activate()
    harness.gateway.acquisition = (40, 100)
    harness.service.add_task(
        '刷图', _fight_request(), stop_condition=StopCondition(loot_count_ge=50)
    )
    harness.queue.start_consuming()
    await harness.settle()
    counters = harness.service.snapshot().drop_counters
    assert (counters.loot_count, counters.ship_count) == (40, 100)

    harness.clock.now = harness.clock.now.replace(hour=23, minute=59)
    await harness.advance(120)
    counters = harness.service.snapshot().drop_counters
    assert counters.date_key == '2026-12-10'
    assert harness.gateway.resets == 1
    assert counters.loot_count in {None, 0}


# ── 远征 ────────────────────────────────────────────────────────────────────


@async_test
async def test_activate_runs_immediate_expedition_check_and_timer(harness: Harness) -> None:
    harness.service.update_automation(
        harness.service.automation_config.model_copy(
            update={'auto_expedition': True, 'expedition_interval_minutes': 15}
        )
    )
    await harness.activate()
    assert harness.gateway.calls == ['expedition'], '启动时只检查远征，不领奖励'
    ticks = harness.events_of(ExpeditionTimerTickEvent)
    assert ticks[0].remaining_seconds == 900
    await harness.advance(1)
    assert harness.events_of(ExpeditionTimerTickEvent)[-1].remaining_seconds == 899
    await harness.advance(899)
    assert harness.gateway.calls.count('expedition') == 2
    assert 'reward' in harness.gateway.calls


@async_test
async def test_expedition_interval_is_clamped(harness: Harness) -> None:
    harness.queue.set_expedition_interval(0.1)
    assert harness.queue.expedition_interval_seconds == 60
    harness.queue.set_expedition_interval(500)
    assert harness.queue.expedition_interval_seconds == 7200
    harness.queue.set_expedition_interval(15.2)
    assert harness.queue.expedition_interval_seconds == pytest.approx(912)
    harness.queue.set_expedition_interval(math.nan)
    assert harness.queue.expedition_interval_seconds == 900


@async_test
async def test_expedition_mid_round_waits_for_round_boundary(harness: Harness) -> None:
    """远征插队但不打断：顺序 normal, normal, expedition, normal；剩余 10 → 9 → 8。"""
    harness.queue.set_auto_expedition(True)
    await harness.activate()
    harness.gateway.calls.clear()
    harness.service.add_task('出征', _fight_request(times=10))
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()
    assert harness.queue.current_task.remaining_times == 9
    harness.queue.trigger_expedition()
    harness.queue.trigger_expedition()
    await harness.settle()
    assert 'stop' not in harness.gateway.calls
    assert harness.queue.current_task.type == 'normal_fight'
    assert [t.type for t in harness.queue.queue] == ['expedition'], '只入队一次'
    await harness.finish()
    assert harness.queue.current_task.remaining_times == 8
    order = [c for c in harness.gateway.calls if c in {'start:normal_fight', 'expedition'}]
    assert order == ['start:normal_fight', 'start:normal_fight', 'expedition', 'start:normal_fight']


@async_test
async def test_post_expedition_repairs_only_without_combat_tasks(harness: Harness) -> None:
    harness.queue.set_auto_expedition(True)
    await harness.activate()
    harness.gateway.calls.clear()
    harness.gateway.damaged = ['胡德', '俾斯麦']
    harness.queue.trigger_expedition()
    await harness.settle()
    assert harness.gateway.calls == [
        'expedition',
        'reward',
        'damaged',
        'repair:胡德',
        'repair:俾斯麦',
    ]
    harness.gateway.calls.clear()
    harness.queue.trigger_expedition()
    await harness.settle()
    assert harness.gateway.calls == ['expedition', 'reward', 'damaged'], '已在浴室的舰船不重复送修'

    harness.gateway.calls.clear()
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.trigger_expedition()
    await harness.settle()
    assert harness.gateway.calls[:2] == ['expedition', 'reward']
    assert 'damaged' not in harness.gateway.calls


@async_test
async def test_auto_expedition_off_ignores_trigger(harness: Harness) -> None:
    await harness.activate()
    harness.queue.trigger_expedition()
    await harness.settle()
    assert harness.gateway.calls == []


# ── 手动停止 ────────────────────────────────────────────────────────────────


@async_test
async def test_manual_stop_requeues_same_task_and_pauses(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('出征', _fight_request(times=3))
    harness.queue.start_consuming()
    await harness.settle()
    await harness.queue.stop_running()
    await harness.settle()
    assert harness.gateway.calls[-2:] == ['stop', 'wait']
    assert harness.queue.current_task is None
    queued = harness.queue.queue
    assert [t.id for t in queued] == [task.id]
    assert queued[0].backend_task_id is None
    assert queued[0].remaining_times == 3
    assert harness.queue.status == SchedulerStatus.IDLE
    assert harness.queue.paused is True
    assert harness.queue.is_completely_idle is False
    assert harness.logical_completions() == []

    harness.queue.start_consuming()
    await harness.settle()
    assert harness.queue.current_task.id == task.id
    assert harness.queue.paused is False


@async_test
async def test_manual_stop_rejected_keeps_running(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.stop_mode = 'reject'
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    with pytest.raises(SchedulerStopError):
        await harness.queue.stop_running()
    assert harness.queue.status == SchedulerStatus.RUNNING
    assert harness.queue.paused is False


@async_test
async def test_manual_stop_timeout_reverts(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.stop_mode = 'timeout'
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    with pytest.raises(SchedulerStopError, match='30 秒内未确认'):
        await harness.queue.stop_running()
    assert harness.queue.status == SchedulerStatus.RUNNING


@async_test
async def test_manual_stop_confirmed_by_completion_message(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    backend_id = harness.queue.current_task.backend_task_id
    harness.gateway.stop_mode = 'timeout'

    async def deliver_then_wait(timeout_seconds: float) -> bool:  # noqa: ARG001
        harness.gateway.running = None
        harness.gateway.send_completion(BackendCompletion(backend_id, False, None))
        await harness.settle()
        return True

    harness.gateway.wait_task_finished = deliver_then_wait  # type: ignore[method-assign]
    await harness.queue.stop_running()
    assert [t.id for t in harness.queue.queue] == [task.id]


@async_test
async def test_manual_stop_race_with_completion_counts_round(harness: Harness) -> None:
    """修复：停止与自然完成竞争且后端已完成时按完成处理，不重跑，并保持暂停。"""
    await harness.activate()
    task = harness.service.add_task('出征', _fight_request(times=3))
    harness.queue.start_consuming()
    await harness.settle()
    harness.gateway.stop_mode = 'completed'
    await harness.queue.stop_running()
    await harness.settle()
    assert len(harness.task_completions()) == 1
    assert harness.task_completions()[0].success is True
    queued = harness.queue.queue
    assert len(queued) == 1
    assert queued[0].id != task.id, '完成的一轮不会被原样重跑'
    assert queued[0].remaining_times == 2
    assert harness.queue.paused is True
    assert harness.queue.current_task is None


@async_test
async def test_manual_stop_race_single_round_completes_logical(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    harness.gateway.stop_mode = 'completed'
    await harness.queue.stop_running()
    await harness.settle()
    assert [(c.logical_id, c.reason.value) for c in harness.logical_completions()] == [
        (task.logical_id, 'completed')
    ]
    assert harness.queue.queue == ()


@async_test
async def test_manual_pause_survives_gap_retry_and_expedition_timers(harness: Harness) -> None:
    """修复：手动暂停后，gap / 重试 / 远征定时器都不得恢复消费，只有 start 能恢复。"""
    harness.queue.set_auto_expedition(True)
    await harness.activate()
    harness.service.add_task('刷图', _fight_request(times=3, gap=10))
    harness.gateway.start_errors = []
    harness.queue.start_consuming()
    await harness.settle()
    await harness.finish()  # 第一轮完成 → gap 等待
    assert len(harness.queue.waiting) == 1
    await harness.queue.stop_running()  # 当前无任务：直接暂停
    assert harness.queue.paused is True

    started = len(harness.gateway.started)
    await harness.advance(10)  # gap 到点
    assert len(harness.gateway.started) == started
    assert len(harness.queue.queue) == 1

    harness.queue.trigger_expedition()
    await harness.settle()
    assert 'expedition' not in harness.gateway.calls[1:], '暂停时远征只入队不执行'
    assert [t.type for t in harness.queue.queue] == ['expedition', 'normal_fight']

    harness.queue.request_consume()  # Cron 入队后的尝试也不恢复
    await harness.settle()
    assert len(harness.gateway.started) == started

    harness.queue.start_consuming()
    await harness.settle()
    assert harness.gateway.calls.count('expedition') == 2
    assert len(harness.gateway.started) == started + 1


@async_test
async def test_manual_pause_survives_retry_timer(harness: Harness) -> None:
    await harness.activate()
    harness.gateway.start_errors = [start_error()]
    harness.service.add_task('演习', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    await harness.queue.stop_running()
    await harness.advance(5)
    assert len(harness.gateway.started) == 1
    assert len(harness.queue.queue) == 1
    harness.queue.start_consuming()
    await harness.settle()
    assert len(harness.gateway.started) == 2


# ── 清空与系统停止 ──────────────────────────────────────────────────────────


@async_test
async def test_clear_queue_cancels_each_logical_task_once(harness: Harness) -> None:
    await harness.activate()
    running = harness.service.add_task('运行', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    a = harness.service.add_task('A', {'type': 'exercise'})
    b = harness.service.add_task('B', _fight_request(times=3))
    harness.queue.clear_queue()
    assert sorted(harness.cancellations()) == sorted(
        [(a.logical_id, 'queue_cleared'), (b.logical_id, 'queue_cleared')]
    )
    assert harness.queue.current_task.logical_id == running.logical_id


@async_test
async def test_deactivate_cancels_everything_with_system_stopped(harness: Harness) -> None:
    await harness.activate()
    running = harness.service.add_task('运行', {'type': 'exercise'})
    harness.queue.start_consuming()
    await harness.settle()
    queued = harness.service.add_task('A', {'type': 'exercise'})
    harness.service.deactivate()
    assert harness.cancellations() == [
        (running.logical_id, 'system_stopped'),
        (queued.logical_id, 'system_stopped'),
    ]
    assert harness.queue.status == SchedulerStatus.NOT_CONNECTED
    harness.queue.start_consuming()
    await harness.settle()
    assert len(harness.gateway.started) == 1


# ── 连续相同失败熔断 (修复: 实机 2026-12-10 弹窗挡住返回键, 7-4 连续失败 279 次) ──


async def _exhaust_round(harness: Harness, error: str) -> None:
    for _ in range(3):
        await harness.finish(success=False, error=error)
        await harness.advance(5)


@async_test
async def test_same_failure_streak_pauses_queue(harness: Harness) -> None:
    await harness.activate()
    task = harness.service.add_task('7-4', _fight_request(times=10))
    harness.queue.start_consuming()
    await harness.settle()
    for shots in (4, 4, 3):  # 截图次数不同仍视为同一原因
        await _exhaust_round(harness, f'等待超时: 决战 -> 主页面, {shots} 次截图后仍未到达')
    assert harness.queue.paused
    assert harness.queue.current_task is None
    assert harness.queue.status == SchedulerStatus.IDLE
    remaining = [t for t in harness.queue.queue if t.logical_id == task.logical_id]
    assert [t.remaining_times for t in remaining] == [7], '剩余轮次保留在队列中'
    assert any('已暂停队列' in m for m in harness.logs('error'))


@async_test
async def test_success_or_different_failure_resets_streak(harness: Harness) -> None:
    await harness.activate()
    harness.service.add_task('7-4', _fight_request(times=10))
    harness.queue.start_consuming()
    await harness.settle()
    await _exhaust_round(harness, '战斗异常')
    await _exhaust_round(harness, '战斗异常')
    await harness.finish(success=True)
    await harness.settle()
    await _exhaust_round(harness, '战斗异常')
    await _exhaust_round(harness, '导航失败')
    await _exhaust_round(harness, '战斗异常')
    assert not harness.queue.paused
    assert harness.queue.current_task is not None
