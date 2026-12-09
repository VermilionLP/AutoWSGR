/** 验证总览页“最近计划”的记录、去重、持久化和全局快捷键解析。 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const result = esbuild.buildSync({
  stdin: {
    contents: [
      "export { QuickLaunchController } from './src/controller/app/QuickLaunchController.ts';",
      "export { shortcutForKey } from './src/view/main/NavigationView.ts';",
      "export { LiveFleetPoller, liveFleetFromContext } from './src/controller/app/LiveFleetPoller.ts';",
      "export { CurrentFleetController } from './src/controller/app/CurrentFleetController.ts';",
    ].join('\n'),
    loader: 'ts',
    resolveDir: process.cwd(),
    sourcefile: 'overview-test-entry.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  loader: { '.json': 'json' },
});
const module = { exports: {} };
new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
const {
  QuickLaunchController,
  shortcutForKey,
  LiveFleetPoller,
  liveFleetFromContext,
  CurrentFleetController,
} = module.exports;

// ── 最近计划 ──
const stored = new Map([['recentBattlePlans', '[{"file":"old.yaml","name":"旧计划","source":"user","kind":"battle","times":3},{"bad":1}]']]);
const storage = {
  get: key => stored.get(key) ?? null,
  set: (key, value) => stored.set(key, value),
  remove: key => stored.delete(key),
};
const view = { rendered: [], render(items) { this.rendered = items; } };
const controller = new QuickLaunchController(
  { scheduler: {}, getShipNameAliases: () => ({}), renderMain() {}, startQueue() {} },
  view,
  storage,
);
controller.render();
assert.deepEqual(view.rendered, [{ name: '旧计划', times: 3, system: false }], '无效记录被忽略');

const ref = (file, name, source = 'user') => ({ source, file, kind: 'battle', name, times: 1 });
for (let index = 1; index <= 6; index += 1) controller.record(ref(`p${index}.yaml`, `计划${index}`));
assert.deepEqual(view.rendered.map(item => item.name), ['计划6', '计划5', '计划4', '计划3', '计划2'], '最多保留 5 个，最近的在前');
controller.record(ref('p3.yaml', '计划3'));
assert.deepEqual(view.rendered.map(item => item.name), ['计划3', '计划6', '计划5', '计划4', '计划2'], '重复计划移到最前');
controller.record(ref('p3.yaml', '系统计划3', 'system'));
assert.equal(view.rendered[0].system, true, '来源不同视为不同计划');
assert.equal(JSON.parse(stored.get('recentBattlePlans')).length, 5);
view.onRemove(0);
assert.equal(view.rendered[0].name, '计划3');

// ── 快捷键 ──
const key = (keyName, extra = {}) => ({ key: keyName, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: null, ...extra });
assert.deepEqual(shortcutForKey(key('1', { ctrlKey: true }), false), { kind: 'page', pageId: 'main' });
assert.deepEqual(shortcutForKey(key('3', { ctrlKey: true }), false), { kind: 'page', pageId: 'logs' });
assert.deepEqual(shortcutForKey(key('Enter', { ctrlKey: true }), false), { kind: 'start-queue' });
assert.deepEqual(shortcutForKey(key('k', { ctrlKey: true }), false), { kind: 'pick-plan' });
assert.deepEqual(shortcutForKey(key('Escape'), false), { kind: 'stop-task' });
assert.equal(shortcutForKey(key('Escape', { target: { tagName: 'INPUT' } }), false), null, '输入框里的 Esc 不停止任务');
assert.equal(shortcutForKey(key('Escape'), true), null, '弹窗打开时 Esc 交给弹窗');
assert.equal(shortcutForKey(key('Enter', { ctrlKey: true }), true), null);
assert.equal(shortcutForKey(key('1'), false), null);
assert.equal(shortcutForKey(key('1', { ctrlKey: true, altKey: true }), false), null);

console.log('overview tests passed');

// ── 当前任务的实时舰队 ──
const contextData = {
  dropped_ship_count: 0,
  dropped_loot_count: 0,
  quick_repair_used: 0,
  current_page: null,
  active_fleet_id: 2,
  active_fleet_updated_at: 1000,
  fleets: [
    { fleet_id: 1, ships: [{ name: '无关', level: 1, damage_state: 0 }], size: 1, has_severely_damaged: false },
    {
      fleet_id: 2,
      ships: [
        { name: '胡德', level: 110, damage_state: 0 },
        { name: '', level: 95, damage_state: 1 },
        { name: '山城', level: 0, damage_state: 2 },
      ],
      size: 3,
      has_severely_damaged: true,
    },
  ],
};
assert.deepEqual(liveFleetFromContext(contextData, 900), [
  { name: '胡德', level: 110, damage: 'normal' },
  { name: '', level: 95, damage: 'moderate' },
  { name: '山城', level: 0, damage: 'severe' },
]);
assert.equal(liveFleetFromContext(contextData, 1001), null, '本次任务开始前的出击数据不展示');
assert.equal(liveFleetFromContext({ ...contextData, active_fleet_id: null }, 0), null);

const fleetCtrl = new CurrentFleetController({ getShipLibraryManifest: async () => null });
const request = { type: 'normal_fight', plan: { fleet: ['胡德', '扶桑', '山城'] } };
assert.deepEqual(
  fleetCtrl.resolve(request).map(ship => ship.name),
  ['胡德', '扶桑', '山城'],
  '未出击时展示计划舰队',
);
const liveShips = liveFleetFromContext(contextData, 0);
const resolved = fleetCtrl.resolve(request, liveShips);
assert.deepEqual(
  resolved.map(ship => [ship.name, ship.level, ship.damage]),
  [['胡德', 110, 'normal'], ['扶桑', 95, 'moderate'], ['山城', undefined, 'severe']],
  '实时舰队缺舰名时用计划同位置舰名补',
);
assert.deepEqual(
  fleetCtrl.resolve({ type: 'campaign', plan: {} }, [{ name: '', level: 80, damage: 'normal' }])
    .map(ship => [ship.name, ship.level, ship.damage]),
  [['', 80, 'normal']],
  '战役没有舰名时仍展示位置和血量',
);

{
  let calls = 0;
  let changes = 0;
  let now = 2_000_000;
  const poller = new LiveFleetPoller(
    { gameContext: async () => { calls += 1; return { success: true, data: { ...contextData, active_fleet_updated_at: now / 1000 } }; } },
    () => { changes += 1; },
    () => now,
  );
  poller.sync('task-1');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 1);
  assert.equal(changes, 1);
  assert.equal(poller.current?.length, 3);
  poller.sync('task-1');
  assert.equal(calls, 1, '同一任务不重复启动轮询');
  poller.sync(null);
  assert.equal(poller.current, null, '任务结束后清空实时舰队');
  poller.dispose();
}

console.log('live fleet tests passed');
