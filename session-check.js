'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function overwriteFixture(browserCore, description, labels, options = {}) {
  const clicks = [];
  const buttons = labels.map((label, index) => ({
    innerText: label,
    closest: selector => index === options.disabled && selector.includes(':disabled'),
    getClientRects: () => index === options.hidden ? [] : [{}],
    click: () => clicks.push(label),
  }));
  const dialog = {
    closest: () => null,
    matches: () => !options.classOnly,
    getAttribute: () => '',
    getClientRects: () => [{}],
    querySelectorAll: () => buttons,
    cloneNode: () => ({ textContent: description, querySelectorAll: () => [] }),
  };
  browserCore.playwrightCtx = { page: {
    evaluate: async callback => vm.runInNewContext(`(${callback.toString()})()`, {
      document: { querySelectorAll: () => [dialog] },
      getComputedStyle: () => ({ visibility: 'visible' }),
    }),
  } };
  return clicks;
}

async function run() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-session-check-'));
  let flushes = 0, storageFlushes = 0, partitions = 0;
  const languageSettings = [];
  const imported = [], persisted = [];
  const candidate = {
    getUserAgent: () => 'existing-electron-user-agent',
    setUserAgent: (userAgent, languages) => languageSettings.push({ userAgent, languages }),
    isPersistent: () => true,
    flushStorageData: () => { storageFlushes++; },
    cookies: {
      get: async () => persisted,
      set: async cookie => { imported.push(cookie); persisted.push(cookie); },
      flushStore: async () => { flushes++; },
      on: () => {},
    },
  };
  const electron = { session: {
    fromPartition: key => { assert.equal(key, 'persist:feishu-table'); partitions++; return candidate; },
    defaultSession: { cookies: { get: async () => [
      { name: 'test', value: 'fixture-only', domain: '.feishu.cn', path: '/', secure: true, httpOnly: true, hostOnly: false, expirationDate: 2000000000, sameSite: 'lax' },
      { name: 'host-only', value: 'fixture-only', domain: 'accounts.feishu.cn', path: '/', secure: true, hostOnly: true },
      { name: 'unrelated', value: 'fixture-only', domain: 'example.com', path: '/' },
      { name: 'lookalike', value: 'fixture-only', domain: 'feishu.cn.example.com', path: '/' },
    ] } },
  } };
  const logs = [];
  function load() {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'browser-session.js'), 'utf8'), {
      module, exports: module.exports, setTimeout, clearTimeout,
      require: id => id === 'electron' ? electron : id === './core' ? { sendLog: (...args) => logs.push(args.join(' ')) } : require(id),
    });
    return module.exports;
  }
  try {
    const manager = load();
    const assigned = {};
    manager.configureStorage({ isReady: () => false, setPath: (key, value) => { assigned[key] = value; } }, directory);
    assert.equal(assigned.userData, path.join(directory, 'electron-data'));
    assert.equal(assigned.sessionData, assigned.userData);
    assert.throws(() => manager.configureStorage({ isReady: () => true }, directory), /就绪前/);
    assert.equal(await manager.getTableSession(), candidate);
    assert.equal(await manager.getTableSession(), candidate);
    assert.equal(partitions, 1, '同一程序反复启动监控复用同一会话');
    assert.deepEqual(languageSettings, [
      { userAgent: 'existing-electron-user-agent', languages: 'zh-CN,zh,en-US,en' },
    ], '内嵌表格优先简体中文并保留原浏览器标识');
    assert.equal(imported.length, 2, '只导入本程序飞书 Cookie');
    assert.equal(imported[0].expirationDate, 2000000000, '保留服务端有效期');
    assert.equal(imported[0].secure, true);
    assert.equal(imported[0].httpOnly, true);
    assert.equal(imported[0].domain, '.feishu.cn');
    assert.equal('domain' in imported[1], false, '不扩大仅限主机 Cookie 的范围');
    assert.equal('expirationDate' in imported[1], false, '不擅自延长会话 Cookie');
    await manager.flushSession();
    assert.equal(storageFlushes, 1);
    assert.equal(flushes, 2);
    const restarted = load();
    await restarted.getTableSession();
    assert.equal(partitions, 2);
    assert.equal(imported.length, 2, '新会话有数据时不覆盖登录信息');
    assert.equal(logs.some(line => line.includes('fixture-only')), false, '日志不含 Cookie');
    candidate.isPersistent = () => false;
    await assert.rejects(load().getTableSession(), /持久存储/);

    const browserModule = { exports: {} };
    let checks = 0, sleeps = 0;
    const browserCore = { CONFIG: { selectors: {}, cellAddrPattern: '' }, stopRequested: false,
      sleep: async () => { sleeps++; }, sendLog: (...args) => logs.push(args.join(' ')) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'browser.js'), 'utf8'), {
      module: browserModule, exports: browserModule.exports, URL,
      require: id => id === 'electron' ? {} : id === 'playwright' ? {} : id === './core' ? browserCore
        : id === './browser-session' ? {} : require(id),
    });
    const browser = browserModule.exports;
    assert.equal(browser.isLoginURL('https://accounts.feishu.cn/accounts/page/login'), true);
    assert.equal(browser.isLoginURL('https://tenant.feishu.cn/wiki/demo'), false);
    assert.equal(browser.isLoginURL('about:blank'), false);
    const start = logs.length;
    await browser.waitForTableReady({ url: () => 'https://tenant.feishu.cn/wiki/demo', evaluate: async () => ++checks >= 3 });
    assert.equal(sleeps, 2, '表格真正就绪前持续等待');
    assert.equal(logs.slice(start).some(line => line.includes('扫码')), false, '加载缓慢不误报扫码');
    checks = 0;
    const loginStart = logs.length;
    await browser.waitForTableReady({ url: () => 'https://accounts.feishu.cn/accounts/page/login', evaluate: async () => ++checks >= 2 });
    assert.equal(logs.slice(loginStart).filter(line => line.includes('扫码')).length, 1);
    let pageClosed = false;
    const reloadEvents = [];
    const replacement = {
      title: async () => '测试表格',
      url: () => 'https://tenant.feishu.cn/wiki/demo',
      isClosed: () => false,
      evaluate: async () => { reloadEvents.push('replacement-ready'); return true; },
    };
    browserCore.playwrightCtx = {
      app: { isConnected: () => true, contexts: () => [{ pages: () => [replacement] }] },
      page: {
        title: async () => '测试表格',
        isClosed: () => pageClosed,
        reload: async () => {
          reloadEvents.push('reload');
          pageClosed = true;
          throw new Error('页面已关闭');
        },
      },
    };
    await browser.refreshTableForRetry();
    assert.deepEqual(reloadEvents, ['reload', 'replacement-ready']);
    assert.equal(browserCore.playwrightCtx.page, replacement, '刷新时原页面关闭后重新连接到可用页面');
    for (const [description, labels, expected, options] of [
      ['Replace the existing content in this cell?', ['Cancel', 'Confirm'], ['Confirm']],
      ['An attachment already exists.', ['Cancel', 'Replace'], ['Replace'], { classOnly: true }],
      ['Overwrite existing file?', ['Cancel', 'OK'], ['OK']],
      ['是否覆盖现有附件？', ['取消', '确定'], ['确定']],
      ['Confirm your account details', ['Cancel', 'Confirm'], []],
      ['Delete this row?', ['Cancel', 'OK'], []],
      ['Replace the existing file?', ['Cancel', 'Confirm', 'Replace'], []],
      ['Replace the existing file?', ['Cancel', 'Replace'], [], { disabled: 1 }],
      ['Overwrite existing content?', ['Cancel', 'OK', 'Confirm'], ['OK'], { hidden: 2 }],
    ]) {
      const clicks = overwriteFixture(browserCore, description, labels, options);
      assert.equal(await browser.dismissOverwriteDialog(), expected.length > 0, description);
      assert.deepEqual(clicks, expected, description);
    }
    console.log('覆盖确认离线检查通过：中英文、无关弹窗、隐藏及禁用按钮。');
    browserCore.stopRequested = true;
    await assert.rejects(browser.waitForTableReady({}), /已停止加载/);
    console.log('登录会话离线检查通过：启动路径、持久会话复用、迁移范围、写盘及隐私。');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
