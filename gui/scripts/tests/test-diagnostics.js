/**
 * 诊断包：收集范围、时间窗口、截图开关与用户名脱敏。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const {
  DiagnosticsService,
} = require('../../dist/electron/services/DiagnosticsService.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autowsgr-diagnostics-'));
const home = path.join(root, 'Users', '张三');
const homeForward = home.split(path.sep).join('/');
const homeJsonEscaped = home.split(path.sep).join('\\\\');
const userData = path.join(root, 'userData');
const appRoot = path.join(root, 'app');
const now = new Date('2026-12-09T12:00:00');

function write(file, content, ageDays = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const time = new Date(now.getTime() - ageDays * 24 * 3600 * 1000);
  fs.utimesSync(file, time, time);
}

(async () => {
  try {
    write(path.join(userData, 'logs', 'gui_2026-12-09.debug.log'), `配置目录: ${path.join(home, 'AppData')}\n`);
    write(path.join(userData, 'logs', 'gui_2026-12-01.debug.log'), 'old', 8);
    write(path.join(userData, 'usersettings.yaml'), `log:\n  root: ${homeForward}/logs\n`);
    write(path.join(userData, 'gui_settings.json'), JSON.stringify({ python_path: path.join(home, 'py.exe') }));
    write(path.join(appRoot, 'logs', '2026-12-09_10-00-00', 'autowsgr.log'), 'backend line\n');
    for (let i = 0; i < 25; i += 1) {
      write(
        path.join(appRoot, 'logs', 'images', `shot-${String(i).padStart(2, '0')}.png`),
        Buffer.from([i]),
        i / 100,
      );
    }

    const service = new DiagnosticsService({
      userDataRoot: () => userData,
      appRoot: () => appRoot,
      appVersion: () => '3.0.0',
      bundledBackend: () => ({ autowsgr_version: '2.3.1', commit: 'abc' }),
      homeDir: home,
      now: () => now,
    });

    assert.equal(service.archiveFileName(), 'AutoWSGR-诊断-20261209-1200.zip');
    assert.equal(
      service.sanitize(`${home}|${homeForward}|${homeJsonEscaped}`),
      '%USERPROFILE%|%USERPROFILE%|%USERPROFILE%',
      '原生路径、正斜杠路径和 JSON 转义路径都要替换',
    );

    const basic = await service.createArchive({
      includeScreenshots: false,
      schedulerSnapshot: { queue: [], note: path.join(home, 'x') },
    });
    const basicZip = await JSZip.loadAsync(basic.content);
    const names = Object.keys(basicZip.files).filter(name => !basicZip.files[name].dir).sort();
    assert.deepEqual(names, [
      'backend-logs/2026-12-09_10-00-00/autowsgr.log',
      'config/gui_settings.json',
      'config/usersettings.yaml',
      'gui-logs/gui_2026-12-09.debug.log',
      'info.json',
      'scheduler-snapshot.json',
    ], '只收集 3 天内的日志，默认不带截图');
    for (const name of names) {
      const text = await basicZip.file(name).async('string');
      assert.equal(text.includes('张三'), false, `${name} 中的用户名必须被替换`);
    }
    const info = JSON.parse(await basicZip.file('info.json').async('string'));
    assert.equal(info.gui_version, '3.0.0');
    assert.deepEqual(info.bundled_backend, { autowsgr_version: '2.3.1', commit: 'abc' });
    assert.equal(info.includes_screenshots, false);

    const withShots = await service.createArchive({ includeScreenshots: true });
    const shotZip = await JSZip.loadAsync(withShots.content);
    const shots = Object.keys(shotZip.files)
      .filter(name => name.startsWith('screenshots/') && !shotZip.files[name].dir);
    assert.equal(shots.length, 20, '最多附带 20 张最近的截图');
    assert.ok(shots.includes('screenshots/images/shot-00.png'), '按修改时间取最新的截图');
    assert.equal(shots.includes('screenshots/images/shot-24.png'), false);
    assert.equal(
      Object.keys(shotZip.files).includes('scheduler-snapshot.json'),
      false,
      '没有快照（后端不可达）时不写快照文件',
    );

    console.log('diagnostics tests passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
