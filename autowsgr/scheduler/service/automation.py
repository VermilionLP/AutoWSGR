"""自动任务协调 — GUI ``SchedulerBinder`` 与 ``ScheduledTaskLoader`` 的移植。

后端不解析计划文件：常规出击、刷胖次、决战的请求由 GUI 预先构建，通过
``PUT /api/scheduler/automation`` 推送 (:class:`AutomationConfig`)。

与 GUI 的有意差异：

- 自动决战只有在结果为 ``chapter_clear`` / ``leave`` 时才标记“今日已处理”；
  失败或异常只清除 pending，下一个 tick 重新触发 (与演习一致)。
- 自动刷胖次只有在达到停止条件或整批正常完成时才标记“今日已处理”；
  失败只清除 pending，下一个 tick 重新触发。
- Cron 入队后调用 :meth:`QueueScheduler.request_consume`，手动暂停时不会恢复消费。
"""

from __future__ import annotations

import copy
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from autowsgr.scheduler.service.models import (
    LOOT_BATCH_TIMES,
    AutomationConfig,
    CancelReason,
    CompletionReason,
    NormalFightAutomationTask,
    PrebuiltTask,
    StopCondition,
    TaskPriority,
)
from autowsgr.scheduler.service.policy import (
    CAMPAIGN_OUT_OF_TIMES,
    SchedulerTask,
    normal_fight_daily_limit,
    normal_fight_task_key,
    unique_by,
)
from autowsgr.scheduler.service.queue import SchedulerListener


if TYPE_CHECKING:
    from collections.abc import Callable

    from autowsgr.scheduler.service.cron import CronScheduler
    from autowsgr.scheduler.service.queue import QueueScheduler
    from autowsgr.scheduler.service.quota import CampaignDailyQuota, NormalFightDailyQuota


DECISIVE_HANDLED_RESULTS = frozenset({'chapter_clear', 'leave'})


@dataclass(frozen=True)
class _BattleConfig:
    campaign_name: str
    target: int
    remaining_at_start: int


@dataclass(frozen=True)
class _NormalFightEntry:
    task: NormalFightAutomationTask
    key: str
    limit: int


def _normal_fight_entry(task: NormalFightAutomationTask) -> _NormalFightEntry:
    return _NormalFightEntry(
        task=task,
        key=normal_fight_task_key(
            task.plan_name, task.source, task.fleet_id, task.fleet_preset_index
        ),
        limit=normal_fight_daily_limit(task.times),
    )


def _prepare_request(prebuilt: PrebuiltTask) -> dict[str, Any]:
    request = copy.deepcopy(prebuilt.request)
    if prebuilt.gap is not None and request.get('type') in {'normal_fight', 'event_fight'}:
        request['gap'] = prebuilt.gap
    return request


class AutomationCoordinator(SchedulerListener):
    """把 Cron 触发转换为队列任务，并根据任务结果更新额度和 Cron 状态。"""

    def __init__(
        self,
        scheduler: QueueScheduler,
        campaign_quota: CampaignDailyQuota,
        normal_fight_quota: NormalFightDailyQuota,
        log: Callable[[str, str], None],
        on_state_change: Callable[[], None] = lambda: None,
    ) -> None:
        self._scheduler = scheduler
        self._campaign_quota = campaign_quota
        self._normal_fight_quota = normal_fight_quota
        self._log = log
        self._on_state_change = on_state_change
        self._cron: CronScheduler | None = None
        self.config = AutomationConfig()

        self.pending_exercise: str | None = None
        self.pending_battle: str | None = None
        self._battle_config: _BattleConfig | None = None
        self._battle_result: str | None = None
        self.pending_decisive: str | None = None
        self._decisive_result: str | None = None
        self.pending_loot: str | None = None
        self.pending_normal_fight: set[str] = set()
        self._normal_fight_configs: dict[str, _NormalFightEntry] = {}

    def bind_cron(self, cron: CronScheduler) -> None:
        self._cron = cron

    @property
    def cron(self) -> CronScheduler:
        assert self._cron is not None, 'CronScheduler 未绑定'
        return self._cron

    def update_config(self, config: AutomationConfig) -> None:
        self.config = config

    # ── Cron 回调 ───────────────────────────────────────────────────────────

    def on_exercise_due(self, fleet_id: int) -> None:
        task = self._scheduler.add_task(
            '自动演习',
            'exercise',
            {'type': 'exercise', 'fleet_id': fleet_id},
            priority=TaskPriority.DAILY,
            times=1,
        )
        self.pending_exercise = task.logical_id
        self._log('info', f'自动演习已加入队列 (舰队 {fleet_id})')
        self._scheduler.request_consume()

    def on_campaign_due(self, campaign_name: str, times: int) -> None:
        remaining = self._campaign_quota.remaining(campaign_name, times)
        if remaining == 0:
            self.cron.mark_battle_handled()
            return
        task = self._scheduler.add_task(
            f'自动战役·{campaign_name}',
            'campaign',
            {'type': 'campaign', 'campaign_name': campaign_name, 'times': 1},
            priority=TaskPriority.DAILY,
            times=remaining,
        )
        self.pending_battle = task.logical_id
        self._battle_config = _BattleConfig(campaign_name, times, remaining)
        self._battle_result = None
        self._log('info', f'自动战役已加入队列 ({campaign_name}，剩余结算 {remaining} 次)')
        self._scheduler.request_consume()

    def _normal_fight_entries(self) -> list[_NormalFightEntry]:
        entries = [_normal_fight_entry(task) for task in self.config.normal_fight_tasks]
        return unique_by(entries, lambda entry: entry.key)

    def can_start_normal_fight(self) -> bool:
        entries = self._normal_fight_entries()
        has_remaining = self._normal_fight_quota.has_remaining(
            (entry.key, entry.limit) for entry in entries
        )
        return self._scheduler.is_completely_idle and has_remaining

    def on_normal_fight_due(self) -> None:
        tasks = self.config.normal_fight_tasks
        if not tasks:
            self._log('warn', '自动出征已启用，但任务列表为空')
            self.cron.mark_normal_fight_handled()
            return
        entries = self._normal_fight_entries()
        if len(entries) < len(tasks):
            self._log('warn', '自动出征存在重复的计划和舰队配置，本次仅执行一次')
        eligible = [
            entry
            for entry in entries
            if self._normal_fight_quota.remaining(entry.key, entry.limit) > 0
        ]
        if not eligible:
            self.cron.mark_normal_fight_handled()
            return
        if not self._scheduler.is_completely_idle:
            self.cron.clear_normal_fight_pending()
            return

        for entry in eligible:
            prebuilt = entry.task
            request = _prepare_request(prebuilt)
            request['times'] = 1
            task = self._scheduler.add_task(
                prebuilt.name,
                str(request.get('type', 'normal_fight')),
                request,
                priority=TaskPriority.DAILY,
                times=1,
                stop_condition=prebuilt.stop_condition,
                endpoint_nodes=prebuilt.endpoint_nodes,
                endpoint_result=prebuilt.result,
            )
            self.pending_normal_fight.add(task.logical_id)
            self._normal_fight_configs[task.logical_id] = entry
        self._log('info', f'自动出征已按顺序加入 {len(eligible)} 个单轮任务')
        self._scheduler.request_consume()

    def on_decisive_due(self) -> None:
        prebuilt = self.config.decisive_task
        if prebuilt is None:
            self._log('error', '自动决战加载失败: 未配置决战请求')
            self.cron.clear_decisive_pending()
            return
        task = self._scheduler.add_task(
            prebuilt.name,
            'decisive',
            _prepare_request(prebuilt),
            priority=TaskPriority.DAILY,
            times=1,
        )
        self.pending_decisive = task.logical_id
        self._decisive_result = None
        self._scheduler.request_consume()

    def on_loot_due(self, stop_count: int) -> None:
        prebuilt = self.config.loot_task
        if prebuilt is None:
            self._log('error', '自动刷胖次加载失败: 未配置刷胖次请求')
            self.cron.clear_loot_pending()
            return
        request = _prepare_request(prebuilt)
        request['times'] = 1
        request.setdefault('gap', 0)
        task = self._scheduler.add_task(
            prebuilt.name,
            str(request.get('type', 'normal_fight')),
            request,
            priority=TaskPriority.DAILY,
            times=LOOT_BATCH_TIMES,
            stop_condition=StopCondition(loot_count_ge=stop_count),
            endpoint_nodes=prebuilt.endpoint_nodes,
            endpoint_result=prebuilt.result,
        )
        self.pending_loot = task.logical_id
        self._scheduler.request_consume()

    # ── 调度器回调 ──────────────────────────────────────────────────────────

    def on_task_completed(
        self,
        task: SchedulerTask,
        success: bool,
        result: dict[str, Any] | None,
        error: str | None,  # noqa: ARG002
    ) -> None:
        details = (result or {}).get('details') or []
        if task.logical_id == self.pending_battle and task.type == 'campaign':
            out_of_times = any(
                CAMPAIGN_OUT_OF_TIMES in {detail.get('flag'), detail.get('result')}
                for detail in details
                if isinstance(detail, dict)
            )
            last = details[-1].get('result') if details and isinstance(details[-1], dict) else None
            self._battle_result = CAMPAIGN_OUT_OF_TIMES if out_of_times else last
            config = self._battle_config
            if success and int((result or {}).get('success_runs') or 0) > 0 and config:
                remaining = self._campaign_quota.mark_completed(config.campaign_name, config.target)
                self._log('info', f'自动战役今日正常结算 1 次，剩余 {remaining} 次')
                self._on_state_change()
        if task.logical_id == self.pending_decisive and task.type == 'decisive':
            last = details[-1].get('result') if details and isinstance(details[-1], dict) else None
            self._decisive_result = (
                last if isinstance(last, str) else (None if success else 'error')
            )

    def on_logical_task_completed(  # noqa: PLR0912
        self,
        task: SchedulerTask,
        success: bool,
        error: str | None,  # noqa: ARG002
        counted_round: bool,
        reason: CompletionReason,
    ) -> None:
        logical_id = task.logical_id
        if logical_id == self.pending_exercise:
            if success:
                self.cron.mark_exercise_completed()
            else:
                self.cron.clear_exercise_pending()
            self.pending_exercise = None

        if logical_id == self.pending_battle:
            self._finish_battle()

        if logical_id == self.pending_decisive:
            if self._decisive_result in DECISIVE_HANDLED_RESULTS:
                self.cron.mark_decisive_handled()
            else:
                self._log('warn', '自动决战未正常结束，下次检查时重新触发')
                self.cron.clear_decisive_pending()
            self.pending_decisive = None
            self._decisive_result = None

        if logical_id == self.pending_loot:
            if reason == CompletionReason.STOP_CONDITION or (
                success and reason == CompletionReason.COMPLETED
            ):
                self.cron.mark_loot_handled()
            else:
                self._log('warn', '自动刷胖次未正常结束，下次检查时重新触发')
                self.cron.clear_loot_pending()
            self.pending_loot = None

        entry = self._normal_fight_configs.pop(logical_id, None)
        if logical_id in self.pending_normal_fight:
            self.pending_normal_fight.discard(logical_id)
            if success and counted_round and entry is not None:
                remaining = self._normal_fight_quota.mark_completed(entry.key, entry.limit)
                self._log('info', f'自动出征今日有效完成 1 次，当前计划剩余 {remaining} 次')
                self._on_state_change()
            if not self.pending_normal_fight:
                self.cron.mark_normal_fight_handled()

    def _finish_battle(self) -> None:
        config = self._battle_config
        remaining = (
            self._campaign_quota.remaining(config.campaign_name, config.target) if config else 0
        )
        if remaining == 0:
            self.cron.mark_battle_handled()
        elif self._battle_result == CAMPAIGN_OUT_OF_TIMES:
            completed = max(0, config.target - remaining) if config else 0
            target = config.target if config else 0
            self._log(
                'warn', f'自动战役次数已用完，今日正常结算 {completed}/{target} 次，剩余游戏次数 0'
            )
            self.cron.mark_battle_handled()
        elif config is not None and remaining < config.remaining_at_start:
            self._log(
                'warn',
                f'自动战役本批已有正常结算记录，今日仍缺少 {remaining} 次，将在下次检查时补跑',
            )
            self.cron.clear_battle_pending()
        else:
            self._log('warn', '自动战役本批未正常结算，单轮重试已耗尽，今日停止补跑')
            self.cron.mark_battle_handled()
        self.pending_battle = None
        self._battle_config = None
        self._battle_result = None

    def on_logical_task_canceled(self, logical_id: str, reason: CancelReason) -> None:
        """用户删除或清空表示本时段放弃；系统停止只释放 pending，重启后重新触发。"""
        allow_retry = reason == CancelReason.SYSTEM_STOPPED
        cron = self.cron
        if logical_id == self.pending_exercise:
            cron.clear_exercise_pending() if allow_retry else cron.mark_exercise_handled()
            self.pending_exercise = None
        if logical_id == self.pending_battle:
            cron.clear_battle_pending() if allow_retry else cron.mark_battle_handled()
            self.pending_battle = None
            self._battle_config = None
            self._battle_result = None
        if logical_id == self.pending_decisive:
            cron.clear_decisive_pending() if allow_retry else cron.mark_decisive_handled()
            self.pending_decisive = None
            self._decisive_result = None
        if logical_id == self.pending_loot:
            cron.clear_loot_pending() if allow_retry else cron.mark_loot_handled()
            self.pending_loot = None
        self._normal_fight_configs.pop(logical_id, None)
        if logical_id in self.pending_normal_fight:
            self.pending_normal_fight.discard(logical_id)
            if self.pending_normal_fight:
                return
            if allow_retry:
                cron.clear_normal_fight_pending()
            else:
                cron.mark_normal_fight_handled()
