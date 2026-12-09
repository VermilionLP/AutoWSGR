/** 验证出征计划编辑期校验规则。 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const result = esbuild.buildSync({
  stdin: {
    contents: [
      "export { validateCombatPlan } from './src/controller/plan/planValidation.ts';",
      "export { PlanModel } from './src/model/PlanModel.ts';",
    ].join('\n'),
    loader: 'ts',
    resolveDir: process.cwd(),
    sourcefile: 'plan-validation-test-entry.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  loader: { '.json': 'json' },
});
const module = { exports: {} };
new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
const { validateCombatPlan, PlanModel } = module.exports;

const mapData = {
  A: { type: 'Normal', detour: false, night: false, position: [0, 0], next: ['B'] },
  B: { type: 'Normal', detour: true, night: false, position: [0, 0], next: ['C'] },
  C: { type: 'Boss', detour: false, night: false, position: [0, 0], next: [] },
};
const plan = yaml => PlanModel.fromYaml(yaml, 'test.yaml');
const messages = issues => issues.map(issue => `${issue.level}:${issue.message}`);
const slot = name => ({ primary: { name }, candidates: [] });

// 正常计划没有问题。
assert.deepEqual(
  validateCombatPlan(plan('chapter: 7\nmap: 4\nselected_nodes: [A, C]\nfleet_id: 1\n'), mapData, []),
  [],
);

// 只有起点：一定无法运行。
assert.match(
  messages(validateCombatPlan(plan('chapter: 7\nmap: 4\nselected_nodes: ["0"]\n'), mapData, [])).join(),
  /^error:路线只包含起点/,
);

// 节点不在地图上（选中、终点和节点参数都检查），大小写不敏感，起点 0 不算。
const unknown = validateCombatPlan(
  plan('chapter: 7\nmap: 4\nselected_nodes: ["0", a, X]\nendpoint_nodes: [Y]\nnode_args:\n  Z: {formation: 2}\n'),
  mapData,
  [],
);
assert.deepEqual(messages(unknown), ['error:节点 X、Y、Z 不在地图 7-4 上，请删除或重新选择']);

// 地图数据未加载时不做节点检查。
assert.deepEqual(validateCombatPlan(plan('chapter: 7\nmap: 4\nselected_nodes: [X]\n'), null, []), []);

// 非迂回点设置迂回：警告。
assert.deepEqual(
  messages(validateCombatPlan(
    plan('chapter: 7\nmap: 4\nselected_nodes: [A, B]\nnode_args:\n  A: {detour: true}\n  B: {detour: true}\n'),
    mapData,
    [],
  )),
  ['warning:节点 A 不是迂回点，设置的迂回不会生效'],
);

// 出击舰队超出 1–4。
assert.match(
  messages(validateCombatPlan(plan('chapter: 7\nmap: 4\nselected_nodes: [A]\nfleet_id: 5\n'), mapData, [])).join(),
  /^error:出击舰队 5 无效/,
);

// 舰队方案被删除：有副本只警告，没有副本报错。
const bindings = [
  { index: 0, name: '主力', source: 'user', ships: [slot('胡德')] },
  { index: 1, name: '已删有副本', source: 'deleted', ships: [slot('俾斯麦'), { candidates: [] }] },
  { index: 2, name: '已删无副本', source: 'deleted', ships: [{ candidates: [] }] },
];
assert.deepEqual(
  messages(validateCombatPlan(plan('chapter: 7\nmap: 4\nselected_nodes: [A]\n'), mapData, bindings)),
  [
    'error:编队「已删无副本」已不存在：请在「编队配置」中移除或重新选择',
    'warning:舰队方案「已删有副本」已被删除，将使用计划里保存的副本',
  ],
);

console.log('plan validation tests passed');
