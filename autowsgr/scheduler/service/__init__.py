"""后端任务调度服务 — 由 GUI 调度器 (``gui/src/model/scheduler``) 忠实移植。

与 ``autowsgr.scheduler`` 中面向 CLI 的阻塞式 ``TaskScheduler`` 并存、互不依赖：

- :mod:`.models`      — 调度器的 pydantic 类型 (任务视图、快照、事件、自动化配置)
- :mod:`.policy`      — 纯函数规则 (优先级插入、单轮拆分、终点计数、不可重试判定)
- :mod:`.quota`       — 每日额度 (战役、常规出击)
- :mod:`.store`       — 额度与 Cron 时间戳的 JSON 持久化
- :mod:`.clock`       — 可注入的时钟 / 定时器
- :mod:`.gateway`     — 执行层端口 (生产实现位于 ``autowsgr.server.scheduler_gateway``)
- :mod:`.queue`       — 队列调度器 (消费循环、重试、轮次、停止、远征)
- :mod:`.cron`        — 定时触发 (演习 / 战役 / 常规出击 / 决战 / 刷胖次)
- :mod:`.automation`  — 自动任务与 Cron 的协调 (原 GUI ``SchedulerBinder``)
- :mod:`.service`     — 把以上组件装配成一个服务

本包不导入 ``autowsgr.server``，任务请求在本包内以 ``dict`` 形式保存，
由 HTTP 边界负责校验为 ``TaskRequest``。
"""
