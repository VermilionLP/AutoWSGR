"""调度规则的纯函数实现 (GUI ``SchedulerTaskPolicy`` / ``TaskQueue`` / ``Scheduler`` 中的判定)。"""

from __future__ import annotations

import copy
import json
import math
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any

from autowsgr.scheduler.service.models import (
    MAX_NORMAL_FIGHT_DAILY_EXECUTIONS,
    MAX_RETRIES,
    RESULT_GRADE_ORDER,
    ROUND_TASK_TYPES,
    SchedulerTaskView,
    StopCondition,
)
from autowsgr.types import ConditionFlag


if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence


CAMPAIGN_OUT_OF_TIMES = ConditionFlag.BATTLE_TIMES_EXCEED.value
"""战役次数用尽的标志值 (``'out of times'``)。"""

_AUTO_APPENDED_NODE = '0'
"""GUI 构建请求时自动补在 ``selected_nodes`` 末尾的节点，不能作为终点。"""


@dataclass
class SchedulerTask:
    """一个物理任务 (一轮)。``logical_id`` 在后续轮次中保持不变。"""

    id: str
    logical_id: str
    name: str
    type: str
    priority: int
    request: dict[str, Any]
    remaining_times: int
    total_times: int
    unlimited: bool = False
    max_retries: int = MAX_RETRIES
    retry_count: int = 0
    force_retry: bool = False
    allow_polling: bool = False
    stop_condition: StopCondition | None = None
    endpoint_nodes: list[str] | None = None
    endpoint_result: str | None = None
    backend_task_id: str | None = None
    sort_key: float | None = None
    extra: dict[str, Any] = field(default_factory=dict)
    """调度器之外的附加信息 (例如自动任务的额度键)，不对外暴露。"""

    def view(self) -> SchedulerTaskView:
        return SchedulerTaskView(
            id=self.id,
            logical_id=self.logical_id,
            name=self.name,
            type=self.type,  # type: ignore[arg-type]
            priority=self.priority,
            request=copy.deepcopy(self.request),
            remaining_times=self.remaining_times,
            total_times=self.total_times,
            unlimited=self.unlimited,
            retry_count=self.retry_count,
            max_retries=self.max_retries,
            force_retry=self.force_retry,
            allow_polling=self.allow_polling,
            stop_condition=self.stop_condition,
            endpoint_nodes=self.endpoint_nodes,
            endpoint_result=self.endpoint_result,  # type: ignore[arg-type]
            backend_task_id=self.backend_task_id,
            sort_key=self.sort_key,
        )


def _trunc_times(value: Any, default: int = 1) -> float:
    """把次数转换为整数；无穷保持无穷，非法值回退为 ``default``。"""
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        if math.isnan(value):
            return default
        if math.isinf(value):
            return value
        return math.trunc(value)
    return default


def create_task(
    task_id: str,
    *,
    name: str,
    task_type: str,
    request: dict[str, Any],
    priority: int,
    times: float = 1,
    stop_condition: StopCondition | None = None,
    force_retry: bool = False,
    allow_polling: bool = False,
    endpoint_nodes: Sequence[str] | None = None,
    endpoint_result: str | None = None,
    sort_key: float | None = None,
    max_retries: int = MAX_RETRIES,
) -> SchedulerTask:
    """创建任务并拆分成单轮请求 (``createSchedulerTask`` + ``normalizeRoundTask``)。

    常规战、活动战、战役的请求被拆成每轮 ``times=1``；逻辑次数取调度次数与
    请求次数的较大者。``times`` 为无穷表示无限次。
    """
    request = copy.deepcopy(request)
    logical_times = _trunc_times(times)
    if task_type in ROUND_TASK_TYPES and request.get('type') in ROUND_TASK_TYPES:
        request_times = _trunc_times(request.get('times', 1))
        logical_times = max(logical_times, request_times)
        request['times'] = 1

    unlimited = math.isinf(logical_times)
    total = 1 if unlimited else max(1, int(logical_times))
    return SchedulerTask(
        id=task_id,
        logical_id=task_id,
        name=name,
        type=task_type,
        priority=int(priority),
        request=request,
        remaining_times=total,
        total_times=total,
        unlimited=unlimited,
        max_retries=max_retries,
        force_retry=force_retry,
        allow_polling=allow_polling,
        stop_condition=stop_condition,
        endpoint_nodes=list(endpoint_nodes) if endpoint_nodes else None,
        endpoint_result=endpoint_result,
        sort_key=sort_key,
    )


def find_insertion_index(
    queue: Sequence[SchedulerTask],
    task: SchedulerTask,
    *,
    before_same_priority: bool = False,
) -> int:
    """按优先级找插入位置 (``findPriorityInsertionIndex``)。

    ``sort_key`` 缺省视为无穷大：``before_same_priority`` 为真时插到同优先级最前，
    否则插到同优先级最后 (FIFO)。
    """
    task_key = math.inf if task.sort_key is None else task.sort_key
    for index, current in enumerate(queue):
        if current.priority > task.priority:
            return index
        if current.priority != task.priority:
            continue
        current_key = math.inf if current.sort_key is None else current.sort_key
        if before_same_priority and current_key >= task_key:
            return index
        if not before_same_priority and current_key > task_key:
            return index
    return len(queue)


def build_follow_up(task: SchedulerTask, remaining_times: int, new_id: str) -> SchedulerTask:
    """构建后续轮次：保留逻辑 ID 和总次数，换新物理 ID 并清零重试计数。"""
    return replace(
        task,
        id=new_id,
        remaining_times=remaining_times,
        retry_count=0,
        backend_task_id=None,
        request=copy.deepcopy(task.request),
        extra=dict(task.extra),
    )


def get_endpoint_nodes(task: SchedulerTask) -> list[str]:
    """终点节点：优先显式配置，否则 (常规/活动战) 取 ``selected_nodes`` 最后一个真实节点。

    与 GUI 的差异：兜底时忽略 GUI 自动补上的 ``'0'``，否则几乎所有轮次都无法计数。
    """
    if task.endpoint_nodes:
        return [str(node).strip().upper() for node in task.endpoint_nodes]
    if task.type not in {'normal_fight', 'event_fight'}:
        return []
    if task.request.get('type') not in {'normal_fight', 'event_fight'}:
        return []
    plan = task.request.get('plan')
    selected = plan.get('selected_nodes') if isinstance(plan, dict) else None
    if not isinstance(selected, list):
        return []
    for node in reversed(selected):
        if not isinstance(node, str):
            continue
        normalized = node.strip().upper()
        if normalized and normalized != _AUTO_APPENDED_NODE:
            return [normalized]
    return []


def result_meets_requirement(actual: Any, required: str) -> bool:
    """战果是否达到要求 (``D < C < B < A < S < SS``)。"""
    if not isinstance(actual, str):
        return False
    normalized = actual.strip().upper()
    if normalized not in RESULT_GRADE_ORDER or required not in RESULT_GRADE_ORDER:
        return False
    return RESULT_GRADE_ORDER.index(normalized) >= RESULT_GRADE_ORDER.index(required)


def round_meets_endpoint_result(
    round_result: dict[str, Any],
    endpoints: Sequence[str],
    required: str,
) -> bool:
    """检查一轮在终点节点的战果是否达标。"""
    events = round_result.get('events') or []
    endpoint_events = [
        event
        for event in events
        if isinstance(event, dict)
        and event.get('type') in {'RESULT', 'FIGHT_RESULT'}
        and str(event.get('node') or '').strip().upper() in endpoints
    ]
    if endpoint_events:
        return any(result_meets_requirement(e.get('result'), required) for e in endpoint_events)

    # 兼容不返回 events 的旧结果：仅当最后经过的节点是终点时使用 round.grade。
    nodes = round_result.get('nodes') or []
    if not nodes or str(nodes[-1]).strip().upper() not in endpoints:
        return False
    return result_meets_requirement(round_result.get('grade'), required)


def should_count_round(task: SchedulerTask, result: dict[str, Any] | None) -> bool:
    """本轮是否计入次数 (``shouldCountAsCompletedRound``)。"""
    endpoints = get_endpoint_nodes(task)
    if not endpoints:
        return True

    details = (result or {}).get('details') or []
    if not details:
        return not task.endpoint_result

    if task.endpoint_result:
        return any(
            round_meets_endpoint_result(detail, endpoints, task.endpoint_result)
            for detail in details
        )

    # 失败轮次计入次数，避免异常场景下无限重跑。
    if any(not detail.get('success') for detail in details):
        return True

    return any(
        str(node).strip().upper() in endpoints
        for detail in details
        for node in (detail.get('nodes') or [])
    )


def get_non_retryable_result(task: SchedulerTask, result: dict[str, Any] | None) -> str | None:
    """不可重试的结果：战役出现 ``ConditionFlag.BATTLE_TIMES_EXCEED``。

    与 GUI 的差异：GUI 读取从未被后端设置的 ``details[].result``，因此该判定从不生效；
    这里读取执行层写入的 ``details[].flag``。
    """
    if task.type != 'campaign':
        return None
    for detail in (result or {}).get('details') or []:
        if not isinstance(detail, dict):
            continue
        if CAMPAIGN_OUT_OF_TIMES in {detail.get('flag'), detail.get('result')}:
            return CAMPAIGN_OUT_OF_TIMES
    return None


def threshold_enabled(value: Any) -> bool:
    """停止阈值只有为 ``>= 0`` 的整数时启用。"""
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def stop_condition_enabled(condition: StopCondition | None) -> bool:
    return condition is not None and (
        threshold_enabled(condition.loot_count_ge) or threshold_enabled(condition.ship_count_ge)
    )


def stop_condition_met(
    condition: StopCondition,
    loot_count: int | None,
    ship_count: int | None,
) -> bool:
    """任一启用的阈值被已知计数达到即满足。"""
    if (
        threshold_enabled(condition.loot_count_ge)
        and loot_count is not None
        and loot_count >= condition.loot_count_ge  # type: ignore[operator]
    ):
        return True
    return (
        threshold_enabled(condition.ship_count_ge)
        and ship_count is not None
        and ship_count >= condition.ship_count_ge  # type: ignore[operator]
    )


def normal_fight_daily_limit(value: Any) -> int:
    """常规出击每日上限：缺省或非法为 1，截断后夹在 1..999。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 1
    if not math.isfinite(value):
        return 1
    return max(1, min(MAX_NORMAL_FIGHT_DAILY_EXECUTIONS, math.trunc(value)))


def normal_fight_task_key(
    plan_name: str,
    source: str | None = None,
    fleet_id: int | None = None,
    fleet_preset_index: int | None = None,
) -> str:
    """额度键，与 GUI ``normalFightTaskKey`` 的 JSON 文本完全一致。"""
    name = plan_name.strip().replace('\\', '/').lower()
    plan = f'{source}:{name}' if source else name
    return json.dumps(
        [plan, fleet_id, fleet_preset_index],
        ensure_ascii=False,
        separators=(',', ':'),
    )


def unique_by(items: Iterable[Any], key: Any) -> list[Any]:
    """按键去重并保持顺序。"""
    seen: set[Any] = set()
    unique: list[Any] = []
    for item in items:
        k = key(item)
        if k in seen:
            continue
        seen.add(k)
        unique.append(item)
    return unique
