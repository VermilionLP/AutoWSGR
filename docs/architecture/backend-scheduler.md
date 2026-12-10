# 后端任务调度器 (`/api/scheduler`)

> 返回 [架构概述](README.md) · 相关：[调度器与 HTTP 服务](scheduler-and-server.md)

后端是唯一的调度所有者。`autowsgr/scheduler/service/` 由 GUI 调度器
(`gui/src/model/scheduler/*`、`SchedulerBinder`、`ScheduledTaskLoader`) 忠实移植而来，
通过 `/api/scheduler/*` 和 WebSocket `/ws/events` 对外提供。它与 CLI 用的阻塞式
`autowsgr.scheduler.TaskScheduler` 互不依赖。

> GUI 已切换为后端调度器的客户端（`gui/src/model/scheduler/Scheduler.ts`），
> 自动化设置由 `gui/src/controller/app/AutomationSync.ts` 推送，见 `gui/docs/architecture/02-task-scheduling.md`。

## 模块

| 模块 | 内容 |
|---|---|
| `models.py` | pydantic 类型：任务视图、快照、事件、自动化配置、常量 |
| `policy.py` | 纯规则：单轮拆分、优先级插入、后续轮次、终点计数、不可重试判定、额度键 |
| `queue.py` | `QueueScheduler`：消费循环、重试、轮次间隔、停止条件、手动停止、远征 |
| `cron.py` | `CronScheduler`：演习 / 战役 / 常规出击 / 决战 / 刷胖次触发 |
| `automation.py` | `AutomationCoordinator`：Cron → 入队，任务结果 → 额度与“今日已处理” |
| `quota.py` / `store.py` | 每日额度与 JSON 持久化 |
| `gateway.py` | 执行层端口；生产实现为 `autowsgr/server/scheduler_gateway.py` |
| `service.py` | `SchedulerService` 装配与 `EventHub` |

执行层直接调用 `TaskManager`、`DeviceOperationLease` 与 `routes/task.py` 中的 executor
(`launch_task`)，不再通过 HTTP 自调用。远征、奖励、修理与获取数量识别期间持有设备 lease。

## 调度规则摘要

- **优先级**：远征 0、用户 10、日常 20，数值小者先执行；同优先级 FIFO。
  `allow_polling` 的任务与同优先级任务轮流执行，否则逻辑任务的各轮连续执行；
  重试时 `force_retry` (或未开启轮询) 插到同优先级最前。
- **任务身份**：`logical_id` 在整个逻辑任务中不变；每一轮有新的物理 `id`。
- **单轮拆分**：常规战、活动战、战役请求拆成每轮 `times=1`，逻辑次数取
  `max(times, request.times)`；演习、决战请求原样重复。
- **重试**：最多 2 次，间隔 5 秒，重试期间任务可见、可删除。启动失败耗尽重试则整个逻辑
  任务失败；执行失败耗尽重试则该轮计入次数，继续剩余轮次 (与 GUI 一致的有意不对称)。
- **轮次推进**：一轮计数且请求 `gap > 0` 时，下一轮等待 `gap` 秒；终点节点
  (`endpoint_nodes`，或常规 / 活动战 `selected_nodes` 最后一个真实节点) 未到达或战果低于
  `endpoint_result` 时本轮不计数。
- **停止条件** (`loot_count_ge` / `ship_count_ge`，`-1` 关闭)：启动前 OCR 预检、
  运行中每秒检查进程内计数、每轮结束后检查。
- **远征**：间隔 1–120 分钟 (默认 15)，系统启动时立即检查一次；定时触发时插入队首，
  等当前轮结束后执行，之后领取奖励，队列中没有战斗任务时把受损舰船送去浴室。
- **手动停止**：等待后端 worker 退出后把当前轮放回队列，**队列保持暂停**。
- **Cron**：60 秒 tick，本机时区。演习在 0 / 12 / 18 点刷新；战役每天 8 次额度；
  常规出击在调度器完全空闲且额度有剩余时触发；决战、刷胖次每天一次。
- **每日额度**：战役按战役名、常规出击按计划 + 舰队计数，本机日期变化时清零。

### 与 GUI 调度器的有意差异 (已知 bug 的修复)

1. 战役次数用尽按 `ConditionFlag.BATTLE_TIMES_EXCEED` 判定 (轮次结果新增 `flag` 字段)，
   逻辑任务以 `terminal` 结束，不重试。
2. 终点节点兜底忽略 GUI 自动补在 `selected_nodes` 末尾的 `'0'`。
3. 手动停止后，轮次间隔 / 重试计时器、远征定时器、Cron 入队都不会恢复消费，只有
   `POST /api/scheduler/start` 能恢复。
4. 手动停止与自然完成竞争时，若后端已成功完成，按完成处理 (计数、排后续轮)，不重跑。
5. 掉落 / 船数直接读取进程内 `GameContext` 计数 (不再解析日志文字)，本机日期切换时清零。
6. 自动决战只有在 `chapter_clear` / `leave` 时、自动刷胖次只有在达到停止条件或整批正常
   完成时才标记“今日已处理”；失败时清除 pending，下一个 tick 重新触发 (与演习一致)。

## HTTP 接口

所有响应使用 `ApiResponse` 信封 (`success` / `data` / `message` / `error`)。

| 方法与路径 | 请求 | `data` | 说明 |
|---|---|---|---|
| `GET /api/scheduler/snapshot` | — | `SchedulerSnapshot` | 状态、当前任务、进度、就绪队列、等待中任务、远征倒计时、额度、Cron、掉落计数、自动化配置 |
| `POST /api/scheduler/tasks` | `SchedulerAddTaskRequest` | `{task_id, logical_id}` | 加入逻辑任务，不自动开始消费 |
| `DELETE /api/scheduler/tasks/{task_id}` | — | `{task_id}` | 删除排队或等待中的任务；不存在时 404 |
| `POST /api/scheduler/tasks/move` | `{from_index, to_index}` | `SchedulerSnapshot` | 调整就绪队列顺序；越界 400 |
| `POST /api/scheduler/start` | — | `SchedulerSnapshot` | 开始 / 恢复消费；系统未启动时 503 |
| `POST /api/scheduler/stop` | — | `SchedulerSnapshot` | 手动停止并暂停；后端拒绝或 30 秒未确认时 409 |
| `POST /api/scheduler/clear` | — | `{canceled_logical_ids}` | 清空就绪与等待中的任务，不影响运行中的任务 |
| `PUT /api/scheduler/automation` | `AutomationConfigRequest` | `AutomationConfig` | 更新自动化配置 |

`SchedulerAddTaskRequest`：`name`、`request` (与 `POST /api/task/start` 相同的 `TaskRequest`)、
`priority` (0 / 10 / 20)、`times`、`unlimited`、`stop_condition`、`force_retry`、
`allow_polling`、`endpoint_nodes`、`endpoint_result`、`sort_key`。

`AutomationConfigRequest`：`auto_expedition`、`expedition_interval_minutes`、
`auto_exercise`、`exercise_fleet_id`、`auto_battle`、`battle_type`、`auto_normal_fight`、
`normal_fight_tasks`、`auto_decisive`、`decisive_task`、`auto_loot`、`loot_task`、
`loot_stop_count`。后端不解析计划文件：常规出击、刷胖次、决战 (含旧决战计划) 由 GUI
预先构建请求，连同计划元数据 `stop_condition` / `endpoint_nodes` / `result` / `gap` 一起推送。
常规出击项另带 `plan_name`、`source`、`fleet_id`、`fleet_preset_index`、`times`
(每日上限 1..999)，后端据此计算与 GUI 相同的额度键。

自动强化保持为手动的一次性操作 (`POST /api/intensify`)，不进入调度队列。

### 生命周期

- `POST /api/system/start` 成功后，调度器在后台激活：读取持久化状态、按配置立即检查远征、
  启动 Cron。
- `POST /api/system/stop` 先取消全部调度任务 (`logical_task_canceled`，原因
  `system_stopped`)，再停止后端任务。
- 队列只在内存中；GUI 与后端生死绑定，关闭 GUI 即丢弃队列。

## WebSocket `/ws/events`

连接后先收到 `snapshot` 事件，之后是增量事件。所有事件都在 OpenAPI 的
`components.schemas.SchedulerEvent` 中定义 (按 `type` 区分)。客户端可发送
`{"type": "ping"}`，服务端回复 `{"type": "pong"}`。

| `type` | 对应 GUI 回调 | 字段 |
|---|---|---|
| `snapshot` | — | `snapshot: SchedulerSnapshot` |
| `status_change` | `onStatusChange` | `status` (`idle` / `running` / `stopping` / `not_connected`)、`paused` |
| `progress_update` | `onProgressUpdate` | `task_id`、`progress {current, total, node}` |
| `task_completed` | `onTaskCompleted` | `task_id` (物理 ID)、`success`、`result`、`error` |
| `logical_task_completed` | `onLogicalTaskCompleted` | `logical_id`、`success`、`error`、`counted_round`、`reason` (`completed` / `failed` / `terminal` / `stop_condition`) |
| `logical_task_canceled` | `onLogicalTaskCanceled` | `logical_id`、`reason` (`removed` / `queue_cleared` / `system_stopped`) |
| `queue_change` | `onQueueChange` | `queue`、`waiting`、`current_task` |
| `expedition_timer_tick` | `onExpeditionTimerTick` | `remaining_seconds` |
| `quota_change` | — | `quotas`、`cron`、`drop_counters` |
| `log` | `onLog` | `timestamp`、`level`、`channel`、`message`；包括调度器日志与后端 INFO 及以上的 loguru 日志 |

## 持久化

只持久化**每日额度**和 **Cron 时间戳**，文件为 `scheduler_state.json`：

1. 环境变量 `AUTOWSGR_DATA_DIR` 指向的目录；
2. 否则为 `POST /api/system/start` 的 `config_path` (`usersettings.yaml`) 所在目录；
3. 未传 `config_path` 时为后端进程的当前工作目录。

在系统启动前 (且未设置 `AUTOWSGR_DATA_DIR`) 状态只保存在内存中。

```json
{
  "version": 1,
  "cron": {
    "last_exercise_run": "2026-12-09T12:03:00+08:00",
    "last_battle_run": "2026-12-09",
    "last_decisive_run": "2026-12-09",
    "last_loot_run": ""
  },
  "campaign_quota": {"date_key": "2026-12-09", "completed": {"困难潜艇": 8}},
  "normal_fight_quota": {"date_key": "2026-12-09", "completed": {"[\"user:8-5.yaml\",1,null]": 1}}
}
```

## 测试

`testing/scheduler_service/` 使用假时钟与假执行层，把 GUI 调度器测试 (规格 §4) 逐条翻译为
pytest，并为每个修复的 bug 提供在旧语义下失败的用例。
