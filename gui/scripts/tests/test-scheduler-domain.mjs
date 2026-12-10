/**
 * GUI 侧调度相关逻辑测试。
 *
 * 调度规则（优先级、单轮拆分、重试、轮次间隔、停止条件、远征、Cron、每日额度）由后端
 * autowsgr/scheduler/service 执行，测试在 testing/scheduler_service/（pytest）。
 * 这里只测 GUI 仍然负责的部分：
 * 1. Scheduler 客户端：请求映射、入队顺序、事件到回调的转换、断线与快照恢复、额度显示；
 * 2. 自动化任务构建（ScheduledTaskLoader）与同步（AutomationSync）；
 * 3. 决战请求构建与舰名转换。
 */
import assert from 'node:assert/strict';
import esbuild from 'esbuild';

const entries = [
  'src/model/scheduler/Scheduler.ts',
  'src/controller/app/ScheduledTaskLoader.ts',
  'src/controller/app/AutomationSync.ts',
  'src/controller/app/AutomaticDecisiveTask.ts',
  'src/controller/taskGroup/queueLoader.ts',
  'src/shared/errorHints.ts',
  'src/controller/app/SchedulerBinder.ts',
];
const modules = await Promise.all(entries.map(async entry => {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.json': 'json' },
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}));
const [
  schedulerModule,
  scheduledTaskLoaderModule,
  automationSyncModule,
  automaticDecisive,
  queueLoaderModule,
  errorHintsModule,
  schedulerBinderModule,
] = modules;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// ════════════════════════════════════════
// 1. Scheduler 客户端
// ════════════════════════════════════════

function taskView(id, overrides = {}) {
  return {
    id,
    logical_id: overrides.logical_id ?? `logical-${id}`,
    name: overrides.name ?? `任务${id}`,
    type: overrides.type ?? 'normal_fight',
    priority: overrides.priority ?? 10,
    request: overrides.request ?? { type: 'normal_fight', plan_id: 'x.yaml', times: 1 },
    remaining_times: overrides.remaining_times ?? 3,
    total_times: overrides.total_times ?? 3,
    unlimited: overrides.unlimited ?? false,
    retry_count: 0,
    max_retries: 2,
    force_retry: false,
    allow_polling: false,
    stop_condition: overrides.stop_condition ?? null,
    endpoint_nodes: overrides.endpoint_nodes ?? null,
    endpoint_result: overrides.endpoint_result ?? null,
    backend_task_id: overrides.backend_task_id ?? null,
    sort_key: null,
  };
}

function snapshot(overrides = {}) {
  return {
    status: 'idle',
    system_active: true,
    paused: false,
    current_task: null,
    progress: null,
    queue: [],
    waiting: [],
    completely_idle: true,
    expedition_remaining_seconds: null,
    quotas: {
      date_key: '2026-12-09',
      campaign_target: 8,
      campaign_completed: {},
      normal_fight_completed: {},
    },
    cron: {},
    drop_counters: {},
    automation: {},
    ...overrides,
  };
}

function createFakeApi(overrides = {}) {
  const calls = [];
  const api = {
    callbacks: {},
    calls,
    setCallbacks(callbacks) { this.callbacks = callbacks; },
    connectWebSockets() { calls.push(['connect']); },
    disconnectWebSockets() { calls.push(['disconnect']); },
    async systemStart(configPath) { calls.push(['systemStart', configPath]); return { success: true }; },
    async systemStatus() { return { success: true, data: { emulator_connected: true } }; },
    async schedulerSnapshot() { calls.push(['snapshot']); return { success: true, data: snapshot() }; },
    async schedulerAddTask(body) {
      calls.push(['add', body]);
      await wait(5);
      return { success: true, data: { task_id: `t-${calls.length}`, logical_id: `l-${calls.length}` } };
    },
    async schedulerStart() { calls.push(['start']); return { success: true, data: snapshot() }; },
    async schedulerRemoveTask(id) { calls.push(['remove', id]); return { success: true, data: { task_id: id } }; },
    async schedulerMoveTask(from, to) { calls.push(['move', from, to]); return { success: true, data: null }; },
    async schedulerClear() { calls.push(['clear']); return { success: true, data: { canceled_logical_ids: [] } }; },
    async schedulerStop() { calls.push(['stop']); return { success: true, data: snapshot({ paused: true }) }; },
    ...overrides,
  };
  return api;
}

// 请求映射与入队顺序：逐条串行发送，start 在之前的入队之后发出。
{
  const api = createFakeApi();
  const scheduler = new schedulerModule.Scheduler(api);
  scheduler.addTask('第一', 'normal_fight', { type: 'normal_fight', plan_id: 'a.yaml', times: 4 }, 10, 2);
  scheduler.addTask(
    '无限',
    'event_fight',
    { type: 'event_fight', plan_id: 'b.yaml' },
    20,
    Infinity,
    { loot_count_ge: 48 },
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    true,
    ['A'],
    'S',
  );
  scheduler.startConsuming();
  await wait(50);
  const order = api.calls.filter(([name]) => name === 'add' || name === 'start').map(([name, body]) => (
    name === 'add' ? body.name : 'start'
  ));
  assert.deepEqual(order, ['第一', '无限', 'start'], '入队与开始必须按调用顺序发送');
  const first = api.calls.find(([name, body]) => name === 'add' && body.name === '第一')[1];
  assert.equal(first.times, 2, '逻辑次数原样交给后端（单轮拆分由后端执行）');
  assert.equal(first.request.times, 4, '请求次数原样交给后端，由后端取较大值');
  assert.equal(first.unlimited, false);
  assert.equal(first.priority, 10);
  const unlimited = api.calls.find(([name, body]) => name === 'add' && body.name === '无限')[1];
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.times, 1);
  assert.deepEqual(unlimited.stop_condition, { loot_count_ge: 48 });
  assert.equal(unlimited.force_retry, true);
  assert.equal(unlimited.allow_polling, true);
  assert.deepEqual(unlimited.endpoint_nodes, ['A']);
  assert.equal(unlimited.endpoint_result, 'S');
}

// 入队失败只记录日志，不中断后续命令。
{
  const logs = [];
  const api = createFakeApi({
    async schedulerAddTask(body) {
      api.calls.push(['add', body]);
      if (body.name === '失败') return { success: false, error: '请求无效' };
      return { success: true, data: { task_id: 't', logical_id: 'l' } };
    },
  });
  const scheduler = new schedulerModule.Scheduler(api);
  scheduler.setCallbacks({ onLog: msg => logs.push(msg) });
  scheduler.addTask('失败', 'exercise', { type: 'exercise' });
  scheduler.addTask('成功', 'exercise', { type: 'exercise' });
  await wait(20);
  assert.deepEqual(api.calls.filter(([n]) => n === 'add').map(([, b]) => b.name), ['失败', '成功']);
  assert.equal(logs.length, 1);
  assert.match(logs[0].message, /加入任务「失败」失败: 请求无效/);
}

// 后端拒绝原因来自 ApiResponse 或 FastAPI 的 detail。
assert.equal(schedulerModule.describeFailure({ success: false, error: 'E' }), 'E');
assert.equal(schedulerModule.describeFailure({ detail: '系统未启动' }), '系统未启动');
assert.equal(
  schedulerModule.describeFailure({ detail: [{ loc: ['body'], msg: 'a' }, { msg: 'b' }] }),
  'a; b',
);
assert.equal(schedulerModule.describeFailure({}), '后端拒绝请求');
assert.equal(schedulerModule.describeFailure(null, 'X'), 'X');

// 系统启动后订阅事件并拉取快照；快照转换为 GUI 任务形状。
{
  const api = createFakeApi({
    async schedulerSnapshot() {
      return {
        success: true,
        data: snapshot({
          status: 'running',
          completely_idle: false,
          current_task: taskView('run', { backend_task_id: 'b1', stop_condition: { loot_count_ge: 5, ship_count_ge: null } }),
          queue: [taskView('q1'), taskView('q2', { unlimited: true })],
          waiting: [{ task: taskView('w1'), reason: 'gap', ready_at: 1700000000.5 }],
          progress: { current: 1, total: 3, node: 'B' },
          expedition_remaining_seconds: 65,
          quotas: {
            date_key: '2026-12-09',
            campaign_target: 8,
            campaign_completed: {},
            normal_fight_completed: { '["user:8-5.yaml",1,null]': 2 },
          },
        }),
      };
    },
  });
  const scheduler = new schedulerModule.Scheduler(api);
  const events = [];
  scheduler.setCallbacks({
    onStatusChange: status => events.push(['status', status]),
    onProgressUpdate: (id, progress) => events.push(['progress', id, progress]),
    onExpeditionTimerTick: seconds => events.push(['expedition', seconds]),
    onQueueChange: queue => events.push(['queue', queue.length]),
    onQuotaChange: () => events.push(['quota']),
  });
  assert.equal(await scheduler.start('C:/cfg/usersettings.yaml'), true);
  await wait(10);
  assert.deepEqual(api.calls.slice(0, 2), [['systemStart', 'C:/cfg/usersettings.yaml'], ['connect']]);
  assert.equal(scheduler.status, 'running');
  assert.equal(scheduler.currentRunningTask.id, 'run');
  assert.equal(scheduler.currentRunningTask.logicalId, 'logical-run');
  assert.equal(scheduler.currentRunningTask.backendTaskId, 'b1');
  assert.deepEqual(scheduler.currentRunningTask.stopCondition, { loot_count_ge: 5, ship_count_ge: undefined });
  assert.deepEqual(scheduler.taskQueue.map(task => task.id), ['q1', 'q2']);
  assert.equal(scheduler.taskQueue[1].unlimited, true);
  assert.equal(scheduler.waitingTaskList[0].readyAt, 1700000000500, 'ready_at 秒需换算为毫秒');
  assert.equal(scheduler.waitingTaskList[0].reason, 'gap');
  assert.equal(scheduler.isCompletelyIdle, false);
  assert.equal(scheduler.findTask('w1').name, '任务w1');
  assert.equal(scheduler.findTask('missing'), null);
  assert.deepEqual(events.find(e => e[0] === 'progress'), ['progress', 'run', { current: 1, total: 3, node: 'B' }]);
  assert.deepEqual(events.find(e => e[0] === 'expedition'), ['expedition', 65]);
  assert.ok(events.some(e => e[0] === 'quota'));

  // 每日额度显示与后端额度键一致。
  const task = { name: ' 8-5.YAML ', source: 'user', fleet_id: 1, times: 5 };
  assert.equal(scheduler.normalFightRemaining(task), 3);
  assert.equal(scheduler.normalFightTotalRemaining([task, { ...task }]), 3, '重复配置只计一次');
}

// 后端可达即订阅：系统（模拟器）启动前也能看到队列。
{
  const api = createFakeApi({
    async schedulerSnapshot() {
      api.calls.push(['snapshot']);
      return { success: true, data: snapshot({ status: 'not_connected', system_active: false, queue: [taskView('early')] }) };
    },
  });
  const scheduler = new schedulerModule.Scheduler(api);
  scheduler.connect();
  await wait(5);
  assert.deepEqual(api.calls.slice(0, 2), [['connect'], ['snapshot']]);
  assert.deepEqual(scheduler.taskQueue.map(t => t.id), ['early']);
}

// 事件转换为原有回调；日志只转发调度器自身频道。
{
  const api = createFakeApi();
  const scheduler = new schedulerModule.Scheduler(api);
  const seen = [];
  scheduler.setCallbacks({
    onStatusChange: status => seen.push(['status', status, scheduler.paused]),
    onTaskCompleted: (...args) => seen.push(['task', ...args]),
    onLogicalTaskCompleted: (...args) => seen.push(['logical', ...args]),
    onLogicalTaskCanceled: (...args) => seen.push(['canceled', ...args]),
    onQueueChange: queue => seen.push(['queue', queue.map(t => t.id)]),
    onLog: msg => seen.push(['log', msg.channel, msg.message]),
    onConnectionChange: connected => seen.push(['connection', connected]),
  });
  const emit = event => api.callbacks.onSchedulerEvent(event);
  api.callbacks.onWsStatusChange(true);
  emit({ type: 'status_change', status: 'running', paused: false });
  emit({ type: 'task_completed', task_id: 'p1', success: true, result: { total_runs: 1, success_runs: 1, details: [] }, error: null });
  emit({ type: 'logical_task_completed', logical_id: 'l1', success: true, error: null, counted_round: true, reason: 'completed' });
  emit({ type: 'logical_task_canceled', logical_id: 'l2', reason: 'queue_cleared' });
  emit({ type: 'queue_change', queue: [taskView('a')], waiting: [], current_task: null });
  emit({ type: 'log', timestamp: 't', level: 'INFO', channel: 'scheduler', message: '调度器日志' });
  emit({ type: 'log', timestamp: 't', level: 'INFO', channel: 'combat', message: '后端日志（已走 stdout）' });
  emit({ type: 'status_change', status: 'idle', paused: true });
  assert.deepEqual(seen, [
    ['connection', true],
    ['status', 'running', false],
    ['task', 'p1', true, { total_runs: 1, success_runs: 1, details: [] }, null],
    ['logical', 'l1', true, null, true, 'completed'],
    ['canceled', 'l2', 'queue_cleared'],
    ['queue', ['a']],
    ['log', 'scheduler', '调度器日志'],
    ['status', 'idle', true],
  ]);
  assert.equal(scheduler.paused, true, '手动停止后保持暂停');

  // 断线：状态变为未连接；重连后的 snapshot 事件整体替换本地视图。
  api.callbacks.onWsStatusChange(false);
  assert.equal(scheduler.status, 'not_connected');
  api.callbacks.onWsStatusChange(true);
  emit({ type: 'snapshot', snapshot: snapshot({ status: 'idle', queue: [taskView('b'), taskView('c')] }) });
  assert.equal(scheduler.status, 'idle');
  assert.deepEqual(scheduler.taskQueue.map(t => t.id), ['b', 'c']);
}

// 删除、移动、清空、停止。
{
  const api = createFakeApi();
  const scheduler = new schedulerModule.Scheduler(api);
  api.callbacks.onSchedulerEvent({ type: 'snapshot', snapshot: snapshot({ queue: [taskView('a'), taskView('b'), taskView('c')] }) });
  assert.equal(scheduler.removeTask('missing'), false, '本地不存在的任务不发请求');
  assert.equal(scheduler.removeTask('b'), true);
  scheduler.moveTask(0, 2);
  assert.deepEqual(scheduler.taskQueue.map(t => t.id), ['b', 'c', 'a'], '移动先行更新本地视图');
  scheduler.moveTask(5, 0);
  scheduler.clearQueue();
  await scheduler.stopRunning();
  assert.deepEqual(
    api.calls.filter(([n]) => ['remove', 'move', 'clear', 'stop'].includes(n)),
    [['remove', 'b'], ['move', 0, 2], ['clear'], ['stop']],
    '越界移动不发请求，停止在前序命令之后发送',
  );
  assert.equal(scheduler.paused, true, '停止返回的快照应用到本地视图');

  const rejecting = new schedulerModule.Scheduler(createFakeApi({
    async schedulerStop() { return { success: false, error: '后端在 30 秒内未确认任务结束' }; },
  }));
  await assert.rejects(rejecting.stopRunning(), /30 秒内未确认/);
}

// 错误码 → 提示与处理按钮（文案来自后端）。
{
  const notice = errorHintsModule.noticeFromResponse({
    success: false,
    error: "找不到模拟器（device 'emulator-5554' not found）",
    code: 'EMULATOR_NOT_FOUND',
    hint: '请先打开模拟器',
  });
  assert.deepEqual(notice, {
    code: 'EMULATOR_NOT_FOUND',
    message: "找不到模拟器（device 'emulator-5554' not found）",
    hint: '请先打开模拟器',
    actions: ['reconnect', 'open_settings', 'export_diagnostics'],
  });
  assert.equal(errorHintsModule.noticeFromResponse({ success: false, error: 'x' }), null, '没有错误码时不构造提示');
  assert.deepEqual(errorHintsModule.actionsForCode('DOCK_FULL'), []);
  assert.deepEqual(errorHintsModule.actionsForCode('SOMETHING_NEW'), errorHintsModule.actionsForCode('UNKNOWN'));
  assert.equal(
    errorHintsModule.noticeFromResponse({ detail: '系统还未启动', code: 'SYSTEM_NOT_STARTED', hint: 'h' }).message,
    '系统还未启动',
    'HTTP 错误体使用 detail 作为说明',
  );
}

// 系统启动失败保留错误码与建议；失败的命令与任务以结构化提示上报。
{
  const api = createFakeApi({
    async systemStart() {
      return { success: false, error: '找不到模拟器', code: 'EMULATOR_NOT_FOUND', hint: '请先打开模拟器' };
    },
    async schedulerStart() {
      return { success: false, detail: '系统还未启动', code: 'SYSTEM_NOT_STARTED', hint: '点击重新连接' };
    },
  });
  const scheduler = new schedulerModule.Scheduler(api);
  const notices = [];
  scheduler.setCallbacks({ onErrorNotice: (notice, level) => notices.push([level, notice]) });
  assert.equal(await scheduler.start(), false);
  assert.equal(scheduler.lastStartError.code, 'EMULATOR_NOT_FOUND');
  assert.equal(scheduler.lastStartError.hint, '请先打开模拟器');
  assert.deepEqual(scheduler.lastStartError.actions, ['reconnect', 'open_settings', 'export_diagnostics']);

  scheduler.startConsuming();
  await wait(10);
  assert.equal(notices[0][0], 'warn');
  assert.equal(notices[0][1].message, '开始执行队列失败：系统还未启动');
  assert.equal(notices[0][1].hint, '点击重新连接');

  api.callbacks.onSchedulerEvent({ type: 'queue_change', queue: [taskView('p', { logical_id: 'L9', name: '自动出征·8-5' })], waiting: [], current_task: null });
  api.callbacks.onSchedulerEvent({
    type: 'logical_task_completed',
    logical_id: 'L9',
    success: false,
    error: 'dock is full',
    error_code: 'DOCK_FULL',
    error_hint: '清理船坞',
    counted_round: false,
    reason: 'failed',
  });
  assert.deepEqual(notices[1], ['error', {
    code: 'DOCK_FULL',
    message: '任务「自动出征·8-5」失败：dock is full',
    hint: '清理船坞',
    actions: [],
  }]);

  const ok = new schedulerModule.Scheduler(createFakeApi());
  assert.equal(await ok.start(), true);
  assert.equal(ok.lastStartError, null);
}

// 日志按任务轮次分组：当前轮变化时开始分组，该轮完成时结束。
{
  const callbacks = {};
  let running = null;
  const groups = [];
  const binder = new schedulerBinderModule.SchedulerBinder({
    scheduler: {
      setCallbacks: cb => Object.assign(callbacks, cb),
      get currentRunningTask() { return running; },
    },
    api: { health: async () => ({ success: false }) },
    renderMain: () => {},
    refreshNormalFightRemaining: () => {},
    updateOpsAvailability: () => {},
    updateExpeditionTimer: () => {},
    beginTaskLogGroup: (id, title) => groups.push(['begin', id, title]),
    endTaskLogGroup: (id, success) => groups.push(['end', id, success]),
  });
  binder.bindSchedulerCallbacks();
  const roundTask = (id, remaining) => ({
    id, logicalId: 'L', name: '自动出征·8-5', remainingTimes: remaining, totalTimes: 5, unlimited: false,
  });
  running = roundTask('r1', 5);
  callbacks.onQueueChange([]);
  callbacks.onQueueChange([]);
  callbacks.onTaskCompleted('other', true);
  callbacks.onTaskCompleted('r1', true);
  running = roundTask('r2', 4);
  callbacks.onQueueChange([]);
  callbacks.onTaskCompleted('r2', false);
  running = null;
  callbacks.onQueueChange([]);
  assert.deepEqual(groups, [
    ['begin', 'r1', '任务：自动出征·8-5（第 1/5 轮）'],
    ['end', 'r1', true],
    ['begin', 'r2', '任务：自动出征·8-5（第 2/5 轮）'],
    ['end', 'r2', false],
  ]);
  assert.equal(
    schedulerBinderModule.taskLogGroupTitle({ name: '演习', unlimited: false, totalTimes: 1, remainingTimes: 1 }),
    '任务：演习',
  );
  assert.equal(
    schedulerBinderModule.taskLogGroupTitle({ name: '刷胖次', unlimited: true, totalTimes: 1, remainingTimes: 1 }),
    '任务：刷胖次',
  );
  binder.dispose();
}

// ════════════════════════════════════════
// 2. 自动化任务构建与同步
// ════════════════════════════════════════

const planYaml = [
  'chapter: 9',
  'map: 2',
  'selected_nodes: [A]',
  'endpoint_nodes: [A]',
  'result: S',
  'fleet_id: 3',
  'gap: 4',
  'stop_condition:',
  '  loot_count_ge: 48',
  '  ship_count_ge: 7',
  '',
].join('\n');

function createAutomationHost(overrides = {}) {
  return {
    templateModel: {
      get: () => ({
        id: 'builtin_decisive_6',
        name: '决战',
        type: 'decisive',
        chapter: 6,
        level1: ['系统主力'],
        level2: ['系统替补'],
        use_quick_repair: true,
      }),
    },
    configModel: {
      current: {
        daily_automation: {
          auto_expedition: true,
          auto_exercise: true,
          exercise_fleet_id: 3,
          auto_battle: true,
          battle_type: '困难航母',
          auto_normal_fight: true,
          normal_fight_tasks: [
            { name: 'idle-plan.yaml', source: 'user', fleet_id: 2, times: 99 },
            { name: 'IDLE-plan.yaml', source: 'user', fleet_id: 2, times: 99 },
            { name: 'broken.yaml', source: 'user', fleet_id: 1 },
          ],
        },
        ocr: { ship_name_aliases: {} },
      },
      currentGuiAutomation: {
        expeditionInterval: 20,
        autoDecisive: true,
        decisiveTemplateId: 'system_preset',
        autoLoot: true,
        lootPlanSource: 'system',
        lootPlanId: 'bettle-周常-9-2.yaml',
        lootStopCount: 23,
      },
    },
    ...overrides,
  };
}

const planReads = [];
const repository = {
  readManagedCombatPlan: async (source, file) => {
    planReads.push([source, file]);
    if (file === 'broken.yaml' || file === 'missing-loot.yaml') {
      return { success: false, error: '不存在' };
    }
    return {
      success: true,
      path: `managed://${source}/${file}`,
      runtimePath: `runtime://${source}/${file}`,
      content: planYaml,
    };
  },
  readCombatPlanFile: async () => ({ success: false }),
};

{
  const host = createAutomationHost();
  const loader = new scheduledTaskLoaderModule.ScheduledTaskLoader(host, repository);
  const normalFight = await loader.buildNormalFightTasks();
  assert.equal(normalFight.length, 1, '重复配置去重，加载失败的计划被跳过');
  assert.deepEqual(
    planReads.filter(([, file]) => file !== 'broken.yaml'),
    [['user', 'idle-plan.yaml']],
    '每个计划只读取一次',
  );
  const [task] = normalFight;
  assert.equal(task.plan_name, 'idle-plan.yaml', '额度键使用设置里的计划名');
  assert.equal(task.source, 'user');
  assert.equal(task.fleet_id, 2);
  assert.equal(task.times, 99);
  assert.equal(task.request.times, 1, '自动出征每次只执行一轮');
  assert.equal(task.request.plan_id, 'runtime://user/idle-plan.yaml', '使用展开舰队引用后的运行时计划');
  assert.deepEqual(task.endpoint_nodes, ['A']);
  assert.equal(task.result, 'S');
  assert.deepEqual(task.stop_condition, { loot_count_ge: 48, ship_count_ge: 7 });

  const loot = await loader.buildLootTask('system', 'bettle-周常-9-2.yaml');
  assert.match(loot.name, /^自动刷胖次·/);
  assert.equal(loot.request.type, 'normal_fight');
  assert.equal(loot.request.times, 1);
  assert.equal(loot.request.gap, 4);
  assert.equal(loot.gap, 4);
  assert.equal(loot.request.plan.fleet_id, 3);
  await assert.rejects(loader.buildLootTask('system', 'missing-loot.yaml'), /不存在/);

  const presetDecisive = await loader.buildDecisiveTask('system_preset');
  assert.equal(presetDecisive.name, '自动决战·系统预设');
  assert.equal(presetDecisive.request.chapter, 6);
  assert.equal(presetDecisive.request.decisive_rounds, 1);
}

{
  const pushed = [];
  const host = createAutomationHost();
  host.api = {
    async schedulerUpdateAutomation(config) {
      pushed.push(config);
      return { success: true, data: config };
    },
  };
  const loader = new scheduledTaskLoaderModule.ScheduledTaskLoader(host, repository);
  const sync = new automationSyncModule.AutomationSync(host, loader, 60_000);
  await sync.sync();
  assert.equal(pushed.length, 1);
  const config = pushed[0];
  assert.equal(config.auto_expedition, true);
  assert.equal(config.expedition_interval_minutes, 20);
  assert.equal(config.auto_exercise, true);
  assert.equal(config.exercise_fleet_id, 3);
  assert.equal(config.auto_battle, true);
  assert.equal(config.battle_type, '困难航母');
  assert.equal(config.auto_normal_fight, true);
  assert.equal(config.normal_fight_tasks.length, 1);
  assert.equal(config.auto_decisive, true);
  assert.equal(config.decisive_task.name, '自动决战·系统预设');
  assert.equal(config.auto_loot, true);
  assert.equal(config.loot_stop_count, 23);

  // 计划加载失败时关闭对应自动项，而不是推送空任务。
  host.configModel.currentGuiAutomation.lootPlanId = 'missing-loot.yaml';
  host.templateModel = { get: () => null };
  const failingLoader = new scheduledTaskLoaderModule.ScheduledTaskLoader(host, repository);
  const failingSync = new automationSyncModule.AutomationSync(host, failingLoader, 60_000);
  const failing = await failingSync.buildConfig();
  assert.equal(failing.auto_loot, false);
  assert.equal(failing.loot_task, null);
  assert.equal(failing.auto_decisive, false);
  assert.equal(failing.decisive_task, null);

  // 后端不可达时同步静默跳过，不抛出。
  host.api = { async schedulerUpdateAutomation() { throw new Error('fetch failed'); } };
  await failingSync.sync();
  sync.dispose();
  failingSync.dispose();
}

// ════════════════════════════════════════
// 3. 决战请求构建与舰名转换
// ════════════════════════════════════════

assert.deepEqual(
  automaticDecisive.buildAutomaticDecisivePlanRequest({
    chapter: 5,
    useQuickRepair: false,
    level1: [' 当前主力 ', ''],
    level2: ['当前替补'],
  }),
  {
    type: 'decisive',
    chapter: 5,
    decisive_rounds: 1,
    use_quick_repair: false,
    level1: ['当前主力'],
    level2: ['当前替补'],
  },
);
assert.deepEqual(
  automaticDecisive.buildAutomaticDecisivePresetRequest({
    id: 'custom-decisive',
    name: '自定义决战',
    type: 'decisive',
    chapter: 4,
    level1: ['模板主力'],
    level2: ['模板替补'],
    flagship_priority: ['旗舰优先'],
    use_quick_repair: true,
  }),
  {
    type: 'decisive',
    chapter: 4,
    decisive_rounds: 1,
    use_quick_repair: true,
    level1: ['模板主力'],
    level2: ['模板替补'],
    flagship_priority: ['旗舰优先'],
  },
);

{
  const decisiveYaml = level2 => [
    'task_type: decisive',
    'chapter: 5',
    'level1: [当前主力·改]',
    `level2: [${level2}]`,
    'flagship_priority: [当前主力·改]',
    'use_quick_repair: true',
    '',
  ].join('\n');
  globalThis.window = {
    electronBridge: {
      getShipLibraryManifest: async () => ({
        ships: [
          { name: '当前主力·改', search_name: '当前主力' },
          { name: '当前替补', search_name: '当前替补' },
        ],
      }),
      readDailyPlan: async (source, file) => ({
        success: true,
        path: `daily://${source}/${file}`,
        content: decisiveYaml('未收录舰名'),
      }),
    },
  };
  const queued = [];
  const host = {
    scheduler: { addTask: (...args) => { queued.push(args); } },
    getShipNameAliases: () => ({}),
    renderMain: () => {},
  };
  const cases = [
    { source: 'user', expected: { level1: ['当前主力'], level2: ['未收录舰名'], flagship_priority: ['当前主力'] } },
    { source: 'system', expected: { level1: ['当前主力·改'], level2: ['未收录舰名'], flagship_priority: ['当前主力·改'] } },
  ];
  for (const { source, expected } of cases) {
    await queueLoaderModule.loadDailyPlanToQueue({
      plan: {
        source,
        file: `decisive-${source}.yaml`,
        name: `${source} 决战`,
        taskType: 'decisive',
        times: 1,
        chapter: 5,
        useQuickRepair: true,
      },
      times: 1,
      useQuickRepair: true,
    }, host);
    const request = queued.at(-1)[2];
    assert.deepEqual({
      level1: request.level1,
      level2: request.level2,
      flagship_priority: request.flagship_priority,
    }, expected, `${source} 日常决战舰名转换错误`);
  }
}

console.log('scheduler domain tests passed');
process.exit(0);
