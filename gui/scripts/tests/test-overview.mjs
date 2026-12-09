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
const { QuickLaunchController, shortcutForKey } = module.exports;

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
