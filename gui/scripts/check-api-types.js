/**
 * 校验 src/types/api.generated.ts 与 ../contracts/openapi.json 一致。
 * 后端接口变化后运行 `npm run gen:api-types` 并提交结果。
 */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guiRoot = path.resolve(__dirname, '..');
const committed = path.join(guiRoot, 'src', 'types', 'api.generated.ts');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'autowsgr-api-types-'));
const regenerated = path.join(temporary, 'api.generated.ts');

try {
  const cli = path.join(guiRoot, 'node_modules', 'openapi-typescript', 'bin', 'cli.js');
  const result = spawnSync(
    process.execPath,
    [
      cli,
      path.join(guiRoot, '..', 'contracts', 'openapi.json'),
      '--default-non-nullable',
      'false',
      '-o',
      regenerated,
    ],
    { cwd: guiRoot, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const normalize = text => text.replace(/\r\n/g, '\n');
  assert.equal(
    normalize(fs.readFileSync(committed, 'utf8')),
    normalize(fs.readFileSync(regenerated, 'utf8')),
    'src/types/api.generated.ts 已过期，请运行 npm run gen:api-types 并提交结果',
  );
  console.log('API types are up to date with contracts/openapi.json');
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
