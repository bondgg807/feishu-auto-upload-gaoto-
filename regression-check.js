'use strict';

// 离线回归，不连接飞书，不上传文件，不读写用户配置。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function load(name, dependencies, append = '') {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, name), 'utf8') + append, {
    module, exports: module.exports, console, process,
    require: id => dependencies[id] || require(id),
    setTimeout, clearTimeout, Buffer, URL,
  }, { filename: name });
  return module.exports;
}

const logs = [];
const core = {
  CONFIG: { pollInterval: 0, maxRetries: 0, retryDelays: [], selectors: { dropCanvas: 'canvas' } },
  sleep: async () => {}, sendLog: (type, message) => logs.push(message),
  sendFloatProgress() {}, sendFloatStatus() {}, sendStatus() {}, saveState() {},
  getTodayMD: () => '12.15', getDatePrefix: () => '1215', createDailyFolders() {},
  stopRequested: false, monitoring: true, seen: {}, playwrightCtx: {},
};
const browser = { ensureBrowser: async () => {}, dismissOverwriteDialog: async () => {}, healthCheck: async () => {} };
const upload = load('upload.js', { './core': core, './browser': browser }, `
module.exports.setTestFunctions = f => {
  if (f.readCellAt) readCellAt = f.readCellAt;
  if (f.selectWholeRow) selectWholeRow = f.selectWholeRow;
  if (f.locateNameBoxIndex) locateNameBoxIndex = f.locateNameBoxIndex;
  if (f.navigateToCell) navigateToCell = f.navigateToCell;
};`);

async function checkManualRetry(directory, refreshFails) {
  const names = ['失败', '已成功', '无法分类', '上传中', '已移走'];
  const files = names.map(name => path.join(directory, `${name}.mp4`));
  const keys = files.map(file => file.replace(/\\/g, '/'));
  const failed = { skipped: true, reason: 'row_alloc_failed', attempts: 3, quietedAt: 'fixture' };
  const success = { cell: 'D3' };
  const invalid = { skipped: true, reason: 'classify_failed', attempts: 3 };
  const missing = { ...failed };
  core.state = { layout: null, lastDate: '12.15', usedRows: 3, processedFiles: {
    [keys[0]]: failed, [keys[1]]: success, [keys[2]]: invalid, [keys[4]]: missing,
  } };
  core.getTodayDir = () => directory;
  core.stopRequested = false;
  core.monitoring = true;
  core.playwrightCtx = {};
  core.seen = {};
  core.CONFIG.pollInterval = 1;
  core.sleep = async () => { core.stopRequested = true; };

  const events = [];
  let finishCurrent;
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const fakeUpload = { ...upload, uploadOneFile: async file => {
    if (file === files[3]) {
      events.push('current-start');
      await new Promise(resolve => { finishCurrent = resolve; notifyStarted(); });
      events.push('current-done');
    } else {
      assert.equal(file, files[0], '只重新尝试当前目录内的失败项');
      events.push('retry');
      core.stopRequested = true;
    }
    return { success: true, cls: { block: '普通', theme: '测试', variant: 'A', platform: 'IP' }, cell: 'D4' };
  } };
  const fakeBrowser = { ...browser, refreshTableForRetry: async () => {
    events.push('refresh');
    assert.equal(failed.attempts, 3, '恢复连接前保留失败计数');
    if (refreshFails) throw new Error('表格断开');
  } };
  const monitor = load('monitor.js', { './core': core, './browser': fakeBrowser, './upload': fakeUpload }, `
waitForStable = async () => true;
needsRename = () => false;
renameIfNeeded = async f => f;
findVideoFiles = () => ${JSON.stringify(files.slice(0, 4))};
`);
  for (const file of files.slice(0, 4)) fs.writeFileSync(file, 'fixture');
  const running = monitor.monitorLoop();
  await started;
  const retry = monitor.requestFailedRetry();
  assert.equal(monitor.requestFailedRetry().success, false, '同一时间只接受一次请求');
  assert.deepEqual(events, ['current-start'], '当前上传结束前不刷新表格');
  finishCurrent();
  const result = await retry;
  await running;
  assert.equal(result.success, !refreshFails);
  assert.deepEqual(events, refreshFails ? ['current-start', 'current-done', 'refresh']
    : ['current-start', 'current-done', 'refresh', 'retry']);
  assert.equal(core.state.processedFiles[keys[1]], success, '成功记录保持原样');
  assert.equal(core.state.processedFiles[keys[2]], invalid, '分类失败项不重试');
  assert.equal(missing.attempts, 3, '已移走的文件不重试');
  if (refreshFails) {
    assert.equal(failed.attempts, 3, '恢复失败时保留失败记录');
    assert.equal(failed.quietedAt, 'fixture');
  } else {
    assert.equal(core.state.processedFiles[keys[0]].cell, 'D4');
  }
}

async function run() {
  const first = upload.classifyFile('1215-abc-IP示例账号【A-通投-AI口播-106】-署名 .mp4');
  const other = upload.classifyFile('1215-abc-IP示例账号【A-通投-AI口播-清水-105】-署名 .mp4');
  const variant = upload.classifyFile('1215-abc-IP示例账号【B-ai前贴-通投-AI口播-106】-署名 .mp4');
  assert.notEqual(first.groupKey, other.groupKey, '不同编号不能相互覆盖');
  assert.equal(first.groupKey, variant.groupKey, '相同编号 A/B 保持同组');
  assert.equal(first.theme, '编号106');
  assert.equal(variant.variant, 'B');
  assert.equal(upload.classifyFile('1215-abc-IP示例账号【A-通投】三样-作者.mp4').theme, '三样');
  const occupantClass = { block: '修改', groupKey: '账号|主题', variant: 'A', col: 'D' };
  const occupantLayout = { 修改: { groups: { '账号|主题': { variants: { A: { D: '旧版视频.mp4' } } } } } };
  assert.equal(upload.cellContentMatchesLayout(occupantLayout, occupantClass, '旧版视频.mp4'), true,
    '同一分类单元格允许新版本覆盖旧文件');
  assert.equal(upload.cellContentMatchesLayout(occupantLayout, occupantClass, '其他分类视频.mp4'), false,
    '其他分类的视频占位时阻止误覆盖');
  const newSlotClass = { block: '修改', groupKey: '账号|主题', variant: 'B', col: 'D' };
  assert.equal(upload.cellContentMatchesLayout(occupantLayout, newSlotClass, ''), true,
    '新分类的目标格为空时允许上传');
  assert.equal(upload.cellContentMatchesLayout(occupantLayout, newSlotClass, '其他分类视频.mp4'), false,
    '新分类目标格已有内容时阻止错位覆盖');

  let reads = 0;
  const anchor = { col: 'D', row: 7, value: '原视频' };
  upload.setTestFunctions({ readCellAt: async (_p, cell) => {
    const round = Math.floor(reads++ / 2);
    return cell === 'D8' ? (round < 2 ? '' : '原视频') : (round < 2 ? '原视频' : '');
  } });
  assert.equal((await upload.inspectRowShift({}, anchor, '')).status, 'inserted', '慢更新仍可校验');
  upload.setTestFunctions({ readCellAt: async (_p, cell) => cell === 'D7' ? '原视频' : '' });
  assert.equal((await upload.inspectRowShift({}, anchor, '')).status, 'unchanged');
  upload.setTestFunctions({ readCellAt: async () => null });
  assert.equal((await upload.inspectRowShift({}, anchor, '')).status, 'unreadable');
  let verificationRead = 0;
  upload.setTestFunctions({ readCellAt: async (_p, cell) => {
    verificationRead++;
    if (verificationRead <= 4) return cell === 'D7' ? '原视频' : '';
    return cell === 'D7' ? '' : '原视频';
  } });
  assert.equal((await upload.inspectRowShift({}, anchor, '')).status, 'inserted',
    '插行结果异步出现时继续等待读取，不把已插入误判失败');

  upload.setTestFunctions({ selectWholeRow: async () => true });
  let clicks = 0;
  const item = { waitFor: async () => {}, isVisible: async () => true, click: async () => { clicks++; } };
  const menuPage = { keyboard: { press: async () => {} }, getByText: () => ({ first: () => item, all: async () => [item] }) };
  menuPage.evaluate = async () => false;
  assert.equal(await upload.insertRowViaMenu(menuPage, 7), true);
  assert.equal(clicks, 1, '菜单只插入一次');
  menuPage.getByText = () => ({ first: () => item, all: async () => [item, item] });
  assert.equal(await upload.insertRowViaMenu(menuPage, 7), false, '歧义菜单不操作');
  assert.equal(clicks, 1);

  let inserted = false;
  const insertionItem = { ...item, click: async () => { inserted = true; } };
  menuPage.getByText = () => ({ first: () => insertionItem, all: async () => [insertionItem] });
  menuPage.keyboard.down = async () => {};
  menuPage.keyboard.up = async () => {};
  upload.setTestFunctions({ readCellAt: async (_p, cell) => {
    if (cell === 'D7') return inserted ? '' : '原视频';
    if (cell === 'D8') return inserted ? '原视频' : '';
    return '';
  } });
  assert.equal(await upload.insertRowAbove(menuPage, 7), true, '快捷键无效时经菜单插行并校验');
  assert.equal(inserted, true);

  inserted = false;
  const missingItem = { waitFor: async () => { throw new Error('没有菜单'); } };
  menuPage.getByText = () => ({ first: () => missingItem });
  assert.equal(await upload.insertRowAbove(menuPage, 7), false, '未发生插入不能假报成功');

  // 执行真实选行控制流程，检查未选中时不报成功。
  const selectionUpload = load('upload.js', { './core': core, './browser': browser }, `
module.exports.configure = f => {
  locateNameBoxIndex = async () => 0;
  dispatchCellNav = async () => true;
  navigateToCell = async () => true;
  blurInputs = async () => true;
  focusGrid = async () => true;
  readCurrentCell = f.read;
};`);
  assert.equal(selectionUpload.isWholeRowAddress('9:9', 9), true);
  assert.equal(selectionUpload.isWholeRowAddress('A9', 9), false);
  assert.equal(selectionUpload.isWholeRowAddress('A9:E9', 9), false);
  assert.equal(selectionUpload.isWholeRowAddress('8:8', 9), false);
  const selectedPage = { keyboard: { up: async () => {}, press: async () => {} }, evaluate: async () => [] };
  selectionUpload.configure({ read: async () => 'A9' });
  assert.equal(await selectionUpload.selectWholeRow(selectedPage, 9), false, '快捷键返回也必须验证选区');
  selectionUpload.configure({ read: async () => '9:9' });
  assert.equal(await selectionUpload.selectWholeRow(selectedPage, 9), true);

  // 飞书真实行为：选中整行后名称框仍为 A16，没有 ARIA 网格。
  const modelUpload = load('upload.js', { './core': core, './browser': browser }, `
module.exports.setAddress = value => { readCurrentCell = async () => value; };
module.exports.setNavigate = value => { navigateToCell = value; };`);
  let ranges = [{ row: 15, rows: 1, column: 0, columns: 20 }];
  let hidden = false;
  let formulaText = '选中内容';
  const modelSheet = {
    getColumnCount: () => 20,
    getSelections: () => ranges.map(r => ({
      rowFrom: () => r.row, rowCount: () => r.rows,
      colFrom: () => r.column, colCount: () => r.columns,
    })),
    get selectionType() { return hidden ? 3 : 1; },
  };
  const modelPage = { evaluate: async (callback, args) => vm.runInNewContext(`(${callback.toString()})(args)`, {
    args,
    window: { Spread: { spread: { getActiveSheet: () => modelSheet } } },
    document: { querySelectorAll: () => [], querySelector: () => ({ textContent: formulaText }) },
  }) };
  modelUpload.setAddress('A16');
  ranges = [{ row: 15, rows: 1, column: 0, columns: 1 }];
  const activeCell = await modelUpload.readGridActiveCell(modelPage);
  assert.equal(activeCell.available, true, '导航校验读取真实网格选区');
  assert.equal(activeCell.address, 'A16', '导航校验读取真实网格单元格');
  ranges = [{ row: 1, rows: 20, column: 3, columns: 2 }];
  const selectedRange = await modelUpload.readGridActiveCell(modelPage);
  assert.equal(selectedRange.address, 'D2:E21', '范围导航按真实网格起止地址校验');
  ranges = [{ row: 1, rows: 1, column: 3, columns: 1 }];
  modelUpload.setAddress('D2');
  modelUpload.setNavigate(async (_page, address) => address === 'D2');
  assert.equal(await modelUpload.readCellAt(modelPage, 'D2'), '选中内容',
    '读取单元格内容时同步确认真实选区地址');
  ranges = [{ row: 1, rows: 1, column: 4, columns: 1 }];
  assert.equal(await modelUpload.readCellAt(modelPage, 'D2'), null,
    '选区已变更时不能把公式栏旧内容当作目标单元格内容');
  ranges = [{ row: 15, rows: 1, column: 0, columns: 20 }];
  assert.equal((await modelUpload.readRowSelection(modelPage, 16)).selected, true,
    '名称框为单元格时，真实整行仍应通过');
  assert.equal((await modelUpload.readRowSelection(modelPage, 15)).selected, false, '其他行不能通过');
  ranges = [{ row: 15, rows: 1, column: 0, columns: 1 }];
  modelUpload.setAddress('16:16');
  assert.equal((await modelUpload.readRowSelection(modelPage, 16)).selected, false,
    '名称框残留整行地址不能覆盖真实单元格选区');
  ranges = [{ row: 15, rows: 2, column: 0, columns: 20 }];
  assert.equal((await modelUpload.readRowSelection(modelPage, 16)).selected, false, '多行不能当作一行插入');
  ranges = [{ row: 15, rows: 1, column: 1, columns: 19 }];
  assert.equal((await modelUpload.readRowSelection(modelPage, 16)).selected, false, '部分列不能当作整行');
  ranges = [{ row: 15, rows: 1, column: 0, columns: 20 }, { row: 18, rows: 1, column: 0, columns: 20 }];
  assert.equal((await modelUpload.readRowSelection(modelPage, 16)).selected, false, '多个选区不能通过');
  ranges = [{ row: 15, rows: 1, column: 0, columns: 20 }];
  hidden = true;
  assert.equal((await modelUpload.readRowSelection(modelPage, 16)).selected, false, '隐藏选区不能通过');
  assert.equal((await modelUpload.readRowSelection({ evaluate: async () => [] }, 16)).selected, true,
    '组件不可用时保留明确整行地址的兼容判断');

  // 回归整个插行路径，避免只测读取函数却仍在选行阶段提前退出。
  hidden = false;
  ranges = [{ row: 15, rows: 1, column: 0, columns: 20 }];
  let insertedWithModel = false;
  const modelFlow = load('upload.js', { './core': core, './browser': browser }, `
module.exports.configure = f => {
  locateNameBoxIndex = async () => 0;
  dispatchCellNav = async () => true;
  blurInputs = async () => true;
  focusGrid = async () => true;
  readCurrentCell = async () => 'A16';
  readCellAt = f.read;
};`);
  modelFlow.configure({ read: async (_page, cell) => cell === 'D16'
    ? (insertedWithModel ? '' : '原视频') : cell === 'D17' && insertedWithModel ? '原视频' : '' });
  modelPage.keyboard = {
    up: async () => {}, down: async () => {},
    press: async key => { if (key === 'Equal') insertedWithModel = true; },
  };
  assert.equal(await modelFlow.insertRowAbove(modelPage, 16), true,
    '名称框为 A16 的真实整行选区必须继续执行插行并验证下移');
  assert.equal(insertedWithModel, true);

  // 验证后台事件仅发送至页面内 canvas，具有 Mac 插行所需的修饰键。
  let backgroundEvents = [];
  menuPage.evaluate = async (callback, args) => {
    const canvas = { dispatchEvent: event => backgroundEvents.push(event) };
    return vm.runInNewContext(`(${callback.toString()})(args)`, {
      args, document: { querySelector: () => canvas, activeElement: canvas },
      KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    });
  };
  assert.equal(await upload.dispatchBackgroundInsert(menuPage, 9), true);
  assert.equal(backgroundEvents.length, 2);
  assert.equal(backgroundEvents[0].type, 'keydown');
  assert.equal(backgroundEvents[0].code, 'Equal');
  assert.equal(backgroundEvents[0].ctrlKey, true);
  if (process.platform === 'darwin') {
    assert.equal(backgroundEvents[0].shiftKey, true);
    assert.equal(backgroundEvents[0].key, '+');
    assert.equal(backgroundEvents[0].metaKey, false);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-regression-'));
  try {
    const real = path.join(dir, '1221-gzd-示例视频.mp4');
    for (const file of [real, path.join(dir, '._示例视频.mp4'), path.join(dir, '1221-gzd-._示例视频.mp4')]) {
      fs.writeFileSync(file, 'fixture');
    }
    const scanner = load('monitor.js', {
      './core': { ...core, isVideoFile: file => file.endsWith('.mp4'), isUuidTempFile: () => false },
      './browser': browser,
      './upload': upload,
    });
    assert.deepEqual(Array.from(scanner.findVideoFiles(dir)), [real], '扫描跳过 macOS 元数据及旧版误重命名的文件');

    const names = ['IP示例账号【A】主题甲-作者.mp4', 'IP示例账号【A】主题乙-作者.mp4'];
    const files = names.map(name => path.join(dir, name));
    for (const file of files) fs.writeFileSync(file, 'fixture');
    core.state = { layout: null, processedFiles: {}, usedRows: 1, lastDate: '12.15' };
    core.playwrightCtx = { page: {} };
    upload.setTestFunctions({ locateNameBoxIndex: async () => 0, readCellAt: async () => null });
    const result = await upload.uploadOneFile(files[0]);
    assert.equal(result.reason, 'cell_read_failed');
    assert.equal(upload.computeRows(core.state.layout).lastRow, 1, '投放前失败不留空行登记');

    core.state = { layout: null, processedFiles: {}, usedRows: 1, lastDate: '12.15' };
    core.config = { productDir: dir };
    core.getTodayDir = () => dir;
    core.playwrightCtx = {};
    const attempted = [];
    const fakeUpload = { ...upload, uploadOneFile: async file => {
      attempted.push(file);
      if (attempted.length === 1) return { success: false, reason: 'row_alloc_failed' };
      core.stopRequested = true;
      return { success: true, cls: upload.classifyFile(file), cell: 'D2' };
    } };
    const monitor = load('monitor.js', { './core': core, './browser': browser, './upload': fakeUpload }, `
waitForStable = async () => true;
needsRename = () => false;
renameIfNeeded = async f => f;
findVideoFiles = () => ${JSON.stringify(files)};
`);
    await monitor.monitorLoop();
    assert.equal(attempted.length, 2, '插行失败后继续处理下一个视频');
    const keys = files.map(file => file.replace(/\\/g, '/'));
    assert.equal(core.state.processedFiles[keys[0]].reason, 'row_alloc_failed');
    assert.equal(core.state.processedFiles[keys[0]].attempts, 1);
    assert.equal(core.state.processedFiles[keys[1]].cell, 'D2');
    await checkManualRetry(dir, false);
    await checkManualRetry(dir, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('离线回归通过：真实整行选区、插行完整流程、编号分组、延迟校验、菜单插行、失败回滚、跳过后继续。');
  console.log('手动重试检查通过：当前上传结束后刷新表格，恢复失败时保留原记录。');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
