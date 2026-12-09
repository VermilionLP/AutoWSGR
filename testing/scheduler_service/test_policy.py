"""纯规则：单轮拆分、优先级插入、后续轮次、终点计数、不可重试判定、额度键。

对应 GUI ``test-scheduler-domain.mjs`` 的 normalizeRoundTask / policy / endpoint 段落。
"""

from __future__ import annotations

import math

import pytest

from autowsgr.scheduler.service.models import MAX_RETRIES, StopCondition
from autowsgr.scheduler.service.policy import (
    CAMPAIGN_OUT_OF_TIMES,
    SchedulerTask,
    build_follow_up,
    create_task,
    find_insertion_index,
    get_endpoint_nodes,
    get_non_retryable_result,
    normal_fight_daily_limit,
    normal_fight_task_key,
    result_meets_requirement,
    should_count_round,
    stop_condition_met,
)
from autowsgr.server.serializers import convert_combat_result
from autowsgr.types import ConditionFlag


def _task(task_id: str, priority: int, sort_key: float | None = None) -> SchedulerTask:
    return create_task(
        task_id,
        name=task_id,
        task_type='exercise',
        request={'type': 'exercise'},
        priority=priority,
        sort_key=sort_key,
    )


def _fight(**kwargs: object) -> SchedulerTask:
    request = {
        'type': 'normal_fight',
        'plan': {'selected_nodes': kwargs.pop('selected', ['A', 'B', '0'])},
        'times': 1,
    }
    return create_task(
        'sched_1',
        name='fight',
        task_type='normal_fight',
        request=request,
        priority=10,
        **kwargs,  # type: ignore[arg-type]
    )


# ── normalizeRoundTask ──────────────────────────────────────────────────────


@pytest.mark.parametrize('task_type', ['normal_fight', 'event_fight', 'campaign'])
def test_legacy_request_times_wins_and_request_runs_one_round(task_type: str) -> None:
    request = {'type': task_type, 'times': 4}
    task = create_task(
        'sched_1', name='t', task_type=task_type, request=request, priority=10, times=2
    )
    assert task.total_times == 4
    assert task.remaining_times == 4
    assert task.request['times'] == 1
    assert request['times'] == 4, '原始请求不能被修改'


def test_scheduler_times_wins_when_larger() -> None:
    task = create_task(
        'sched_1',
        name='t',
        task_type='normal_fight',
        request={'type': 'normal_fight', 'times': 2},
        priority=10,
        times=5,
    )
    assert task.total_times == 5
    assert task.request['times'] == 1


def test_infinite_times_is_unlimited_and_nan_becomes_one() -> None:
    unlimited = create_task(
        's1',
        name='t',
        task_type='normal_fight',
        request={'type': 'normal_fight'},
        priority=10,
        times=math.inf,
    )
    assert unlimited.unlimited is True
    assert unlimited.remaining_times == unlimited.total_times == 1

    nan = create_task(
        's2',
        name='t',
        task_type='normal_fight',
        request={'type': 'normal_fight', 'times': math.nan},
        priority=10,
        times=math.nan,
    )
    assert nan.unlimited is False
    assert nan.total_times == 1


def test_exercise_and_decisive_requests_are_not_split() -> None:
    decisive = create_task(
        's1',
        name='d',
        task_type='decisive',
        request={'type': 'decisive', 'decisive_rounds': 3},
        priority=10,
        times=10,
    )
    assert decisive.total_times == 10
    assert decisive.request == {'type': 'decisive', 'decisive_rounds': 3}


def test_max_retries_and_logical_id() -> None:
    task = _task('sched_7', 10)
    assert task.max_retries == MAX_RETRIES == 2
    assert task.retry_count == 0
    assert task.logical_id == 'sched_7'


# ── 优先级插入 ──────────────────────────────────────────────────────────────


def test_priority_insertion_fifo_within_band_and_front_when_requested() -> None:
    queue = [_task('e', 0), _task('u1', 10), _task('u2', 10), _task('d', 20)]
    new = _task('u3', 10)
    assert find_insertion_index(queue, new) == 3, '同优先级默认插到末尾 (FIFO)'
    assert find_insertion_index(queue, new, before_same_priority=True) == 1
    assert find_insertion_index(queue, _task('x', 0)) == 1
    assert find_insertion_index(queue, _task('y', 30)) == 4


def test_sort_key_orders_within_priority() -> None:
    queue = [_task('a', 10, 1), _task('b', 10, 3)]
    assert find_insertion_index(queue, _task('c', 10, 2)) == 1
    assert find_insertion_index(queue, _task('d', 10, 3), before_same_priority=True) == 1
    assert find_insertion_index(queue, _task('d', 10, 3)) == 2


def test_follow_up_keeps_logical_id_and_resets_retry() -> None:
    task = _task('sched_1', 10)
    task.retry_count = 2
    task.backend_task_id = 'task_x'
    follow = build_follow_up(task, 3, 'sched_9')
    assert follow.id == 'sched_9'
    assert follow.logical_id == 'sched_1'
    assert follow.retry_count == 0
    assert follow.remaining_times == 3
    assert follow.backend_task_id is None


# ── 终点与战果 ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ('actual', 'required', 'met'),
    [
        ('D', 'D', True),
        ('C', 'B', False),
        ('B', 'B', True),
        ('A', 'S', False),
        ('S', 'A', True),
        ('SS', 'S', True),
        ('s', 'S', True),
        (None, 'D', False),
        ('X', 'D', False),
    ],
)
def test_result_grade_matrix(actual: object, required: str, met: bool) -> None:
    assert result_meets_requirement(actual, required) is met


def test_endpoint_fallback_ignores_auto_appended_zero() -> None:
    """修复：GUI 兜底取到自动补上的 '0'，导致几乎所有轮次都不计数。"""
    task = _fight(selected=['A', 'b', '0'])
    assert get_endpoint_nodes(task) == ['B']
    reached = {'details': [{'success': True, 'nodes': ['A', 'B']}]}
    assert should_count_round(task, reached) is True

    only_zero = _fight(selected=['0'])
    assert get_endpoint_nodes(only_zero) == []


def test_explicit_endpoints_are_normalised_and_win() -> None:
    task = _fight(endpoint_nodes=[' c ', 'd'])
    assert get_endpoint_nodes(task) == ['C', 'D']


def test_endpoint_counting_without_required_result() -> None:
    task = _fight(endpoint_nodes=['C'])
    assert should_count_round(task, {'details': [{'success': True, 'nodes': ['A', 'B']}]}) is False
    assert should_count_round(task, {'details': [{'success': True, 'nodes': ['A', 'c']}]}) is True
    assert should_count_round(task, {'details': []}) is True
    assert should_count_round(task, {'details': [{'success': False, 'nodes': ['A']}]}) is True, (
        '失败轮计数，避免无限重跑'
    )


def test_endpoint_counting_with_required_result() -> None:
    task = _fight(endpoint_nodes=['C'], endpoint_result='S')
    assert should_count_round(task, {'details': []}) is False
    events_ok = {
        'details': [
            {
                'success': True,
                'nodes': ['A', 'C'],
                'events': [{'type': 'FIGHT_RESULT', 'node': 'C', 'result': 'SS'}],
            }
        ]
    }
    assert should_count_round(task, events_ok) is True
    events_low = {
        'details': [
            {
                'success': True,
                'nodes': ['A', 'C'],
                'events': [{'type': 'RESULT', 'node': 'C', 'result': 'A'}],
            }
        ]
    }
    assert should_count_round(task, events_low) is False
    legacy_grade = {'details': [{'success': True, 'nodes': ['A', 'C'], 'grade': 'S'}]}
    assert should_count_round(task, legacy_grade) is True
    legacy_wrong_last = {'details': [{'success': True, 'nodes': ['C', 'D'], 'grade': 'S'}]}
    assert should_count_round(task, legacy_wrong_last) is False


def test_no_endpoints_always_counts() -> None:
    task = create_task(
        's',
        name='c',
        task_type='campaign',
        request={'type': 'campaign', 'campaign_name': 'x'},
        priority=20,
    )
    assert should_count_round(task, None) is True


# ── 不可重试 ────────────────────────────────────────────────────────────────


def test_campaign_out_of_times_uses_condition_flag() -> None:
    """修复：后端回合结果没有 ``result`` 键，GUI 判定永远不生效；改读 ``flag``。"""
    from autowsgr.combat import CombatResult

    round_dict = convert_combat_result(CombatResult(flag=ConditionFlag.BATTLE_TIMES_EXCEED), 1)
    assert round_dict['flag'] == CAMPAIGN_OUT_OF_TIMES == 'out of times'
    assert 'result' not in round_dict

    campaign = create_task(
        's',
        name='c',
        task_type='campaign',
        request={'type': 'campaign', 'campaign_name': 'x'},
        priority=20,
    )
    assert get_non_retryable_result(campaign, {'details': [round_dict]}) == 'out of times'
    assert get_non_retryable_result(campaign, {'details': [{'success': False}]}) is None
    fight = _fight()
    assert get_non_retryable_result(fight, {'details': [round_dict]}) is None


# ── 停止条件与额度键 ────────────────────────────────────────────────────────


def test_stop_condition_thresholds() -> None:
    disabled = StopCondition(loot_count_ge=-1, ship_count_ge=-1)
    assert stop_condition_met(disabled, 999, 999) is False
    zero = StopCondition(loot_count_ge=0)
    assert stop_condition_met(zero, 0, None) is True
    assert stop_condition_met(zero, None, None) is False
    ship = StopCondition(ship_count_ge=500)
    assert stop_condition_met(ship, 50, 499) is False
    assert stop_condition_met(ship, 0, 500) is True


@pytest.mark.parametrize(('value', 'expected'), [(None, 1), (0, 1), (7.9, 7), (1000, 999)])
def test_normal_fight_daily_limit(value: object, expected: int) -> None:
    assert normal_fight_daily_limit(value) == expected
    assert normal_fight_daily_limit(math.inf) == 1


def test_normal_fight_task_key_matches_gui_format() -> None:
    assert normal_fight_task_key('8-5\\AI.yaml', 'user', 2, None) == '["user:8-5/ai.yaml",2,null]'
    assert normal_fight_task_key('Plan', None) == '["plan",null,null]'
    assert normal_fight_task_key('p', 'system') != normal_fight_task_key('p', 'user')
