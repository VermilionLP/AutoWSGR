"""调度服务的 pydantic 类型：任务视图、快照、事件与自动化配置。

任务请求 (``request``) 在本模块中保持为 ``dict``，形状与 ``POST /api/task/start``
的 ``TaskRequest`` 相同；HTTP 层负责把它校验为具体的请求模型。
"""

from __future__ import annotations

from enum import IntEnum, StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field


# ═══════════════════════════════════════════════════════════════════════════════
# 常量与枚举
# ═══════════════════════════════════════════════════════════════════════════════

MAX_RETRIES = 2
"""单轮任务最多重试次数 (GUI ``SchedulerTaskPolicy.createSchedulerTask``)。"""
RETRY_DELAY_SECONDS = 5.0
"""重试间隔。"""
STOP_CONFIRM_TIMEOUT_SECONDS = 30.0
"""手动 / 条件停止等待后端确认的超时。"""
DEFAULT_EXPEDITION_INTERVAL_MINUTES = 15.0
MIN_EXPEDITION_INTERVAL_MINUTES = 1.0
MAX_EXPEDITION_INTERVAL_MINUTES = 120.0
CRON_TICK_SECONDS = 60.0
EXERCISE_REFRESH_HOURS = (0, 12, 18)
DAILY_CAMPAIGN_TIMES = 8
LOOT_BATCH_TIMES = 99
MAX_NORMAL_FIGHT_DAILY_EXECUTIONS = 999
RESULT_GRADE_ORDER = ('D', 'C', 'B', 'A', 'S', 'SS')
ROUND_TASK_TYPES = frozenset({'normal_fight', 'event_fight', 'campaign'})
COMBAT_TASK_TYPES = frozenset({'normal_fight', 'event_fight', 'campaign', 'exercise', 'decisive'})


class TaskPriority(IntEnum):
    """优先级：数值越小越先执行。"""

    EXPEDITION = 0
    USER_TASK = 10
    DAILY = 20


class SchedulerStatus(StrEnum):
    """调度器状态。"""

    IDLE = 'idle'
    RUNNING = 'running'
    STOPPING = 'stopping'
    NOT_CONNECTED = 'not_connected'


class CancelReason(StrEnum):
    """逻辑任务被取消的原因。"""

    REMOVED = 'removed'
    QUEUE_CLEARED = 'queue_cleared'
    SYSTEM_STOPPED = 'system_stopped'


class CompletionReason(StrEnum):
    """逻辑任务结束的原因。"""

    COMPLETED = 'completed'
    FAILED = 'failed'
    TERMINAL = 'terminal'
    STOP_CONDITION = 'stop_condition'


class WaitingReason(StrEnum):
    """等待中的任务为何等待。"""

    GAP = 'gap'
    RETRY = 'retry'


type SchedulerTaskType = Literal[
    'normal_fight', 'event_fight', 'campaign', 'exercise', 'decisive', 'expedition'
]
type BattleResultGrade = Literal['D', 'C', 'B', 'A', 'S', 'SS']


class StopCondition(BaseModel):
    """停止条件。阈值只有为 ``>= 0`` 的整数时才启用，``-1`` 或空表示关闭。"""

    loot_count_ge: int | None = Field(default=None, description='今日战利品数 >= 该值时停止')
    ship_count_ge: int | None = Field(default=None, description='今日舰船数 >= 该值时停止')

    model_config = {'extra': 'forbid'}


# ═══════════════════════════════════════════════════════════════════════════════
# 视图
# ═══════════════════════════════════════════════════════════════════════════════


class SchedulerTaskView(BaseModel):
    """一个物理任务 (一轮) 的只读视图。"""

    id: str = Field(description='物理任务 ID，每一轮不同')
    logical_id: str = Field(description='逻辑任务 ID，后续轮次保持不变')
    name: str
    type: SchedulerTaskType
    priority: int
    request: dict[str, Any] = Field(description='单轮请求，形状同 TaskRequest (times=1)')
    remaining_times: int
    total_times: int
    unlimited: bool
    retry_count: int
    max_retries: int
    force_retry: bool
    allow_polling: bool
    stop_condition: StopCondition | None = None
    endpoint_nodes: list[str] | None = None
    endpoint_result: BattleResultGrade | None = None
    backend_task_id: str | None = None
    sort_key: float | None = None


class WaitingTaskView(BaseModel):
    """轮次间隔或失败重试中的任务。"""

    task: SchedulerTaskView
    reason: WaitingReason
    ready_at: float = Field(description='Unix 时间戳 (秒)，到点后重新入队')


class TaskProgressView(BaseModel):
    """当前任务进度。"""

    current: int = 0
    total: int = 0
    node: str | None = None


class QuotaSnapshot(BaseModel):
    """每日额度 (按本机日期)。"""

    date_key: str = Field(description='本机日期 YYYY-MM-DD')
    campaign_target: int = DAILY_CAMPAIGN_TIMES
    campaign_completed: dict[str, int] = Field(default_factory=dict)
    normal_fight_completed: dict[str, int] = Field(default_factory=dict)


class CronStateView(BaseModel):
    """Cron 持久化时间戳与内存中的 pending 标记。"""

    last_exercise_run: str | None = Field(default=None, description='ISO 时间戳')
    last_battle_run: str | None = Field(default=None, description='YYYY-MM-DD')
    last_decisive_run: str | None = Field(default=None, description='YYYY-MM-DD')
    last_loot_run: str | None = Field(default=None, description='YYYY-MM-DD')
    exercise_pending: bool = False
    battle_pending: bool = False
    normal_fight_pending: bool = False
    decisive_pending: bool = False
    loot_pending: bool = False


class DropCountersView(BaseModel):
    """进程内跟踪的今日掉落计数，每天切换时清零。"""

    date_key: str
    loot_count: int | None = None
    ship_count: int | None = None


# ═══════════════════════════════════════════════════════════════════════════════
# 自动化配置
# ═══════════════════════════════════════════════════════════════════════════════


class PrebuiltTask(BaseModel):
    """GUI 预先构建好的自动任务：请求 + 计划元数据。"""

    name: str = Field(description='在队列中显示的任务名')
    request: dict[str, Any] = Field(description='与 POST /api/task/start 相同的 TaskRequest')
    stop_condition: StopCondition | None = None
    endpoint_nodes: list[str] | None = None
    result: BattleResultGrade | None = Field(default=None, description='终点最低战果')
    gap: float | None = Field(default=None, ge=0, description='轮次间隔 (秒)，覆盖 request.gap')

    model_config = {'extra': 'forbid'}


class NormalFightAutomationTask(PrebuiltTask):
    """自动常规出击的一个计划，身份字段决定每日额度的键。"""

    plan_name: str = Field(description='计划文件名，参与额度键计算')
    source: str | None = Field(default=None, description='计划来源 (system / user)')
    fleet_id: int | None = None
    fleet_preset_index: int | None = None
    times: int | None = Field(default=None, description='每日执行上限 1..999，默认 1')


class AutomationConfig(BaseModel):
    """自动化配置 (来自 ``usersettings.yaml`` 与 ``gui_settings.json``)。"""

    auto_expedition: bool = False
    expedition_interval_minutes: float = Field(
        default=DEFAULT_EXPEDITION_INTERVAL_MINUTES,
        description='远征检查间隔 (分钟)，夹在 1..120',
    )
    auto_exercise: bool = False
    exercise_fleet_id: int = Field(default=1, ge=1, le=6)
    auto_battle: bool = False
    battle_type: str = '困难潜艇'
    auto_normal_fight: bool = False
    normal_fight_tasks: list[NormalFightAutomationTask] = Field(default_factory=list)
    auto_decisive: bool = False
    decisive_task: PrebuiltTask | None = Field(
        default=None,
        description='决战预构建请求 (系统预设、用户计划或旧决战计划)',
    )
    auto_loot: bool = False
    loot_task: PrebuiltTask | None = None
    loot_stop_count: int = Field(default=50, ge=1, le=50)
    auto_recover: bool = Field(
        default=True,
        description='模拟器断开或游戏闪退导致任务失败时，重新连接并启动游戏后再重试（每轮最多一次）',
    )

    model_config = {'extra': 'forbid'}


# ═══════════════════════════════════════════════════════════════════════════════
# 快照
# ═══════════════════════════════════════════════════════════════════════════════


class SchedulerSnapshot(BaseModel):
    """调度器完整快照。"""

    status: SchedulerStatus
    system_active: bool
    paused: bool = Field(description='手动停止后保持暂停，直到显式 start')
    current_task: SchedulerTaskView | None = None
    progress: TaskProgressView | None = None
    queue: list[SchedulerTaskView] = Field(default_factory=list)
    waiting: list[WaitingTaskView] = Field(default_factory=list)
    completely_idle: bool
    expedition_remaining_seconds: int | None = None
    quotas: QuotaSnapshot
    cron: CronStateView
    drop_counters: DropCountersView
    automation: AutomationConfig


# ═══════════════════════════════════════════════════════════════════════════════
# 事件 (/ws/events)
# ═══════════════════════════════════════════════════════════════════════════════


class StatusChangeEvent(BaseModel):
    type: Literal['status_change'] = 'status_change'
    status: SchedulerStatus
    paused: bool


class ProgressUpdateEvent(BaseModel):
    type: Literal['progress_update'] = 'progress_update'
    task_id: str
    progress: TaskProgressView


class TaskCompletedEvent(BaseModel):
    """一轮任务结束。"""

    type: Literal['task_completed'] = 'task_completed'
    task_id: str
    success: bool
    result: dict[str, Any] | None = None
    error: str | None = None
    error_code: str | None = Field(
        default=None,
        description='错误码 (autowsgr.infra.error_codes.ErrorCode)，仅失败时提供',
    )
    error_hint: str | None = Field(default=None, description='面向用户的下一步建议，仅失败时提供')


class LogicalTaskCompletedEvent(BaseModel):
    """逻辑任务结束 (没有后续轮次)。"""

    type: Literal['logical_task_completed'] = 'logical_task_completed'
    logical_id: str
    success: bool
    error: str | None = None
    error_code: str | None = Field(
        default=None,
        description='错误码 (autowsgr.infra.error_codes.ErrorCode)，仅失败时提供',
    )
    error_hint: str | None = Field(default=None, description='面向用户的下一步建议，仅失败时提供')
    counted_round: bool = False
    reason: CompletionReason


class LogicalTaskCanceledEvent(BaseModel):
    type: Literal['logical_task_canceled'] = 'logical_task_canceled'
    logical_id: str
    reason: CancelReason


class QueueChangeEvent(BaseModel):
    type: Literal['queue_change'] = 'queue_change'
    queue: list[SchedulerTaskView]
    waiting: list[WaitingTaskView]
    current_task: SchedulerTaskView | None = None


class ExpeditionTimerTickEvent(BaseModel):
    type: Literal['expedition_timer_tick'] = 'expedition_timer_tick'
    remaining_seconds: int


class QuotaChangeEvent(BaseModel):
    """每日额度、Cron 状态或掉落计数变化。"""

    type: Literal['quota_change'] = 'quota_change'
    quotas: QuotaSnapshot
    cron: CronStateView
    drop_counters: DropCountersView


class LogEvent(BaseModel):
    type: Literal['log'] = 'log'
    timestamp: str
    level: str
    channel: str = ''
    message: str


class SnapshotEvent(BaseModel):
    """连接 ``/ws/events`` 后首先推送的完整快照。"""

    type: Literal['snapshot'] = 'snapshot'
    snapshot: SchedulerSnapshot


type SchedulerEvent = Annotated[
    SnapshotEvent
    | StatusChangeEvent
    | ProgressUpdateEvent
    | TaskCompletedEvent
    | LogicalTaskCompletedEvent
    | LogicalTaskCanceledEvent
    | QueueChangeEvent
    | ExpeditionTimerTickEvent
    | QuotaChangeEvent
    | LogEvent,
    Field(discriminator='type'),
]
