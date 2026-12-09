"""后端调度器路由 — /api/scheduler/* 与 /ws/events。

后端是唯一的调度所有者：GUI 通过这些接口加入逻辑任务、调整队列、开始 / 停止消费，
并通过 ``/ws/events`` 接收增量事件。队列不持久化；每日额度与 Cron 时间戳持久化到
``scheduler_state.json`` (位置见 :mod:`autowsgr.scheduler.service.store`)。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Discriminator, Field

from autowsgr.infra.logger import get_logger
from autowsgr.scheduler.service.models import (
    AutomationConfig,
    BattleResultGrade,
    NormalFightAutomationTask,
    PrebuiltTask,
    SchedulerSnapshot,
    SnapshotEvent,
    StopCondition,
    TaskPriority,
)
from autowsgr.scheduler.service.queue import SchedulerStopError
from autowsgr.scheduler.service.service import SchedulerService
from autowsgr.scheduler.service.store import DATA_DIR_ENV, StateStore, resolve_data_dir
from autowsgr.server.scheduler_gateway import TaskManagerGateway
from autowsgr.server.schemas import (
    ApiResponse,
    CampaignRequest,
    DecisiveRequest,
    EventFightRequest,
    ExerciseRequest,
    NormalFightRequest,
)


_log = get_logger('server')

router = APIRouter(prefix='/api/scheduler', tags=['scheduler'])
ws_router = APIRouter()


def _initial_store() -> StateStore:
    import os

    if os.environ.get(DATA_DIR_ENV):
        return StateStore.for_data_dir(resolve_data_dir())
    return StateStore.in_memory()


scheduler_service = SchedulerService(TaskManagerGateway(), store=_initial_store())
"""进程内唯一的调度服务实例。"""


# ═══════════════════════════════════════════════════════════════════════════════
# 请求 / 响应模型
# ═══════════════════════════════════════════════════════════════════════════════

SchedulerTaskRequest = Annotated[
    NormalFightRequest | EventFightRequest | CampaignRequest | ExerciseRequest | DecisiveRequest,
    Discriminator('type'),
]
FightTaskRequest = Annotated[NormalFightRequest | EventFightRequest, Discriminator('type')]


class SchedulerAddTaskRequest(BaseModel):
    """加入一个逻辑任务。常规 / 活动 / 战役请求会被拆成每轮 ``times=1``。"""

    name: str = Field(min_length=1, description='队列中显示的任务名')
    request: SchedulerTaskRequest
    priority: TaskPriority = Field(
        default=TaskPriority.USER_TASK,
        description='0=远征, 10=用户任务, 20=日常',
    )
    times: int = Field(default=1, ge=1, description='逻辑次数 (与 request.times 取较大者)')
    unlimited: bool = Field(default=False, description='无限次')
    stop_condition: StopCondition | None = None
    force_retry: bool = False
    allow_polling: bool = Field(default=False, description='与同优先级任务轮流执行')
    endpoint_nodes: list[str] | None = None
    endpoint_result: BattleResultGrade | None = None
    sort_key: float | None = None

    model_config = {'extra': 'forbid'}


class SchedulerAddTaskResponse(BaseModel):
    task_id: str
    logical_id: str


class SchedulerMoveTaskRequest(BaseModel):
    from_index: int = Field(ge=0)
    to_index: int = Field(ge=0)

    model_config = {'extra': 'forbid'}


class SchedulerRemoveTaskResponse(BaseModel):
    task_id: str


class SchedulerClearResponse(BaseModel):
    canceled_logical_ids: list[str]


class PrebuiltDecisiveTaskRequest(PrebuiltTask):
    request: DecisiveRequest  # type: ignore[assignment]


class PrebuiltFightTaskRequest(PrebuiltTask):
    request: FightTaskRequest  # type: ignore[assignment]


class NormalFightAutomationTaskRequest(NormalFightAutomationTask):
    request: FightTaskRequest  # type: ignore[assignment]


class AutomationConfigRequest(AutomationConfig):
    """自动化配置；常规出击、刷胖次、决战携带 GUI 预构建的请求。"""

    normal_fight_tasks: list[NormalFightAutomationTaskRequest] = Field(  # type: ignore[assignment]
        default_factory=list
    )
    decisive_task: PrebuiltDecisiveTaskRequest | None = None  # type: ignore[assignment]
    loot_task: PrebuiltFightTaskRequest | None = None  # type: ignore[assignment]


def _dump(model: BaseModel) -> dict[str, Any]:
    return model.model_dump(mode='json')


# ═══════════════════════════════════════════════════════════════════════════════
# HTTP 接口
# ═══════════════════════════════════════════════════════════════════════════════


@router.get('/snapshot', response_model=ApiResponse[SchedulerSnapshot])
async def scheduler_snapshot() -> ApiResponse[SchedulerSnapshot]:
    """完整快照：状态、当前任务、就绪队列、等待中任务、远征倒计时、额度与 Cron 状态。"""
    return ApiResponse[SchedulerSnapshot](success=True, data=scheduler_service.snapshot())


@router.post('/tasks', response_model=ApiResponse[SchedulerAddTaskResponse])
async def scheduler_add_task(
    request: SchedulerAddTaskRequest,
) -> ApiResponse[SchedulerAddTaskResponse]:
    """加入逻辑任务 (不会自动开始消费)。"""
    task = scheduler_service.add_task(
        request.name,
        _dump(request.request),
        priority=request.priority,
        times=request.times,
        unlimited=request.unlimited,
        stop_condition=request.stop_condition,
        force_retry=request.force_retry,
        allow_polling=request.allow_polling,
        endpoint_nodes=request.endpoint_nodes,
        endpoint_result=request.endpoint_result,
        sort_key=request.sort_key,
    )
    return ApiResponse[SchedulerAddTaskResponse](
        success=True,
        data=SchedulerAddTaskResponse(task_id=task.id, logical_id=task.logical_id),
    )


@router.delete('/tasks/{task_id}', response_model=ApiResponse[SchedulerRemoveTaskResponse])
async def scheduler_remove_task(task_id: str) -> ApiResponse[SchedulerRemoveTaskResponse]:
    """删除排队或等待中的任务；运行中的任务不能删除。"""
    if not scheduler_service.queue.remove_task(task_id):
        raise HTTPException(status_code=404, detail='任务不在队列或等待列表中')
    return ApiResponse[SchedulerRemoveTaskResponse](
        success=True, data=SchedulerRemoveTaskResponse(task_id=task_id)
    )


@router.post('/tasks/move', response_model=ApiResponse[SchedulerSnapshot])
async def scheduler_move_task(request: SchedulerMoveTaskRequest) -> ApiResponse[SchedulerSnapshot]:
    """调整就绪队列顺序。"""
    if not scheduler_service.queue.move_task(request.from_index, request.to_index):
        raise HTTPException(status_code=400, detail='队列下标越界')
    return ApiResponse[SchedulerSnapshot](success=True, data=scheduler_service.snapshot())


@router.post('/start', response_model=ApiResponse[SchedulerSnapshot])
async def scheduler_start() -> ApiResponse[SchedulerSnapshot]:
    """开始 / 恢复消费队列 (解除手动暂停)。"""
    if not scheduler_service.queue.system_active:
        raise HTTPException(status_code=503, detail='系统未启动，请先调用 POST /api/system/start')
    scheduler_service.queue.start_consuming()
    return ApiResponse[SchedulerSnapshot](success=True, data=scheduler_service.snapshot())


@router.post('/stop', response_model=ApiResponse[SchedulerSnapshot])
async def scheduler_stop() -> ApiResponse[SchedulerSnapshot]:
    """手动停止：等待当前轮退出后放回队列，队列保持暂停直到再次调用 start。"""
    try:
        await scheduler_service.queue.stop_running()
    except SchedulerStopError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return ApiResponse[SchedulerSnapshot](success=True, data=scheduler_service.snapshot())


@router.post('/clear', response_model=ApiResponse[SchedulerClearResponse])
async def scheduler_clear() -> ApiResponse[SchedulerClearResponse]:
    """清空就绪与等待中的任务 (不影响运行中的任务)。"""
    canceled = scheduler_service.queue.clear_queue()
    return ApiResponse[SchedulerClearResponse](
        success=True, data=SchedulerClearResponse(canceled_logical_ids=canceled)
    )


@router.put('/automation', response_model=ApiResponse[AutomationConfig])
async def scheduler_update_automation(
    request: AutomationConfigRequest,
) -> ApiResponse[AutomationConfig]:
    """更新自动化配置 (远征、演习、战役、常规出击、决战、刷胖次)。"""
    config = AutomationConfig.model_validate(_dump(request))
    scheduler_service.update_automation(config)
    return ApiResponse[AutomationConfig](success=True, data=config)


# ═══════════════════════════════════════════════════════════════════════════════
# 系统生命周期钩子
# ═══════════════════════════════════════════════════════════════════════════════

_activation: dict[str, asyncio.Task[None]] = {}


def schedule_activation(config_path: str | None) -> None:
    """系统启动成功后在后台激活调度器 (此时 ``system/start`` 已释放设备 lease)。"""
    if scheduler_service.queue.system_active:
        return
    store = StateStore.for_data_dir(resolve_data_dir(config_path))

    async def activate() -> None:
        await asyncio.sleep(0)
        try:
            await scheduler_service.activate(store)
        except Exception:
            _log.opt(exception=True).error('[Scheduler] 调度器激活失败')

    _activation['task'] = asyncio.get_running_loop().create_task(activate())


def deactivate_scheduler() -> None:
    """系统停止时取消全部调度任务。"""
    task = _activation.pop('task', None)
    if task is not None and not task.done():
        task.cancel()
    scheduler_service.deactivate()


# ═══════════════════════════════════════════════════════════════════════════════
# WebSocket
# ═══════════════════════════════════════════════════════════════════════════════


@ws_router.websocket('/ws/events')
async def ws_events(websocket: WebSocket) -> None:
    """调度事件流。连接后先推送 ``snapshot``，之后推送增量事件 (``SchedulerEvent``)。"""
    await websocket.accept()
    queue = scheduler_service.events.subscribe()

    async def sender() -> None:
        await websocket.send_text(
            SnapshotEvent(snapshot=scheduler_service.snapshot()).model_dump_json()
        )
        while True:
            event = await queue.get()
            await websocket.send_text(event.model_dump_json())

    send_task = asyncio.create_task(sender())
    try:
        while True:
            data = await websocket.receive_text()
            with contextlib.suppress(json.JSONDecodeError):
                message = json.loads(data)
                if isinstance(message, dict) and message.get('type') == 'ping':
                    await websocket.send_text(json.dumps({'type': 'pong'}))
    except WebSocketDisconnect:
        pass
    finally:
        send_task.cancel()
        scheduler_service.events.unsubscribe(queue)
