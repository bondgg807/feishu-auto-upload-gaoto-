/**
 * 打包前自检 — 纯 Node，不启动 Electron
 *
 * 为什么要有它：Windows 和 macOS 共用这一份源码，平台差异靠 process.platform
 * 分支处理（约 12 处）。改 Mac 相关的东西时有可能顺手碰坏 Windows 那条路径 ——
 * 比如数据目录就是两边共用一个 getter。这个脚本把两个平台的关键取值都算一遍，
 * 对不上就让打包失败，不至于发出去才发现。
 *
 * 用法：node check.js        （build.js 会自动先跑一遍）
 */
'use strict';
const path = require('path');

// ---- 让 require('electron') 不报错 ----
const Module = require('module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === 'electron') return 'electron-stub';
  return origResolve.call(this, req, ...rest);
};
require.cache['electron-stub'] = {
  id: 'electron-stub', filename: 'electron-stub', loaded: true,
  exports: {
    app: null, BrowserWindow: class {}, WebContentsView: class {},
    ipcMain: { handle() {}, on() {} }, dialog: {}, Tray: class {},
    Menu: {}, nativeImage: {}, shell: {},
  },
};

let failed = 0;
function check(label, actual, expect) {
  const ok = typeof expect === 'function' ? expect(actual) : actual === expect;
  if (!ok) failed++;
  console.log(`  ${ok ? '✓' : '✗'} ${label}`);
  if (!ok) console.log(`      实得: ${JSON.stringify(actual)}`);
}

// 临时把 process 伪装成目标平台
function asPlatform(platform, execPath, fn) {
  const p0 = process.platform, e0 = process.execPath, h0 = process.env.HOME;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'execPath', { value: execPath, configurable: true });
  if (platform === 'darwin') process.env.HOME = '/Users/tester';
  try { return fn(); } finally {
    Object.defineProperty(process, 'platform', { value: p0, configurable: true });
    Object.defineProperty(process, 'execPath', { value: e0, configurable: true });
    if (h0 === undefined) delete process.env.HOME; else process.env.HOME = h0;
  }
}

const core = require('./core');
const upload = require('./upload');

console.log('=== 数据目录 ===');
// 开发态：源码目录下的 data（此时 setApp 还没调用，isPackaged 为假）
check('开发态 → 源码目录下 data',
  core.CONFIG.dataDir, path.join(__dirname, 'data'));

core.setApp({ isPackaged: true, getPath: () => '/Users/tester' });

// Windows 新安装版使用 AppData，旧便携版保留既有数据位置。
asPlatform('win32', 'C:\\飞书自动上传\\飞书自动上传.exe', () => {
  const fs = require('fs');
  const originalExists = fs.existsSync;
  core.setApp({ isPackaged: true, getPath: () => 'C:\\Users\\tester\\AppData\\Roaming' });
  try {
    fs.existsSync = () => false;
    check('Windows 新安装 → 用户 AppData', core.CONFIG.dataDir,
      'C:\\Users\\tester\\AppData\\Roaming\\飞书自动上传');
    fs.existsSync = file => file === 'C:\\飞书自动上传\\data\\config.json';
    check('Windows 旧便携版 → 沿用原数据', core.CONFIG.dataDir, 'C:\\飞书自动上传\\data');
    fs.existsSync = file => file === 'C:\\飞书自动上传\\data\\electron-data';
    check('Windows 旧登录目录 → 保留会话', core.CONFIG.dataDir, 'C:\\飞书自动上传\\data');
  } finally {
    fs.existsSync = originalExists;
    core.setApp({ isPackaged: true, getPath: () => '/Users/tester' });
  }
});

// macOS：必须在包体外。写进 .app 会破坏签名，而且包体常常只读 ——
// 1.6.6 之前就是这个毛病，建目录失败导致 setupIPC 整段跳过
asPlatform('darwin', '/Applications/飞书自动上传.app/Contents/MacOS/飞书自动上传', () => {
  const d = core.CONFIG.dataDir;
  check('macOS → 用户目录 Application Support', d,
    v => /Library[\\/]Application Support/.test(v));
  check('macOS → 不在 .app 包体内', d, v => !/\.app[\\/]/.test(v));
});

console.log('\n=== 行操作修饰键 ===');
asPlatform('win32', 'C:\\x.exe', () => {
  const c = upload.comboCandidates();
  check('Windows → 只用 Control+Alt',
    c, v => v.length === 1 && v[0].join('+') === 'Control+Alt');
});
asPlatform('darwin', '/x', () => {
  const insert = upload.insertRowComboCandidates();
  const remove = upload.deleteRowComboCandidates();
  check('macOS → 插入行使用 Control+Shift',
    insert, v => v.length === 1 && v[0].join('+') === 'Control+Shift');
  check('macOS → 删除行使用 Meta+Alt',
    remove, v => v.length === 1 && v[0].join('+') === 'Meta+Alt');
});

console.log('\n=== 文件名分类（两平台共用，回归保护）===');
const cases = [
  ['1110-LM-示例部门-【AI前贴】【AI混剪】3.mp4', '混剪', '3', 'D'],
  ['1110-LM-示例部门【B】【混剪】【AI前贴】啥价-示例作者.mp4', '普通', 'B', 'D'],
  ['1110-LM-示例部门-【A】【二剪】备忘录大字报-张成成.mp4', '普通', 'A', 'D'],
  ['1110-LM-示例部门视频号-【A】【二剪】备忘录大字报-张成成.mp4', '普通', 'A', 'E'],
  ['（修改1）1110-ZKY-示例账号99视频号【A】【课】【ai口播】不要问-示例作者.mp4', '修改', 'A', 'E'],
  ['1109-abc-IP示例账号【A】【通投】原谅-a.mp4', '普通', 'A', 'D'],
  ['（修改1）1204abc-示例部门【A】【AI口播-真】【期末】努力程度-示例作者.mp4', '修改', 'A', 'D'],
  ['（修改1）1204-abc-示例部门【A】【AI口播-真】【期末】努力程度-示例作者.mp4', '修改', 'A', 'D'],
  ['1205-abc-IP示例账号【A-通投-信息差】【AI口播】中考-降分-示例作者.mp4', '普通', 'A', 'D'],
];
for (const [name, block, variant, col] of cases) {
  const c = upload.classifyFile(name);
  check(`${name.slice(0, 34)}… → ${block}/${variant}/${col}列`,
    c && `${c.block}|${c.variant}|${c.col}`, `${block}|${variant}|${col}`);
}

// 无平台版与视频号版必须同组同版本、不同列 —— 这样才会并排在同一行
const a = upload.classifyFile('1110-LM-示例部门-【A】【二剪】备忘录大字报-张成成.mp4');
const b = upload.classifyFile('1110-LM-示例部门视频号-【A】【二剪】备忘录大字报-张成成.mp4');
check('D 列版与 E 列版并排同一行',
  `${a.groupKey}|${a.variant}|${a.block}` === `${b.groupKey}|${b.variant}|${b.block}` && a.col !== b.col,
  true);
const prefixCompact = upload.classifyFile('（修改1）1204abc-示例部门【A】【AI口播-真】【期末】努力程度-示例作者.mp4');
const prefixDashed = upload.classifyFile('（修改1）1204-abc-示例部门【A】【AI口播-真】【期末】努力程度-示例作者.mp4');
check('1204abc 与 1204-abc 两种前缀归入同一账号关键词',
  prefixCompact.groupKey === prefixDashed.groupKey, true);
const hyphenTheme = upload.classifyFile('1205-abc-IP示例账号【A-通投-信息差】【AI口播】中考-降分-示例作者.mp4');
check('标签内含 A 版本、主题保留连字符并剥离署名',
  hyphenTheme && `${hyphenTheme.variant}|${hyphenTheme.theme}`, 'A|中考-降分');

const numberedA = upload.classifyFile('1215-abc-IP示例账号【A-通投-AI口播-106】-示例作者 .mp4');
const numberedB = upload.classifyFile('1215-abc-IP示例账号【B-ai前贴-通投-AI口播-106】-示例作者 .mp4');
const numberedOther = upload.classifyFile('1215-abc-IP示例账号【A-通投-AI口播-清水-105】-示例作者 .mp4');
check('无外部主题时，105 和 106 不会互相覆盖', numberedA.groupKey !== numberedOther.groupKey, true);
check('同一编号 A/B 归为同组', numberedA.groupKey === numberedB.groupKey, true);

console.log('\n=== 版式行号 ===');
// 新块插在中间时要插 2 行（内容行 + 块间分隔空行）
{
  const L = upload.emptyLayout();
  for (const f of ['1109-abc-IP甲【A】【通投】主题-x.mp4', '1109-abc-IP甲混剪1.mp4']) {
    const c = upload.classifyFile(f);
    upload.registerInLayout(L, c);
    upload.recordInLayout(L, c, f);
  }
  const before = upload.computeRows(L);
  const c = upload.classifyFile('1109-abc-（修改）IP甲【A】【通投】别的-y.mp4');
  const { key } = upload.registerInLayout(L, c);
  const after = upload.computeRows(L);
  check('新块插中间 → 行数增量为 2',
    after.lastRow - before.lastRow, 2);
  check('目标行落在混剪之前',
    after.rows.get(key) < after.rows.get([...after.rows.keys()].find(k => k.startsWith('混剪'))),
    true);
}

console.log('');
if (failed) {
  console.error(`✗ 自检未通过：${failed} 项失败`);
  process.exit(1);
}
console.log('✓ 自检全部通过');
