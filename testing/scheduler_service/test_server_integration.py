"""/api/scheduler/*、/ws/events 与执行层 (TaskManager 监听器、进程内启动)。"""

from __future__ import annotations

import asyncio
import json
import threading
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import pytest
from fastapi import HTTPException, WebSocketDisconnect
from pydantic import ValidationError

from autowsgr.server import main as server_main
from autowsgr.server.routes import scheduler as scheduler_routes
from autowsgr.server.routes import task as task_routes
from autowsgr.server.scheduler_gateway import TaskManagerGateway, completion_from_task
from autowsgr.server.schemas import ExerciseRequest
from autowsgr.server.task_manager import TaskInfo, TaskManager, TaskOutcome, TaskStatus
from testing.scheduler_service.conftest import async_test, make_harness


if TYPE_CHECKING:
    from pathlib import Path

    from testing.scheduler_service.conftest import Harness


@pytest.fixture
def routed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Harness:
    harness = make_harness(tmp_path / 'scheduler_state.json')
    monkeypatch.setattr(scheduler_routes, 'scheduler_service', harness.service)
    return harness


def _body(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        'name': '出征',
        'request': {'type': 'normal_fight', 'plan_id': 'p.yaml', 'times': 3},
    }
    body.update(overrides)
    return body


async def _add(**overrides: Any) -> Any:
    request = scheduler_routes.SchedulerAddTaskRequest.model_validate(_body(**overrides))
    return await scheduler_routes.scheduler_add_task(request)


@async_test
@pytest.mark.usefixtures('routed')
async def test_add_task_and_snapshot() -> None:
    response = await _add()
    assert response.data.task_id == response.data.logical_id == 'sched_1'

    snapshot = (await scheduler_routes.scheduler_snapshot()).model_dump(mode='json')['data']
    assert snapshot['status'] == 'not_connected'
    assert snapshot['paused'] is False
    [queued] = snapshot['queue']
    assert queued['total_times'] == 3
    assert queued['request']['times'] == 1
    assert queued['priority'] == 10
    assert snapshot['quotas']['campaign_target'] == 8
    assert snapshot['automation']['expedition_interval_minutes'] == 15


@pytest.mark.parametrize(
    'overrides',
    [
        {'request': {'type': 'expedition'}},
        {'request': {'type': 'exercise', 'bogus': 1}},
        {'priority': 5},
        {'times': 0},
        {'endpoint_result': 'X'},
    ],
)
def test_add_task_validates_request(overrides: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        scheduler_routes.SchedulerAddTaskRequest.model_validate(_body(**overrides))


@async_test
async def test_remove_move_clear_and_start(routed: Harness) -> None:
    await _add()
    await _add(name='第二个')
    with pytest.raises(HTTPException) as missing:
        await scheduler_routes.scheduler_remove_task('missing')
    assert missing.value.status_code == 404
    with pytest.raises(HTTPException) as out_of_range:
        await scheduler_routes.scheduler_move_task(
            scheduler_routes.SchedulerMoveTaskRequest(from_index=0, to_index=9)
        )
    assert out_of_range.value.status_code == 400
    moved = await scheduler_routes.scheduler_move_task(
        scheduler_routes.SchedulerMoveTaskRequest(from_index=1, to_index=0)
    )
    assert [t.name for t in moved.data.queue] == ['第二个', '出征']
    removed = await scheduler_routes.scheduler_remove_task('sched_1')
    assert removed.data.task_id == 'sched_1'
    with pytest.raises(HTTPException) as inactive:
        await scheduler_routes.scheduler_start()
    assert inactive.value.status_code == 503, '系统未启动'
    cleared = await scheduler_routes.scheduler_clear()
    assert cleared.data.canceled_logical_ids == ['sched_2']
    assert routed.cancellations() == [('sched_1', 'removed'), ('sched_2', 'queue_cleared')]


@async_test
async def test_start_and_stop_routes(routed: Harness) -> None:
    await routed.activate()
    await _add(request={'type': 'exercise'})
    started = await scheduler_routes.scheduler_start()
    await routed.settle()
    assert started.data.paused is False
    assert routed.gateway.started == [{'type': 'exercise', 'fleet_id': 1}]
    stopped = await scheduler_routes.scheduler_stop()
    assert stopped.data.paused is True
    assert [t.name for t in stopped.data.queue] == ['出征']

    routed.queue.start_consuming()
    await routed.settle()
    routed.gateway.stop_mode = 'reject'
    with pytest.raises(HTTPException) as rejected:
        await scheduler_routes.scheduler_stop()
    assert rejected.value.status_code == 409


@async_test
async def test_update_automation_validates_prebuilt_requests(routed: Harness) -> None:
    body: dict[str, Any] = {
        'auto_expedition': True,
        'expedition_interval_minutes': 500,
        'auto_decisive': True,
        'decisive_task': {
            'name': '自动决战·系统预设',
            'request': {'type': 'decisive', 'chapter': 6},
        },
        'auto_loot': True,
        'loot_task': {
            'name': '自动刷胖次·9-2',
            'request': {'type': 'normal_fight', 'plan_id': 'x.yaml'},
            'gap': 4,
        },
        'loot_stop_count': 23,
        'normal_fight_tasks': [
            {
                'name': '自动出征·8-5',
                'plan_name': '8-5.yaml',
                'source': 'user',
                'times': 3,
                'request': {'type': 'event_fight', 'plan_id': 'e.yaml', 'fleet_id': 2},
                'endpoint_nodes': ['M'],
                'result': 'S',
            }
        ],
    }
    request = scheduler_routes.AutomationConfigRequest.model_validate(body)
    response = await scheduler_routes.scheduler_update_automation(request)
    assert response.success is True
    config = routed.service.automation_config
    assert config.decisive_task.request['chapter'] == 6
    assert config.decisive_task.request['decisive_rounds'] == 1, '请求按 TaskRequest 补全默认值'
    assert config.normal_fight_tasks[0].request['fleet_id'] == 2
    assert routed.queue.expedition_interval_seconds == 7200
    assert routed.queue.auto_expedition is True

    for bad in (
        dict(body, loot_task={'name': 'x', 'request': {'type': 'decisive'}}),
        dict(body, decisive_task={'name': 'x', 'request': {'type': 'exercise'}}),
        dict(body, loot_stop_count=51),
    ):
        with pytest.raises(ValidationError):
            scheduler_routes.AutomationConfigRequest.model_validate(bad)


class _FakeWebSocket:
    def __init__(self) -> None:
        self.sent: asyncio.Queue[str] = asyncio.Queue()
        self.incoming: asyncio.Queue[str | None] = asyncio.Queue()
        self.accepted = False

    async def accept(self) -> None:
        self.accepted = True

    async def send_text(self, data: str) -> None:
        await self.sent.put(data)

    async def receive_text(self) -> str:
        item = await self.incoming.get()
        if item is None:
            raise WebSocketDisconnect
        return item

    async def next_json(self) -> dict[str, Any]:
        return json.loads(await asyncio.wait_for(self.sent.get(), timeout=1))


@async_test
async def test_ws_events_sends_snapshot_then_increments(routed: Harness) -> None:
    websocket = _FakeWebSocket()
    handler = asyncio.create_task(scheduler_routes.ws_events(websocket))  # type: ignore[arg-type]
    first = await websocket.next_json()
    assert websocket.accepted
    assert first['type'] == 'snapshot'
    assert first['snapshot']['queue'] == []
    await _add()
    event = await websocket.next_json()
    assert event['type'] == 'queue_change'
    assert event['queue'][0]['name'] == '出征'
    await websocket.incoming.put(json.dumps({'type': 'ping'}))
    assert await websocket.next_json() == {'type': 'pong'}
    await websocket.incoming.put(None)
    await asyncio.wait_for(handler, timeout=1)
    assert routed.service.events._subscribers == set()


def test_openapi_exposes_scheduler_routes_and_event_schema() -> None:
    schema = server_main.app.openapi()
    for path in (
        '/api/scheduler/snapshot',
        '/api/scheduler/tasks',
        '/api/scheduler/tasks/{task_id}',
        '/api/scheduler/tasks/move',
        '/api/scheduler/start',
        '/api/scheduler/stop',
        '/api/scheduler/clear',
        '/api/scheduler/automation',
    ):
        assert path in schema['paths'], path
    event = schema['components']['schemas']['SchedulerEvent']
    kinds = set(event['discriminator']['mapping'])
    assert kinds == {
        'snapshot',
        'status_change',
        'progress_update',
        'task_completed',
        'logical_task_completed',
        'logical_task_canceled',
        'queue_change',
        'expedition_timer_tick',
        'quota_change',
        'log',
    }


# ── 执行层 ──────────────────────────────────────────────────────────────────


def test_task_manager_notifies_listeners_on_loop() -> None:
    finished: list[tuple[str, str, bool]] = []
    progress: list[dict[str, Any]] = []

    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        manager = TaskManager()
        manager.set_loop(loop)
        done = asyncio.Event()

        def on_finished(info: TaskInfo) -> None:
            finished.append(
                (
                    info.task_id,
                    info.status.value,
                    threading.current_thread() is threading.main_thread(),
                )
            )
            done.set()

        def executor(_task: TaskInfo) -> TaskOutcome:
            manager.update_progress(current_round=1, current_node='A')
            return TaskOutcome.from_results([{'round': 1, 'success': True}])

        task_id = manager.start_task(
            'exercise', 1, executor, on_finished=on_finished, on_progress=progress.append
        )
        await asyncio.wait_for(done.wait(), timeout=2)
        assert finished == [(task_id, 'completed', True)]

    asyncio.run(scenario())
    assert progress == [{'current': 1, 'total': 1, 'node': 'A'}]


def test_completion_from_task_matches_ws_message() -> None:
    info = TaskInfo(
        task_id='task_1', task_type='campaign', status=TaskStatus.FAILED, total_rounds=1
    )
    info.results = [{'round': 1, 'success': False, 'flag': 'out of times'}]
    info.error = '一个或多个任务轮次失败'
    completion = completion_from_task(info)
    assert completion.success is False
    assert completion.result == {
        'total_runs': 1,
        'success_runs': 0,
        'details': [{'round': 1, 'success': False, 'flag': 'out of times'}],
    }
    stopped = TaskInfo(task_id='t', task_type='x', status=TaskStatus.STOPPED)
    assert completion_from_task(stopped).success is False


def test_launch_task_reuses_route_executor(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: dict[str, Any] = {}

    class _Manager:
        stop_event = object()

        def start_task(self, **kwargs: Any) -> str:
            calls.update(kwargs)
            return 'task_x'

    monkeypatch.setattr(task_routes, 'task_manager', _Manager())
    ctx = SimpleNamespace(stop_event=None)

    def on_finished(_info: TaskInfo) -> None:
        return None

    task_id = task_routes.launch_task(ctx, ExerciseRequest(fleet_id=2), on_finished=on_finished)
    assert task_id == 'task_x'
    assert ctx.stop_event is _Manager.stop_event
    assert calls['task_type'] == 'exercise'
    assert calls['on_finished'] is on_finished
    assert 'on_progress' not in calls


def test_gateway_start_rejects_when_busy_or_without_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from autowsgr.scheduler.service.gateway import TaskStartError

    gateway = TaskManagerGateway()

    class _Busy:
        is_running = True

    async def scenario() -> list[str]:
        errors: list[str] = []
        monkeypatch.setattr(task_routes, 'task_manager', _Busy())
        for request in ({'type': 'exercise'}, {'type': 'nope'}):
            try:
                await gateway.start_task(request, on_completed=print, on_progress=print)
            except TaskStartError as error:
                errors.append(str(error))
        monkeypatch.setattr(task_routes, 'task_manager', TaskManager())
        monkeypatch.setattr(server_main, '_ctx', None)
        try:
            await gateway.start_task({'type': 'exercise'}, on_completed=print, on_progress=print)
        except TaskStartError as error:
            errors.append(str(error))
        return errors

    errors = asyncio.run(scenario())
    assert errors[0] == '已有任务正在运行'
    assert errors[1].startswith('任务请求不合法')
    assert '系统未启动' in errors[2]


def test_gateway_drop_counts_read_and_reset(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = SimpleNamespace(dropped_loot_count=7, dropped_ship_count=30)
    monkeypatch.setattr(server_main, '_ctx', ctx)
    gateway = TaskManagerGateway()
    assert gateway.read_drop_counts() == (7, 30)
    gateway.reset_drop_counts()
    assert (ctx.dropped_loot_count, ctx.dropped_ship_count) == (0, 0)
    monkeypatch.setattr(server_main, '_ctx', None)
    assert gateway.read_drop_counts() == (None, None)
