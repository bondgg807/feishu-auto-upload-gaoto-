/**
 * 浏览器管理模块 — WebContentsView + CDP + 健康自检 + 弹窗处理
 */
'use strict';

const { WebContentsView } = require('electron');
const { chromium } = require('playwright');
const { getTableSession } = require('./browser-session');
const { sleep, sendLog, sendStatus, CONFIG, getTableConfig, getConfigFile } = require('./core');

let tableView = null;
let healthFailCount = 0;

function updateTableViewBounds() {
  const core = require('./core');
  if (!tableView || !core.mainWindow) return;
  core.mainWindow.webContents.executeJavaScript(`
    (function() {
      const m = document.getElementById('tableMount');
      if (!m) return null;
      const r = m.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    })()
  `).then(bounds => {
    if (bounds && bounds.w > 0 && bounds.h > 0) {
      tableView.setBounds({ x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h });
      // 记下实测边距，供 resize 时同步使用（见下）
      const [, winH] = core.mainWindow.getContentSize();
      lastMetrics = {
        top: bounds.y,
        side: bounds.x,
        bottom: Math.max(winH - bounds.y - bounds.h, 0),
      };
    }
  }).catch(() => {});
}

// 上一次 DOM 实测得到的边距。resize 时要同步设 bounds（executeJavaScript 是异步的，
// 等它返回会看到表格慢一拍），所以用实测值而不是写死的数字 —— 布局一改，
// 写死的数字就过期了。实测值还没有时才退回估算。
let lastMetrics = null;

function onWindowResize() {
  const core = require('./core');
  if (!tableView || !core.mainWindow) return;
  const [winW, winH] = core.mainWindow.getContentSize();

  const side = lastMetrics ? lastMetrics.side : 20;
  const bottom = lastMetrics ? lastMetrics.bottom : 8;
  // 退路估算：头部 + 信息行 + 控制行 + 日志表头 + 日志区
  const top = lastMetrics ? lastMetrics.top : (44 + 37 + 56 + 25 + 152);

  const w = Math.max(winW - side * 2, 400);
  const h = Math.max(winH - top - bottom, 200);
  tableView.setBounds({ x: side, y: top, width: w, height: h });

  // 再异步校准一次，吸收布局变化
  setTimeout(updateTableViewBounds, 120);
}

// 探活：分清「真断了」和「页面忙」。
//
// 旧实现只要 page.title() 抛错就判断连，然后把整个 WebContentsView 销毁重载 ——
// 但飞书是 SPA，加载表格时执行上下文会被短暂销毁，这时候 title() 必然抛错，
// 属正常现象。结果就是「就绪 3 秒后报断连」，以及上传中途被整页重载冲掉。
//
// 返回 'ok' | 'busy' | 'dead'
async function probeBrowser() {
  const core = require('./core');
  const { app, page } = core.playwrightCtx;

  if (!app || !page) return 'dead';
  // CDP 连接断开、页面被关闭 —— 这才是真断了
  try {
    if (typeof app.isConnected === 'function' && !app.isConnected()) return 'dead';
    if (typeof page.isClosed === 'function' && page.isClosed()) return 'dead';
  } catch (_) { return 'dead'; }

  // 轻量探活，失败不代表断连（可能正在跳转）
  try {
    await page.title();
    return 'ok';
  } catch (_) {}

  // 再给两次机会，中间留出跳转完成的时间
  for (let i = 0; i < 2; i++) {
    await sleep(1500);
    try {
      if (typeof page.isClosed === 'function' && page.isClosed()) return 'dead';
      await page.title();
      return 'ok';
    } catch (_) {}
  }

  // 连接还在、页面还在，但上下文一直取不到 —— 当作忙，不重建
  try {
    if (typeof app.isConnected === 'function' && app.isConnected()) return 'busy';
  } catch (_) {}
  return 'dead';
}

async function healthCheck() {
  const core = require('./core');
  if (core.stopRequested || !core.monitoring) return;

  const st = await probeBrowser();

  if (st === 'ok') { healthFailCount = 0; return; }

  if (st === 'busy') {
    // 页面在忙（加载/跳转），不重建，下一轮再看
    healthFailCount = 0;
    return;
  }

  healthFailCount++;
  sendLog('warn', `浏览器断连 (${healthFailCount}/3)，尝试恢复...`);
  try {
    await ensureBrowser();
    sendLog('info', '浏览器连接已恢复');
    healthFailCount = 0;
  } catch (e) {
    sendLog('error', `浏览器恢复失败: ${e.message}`);
    if (healthFailCount >= 3) {
      sendLog('error', '浏览器连续恢复失败，已停止监控');
      core.stopRequested = true;
      core.monitoring = false;
      sendStatus(false);
    }
  }
}

// 在现有 CDP 连接上重新找飞书页面。页面句柄过期（SPA 跳转导致）时，
// 连接和 WebContentsView 其实都还好，只要换个句柄就能继续用，
// 不必把整个表格视图销毁重载 —— 重载会把正在进行的上传冲掉。
async function refindPage() {
  const core = require('./core');
  const app = core.playwrightCtx.app;
  if (!app) return null;
  try {
    if (typeof app.isConnected === 'function' && !app.isConnected()) return null;
    for (const ctx of app.contexts()) {
      for (const p of ctx.pages()) {
        try {
          if (typeof p.isClosed === 'function' && p.isClosed()) continue;
          if (!p.url().includes('feishu.cn')) continue;
          await p.title();          // 确认这个句柄真能用
          return p;
        } catch (_) {}
      }
    }
  } catch (_) {}
  return null;
}

async function ensureBrowser(maxWaitSeconds = 480) {
  const core = require('./core');

  // 1. 现有句柄还能用，直接返回
  const current = core.playwrightCtx;
  if (current.page && !current.page.isClosed?.() && current.app?.isConnected?.() !== false) {
    try { await current.page.title(); return current; }
    catch (_) {}
  }

  // 2. 句柄过期但连接还在：换个句柄，避免整页重载
  const re = await refindPage();
  if (re) {
    core.playwrightCtx = { app: core.playwrightCtx.app, page: re };
    sendLog('info', '页面句柄已刷新（无需重载表格）');
    return core.playwrightCtx;
  }

  // 3. 真不行了才重建
  sendLog('warn', '浏览器断连，重新启动...');
  if (core.playwrightCtx.app) {
    try { await core.playwrightCtx.app.close(); } catch (_) {}
    core.playwrightCtx = { app: null, page: null };
  }
  if (tableView) {
    core.mainWindow.contentView.removeChildView(tableView);
    tableView = null;
  }

  const tbl = getTableConfig();
  sendLog('info', '加载飞书表格...');

  tableView = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, session: await getTableSession() },
  });
  core.mainWindow.contentView.addChildView(tableView);
  // 初始 bounds：先用 onWindowResize 的同一套算法摆一个大致位置，
  // 随后由 DOM 实测校准（挂载点的真实位置才是准的）
  onWindowResize();
  setTimeout(updateTableViewBounds, 600);
  setTimeout(updateTableViewBounds, 1800);
  core.mainWindow.removeListener('resize', onWindowResize);
  core.mainWindow.on('resize', onWindowResize);
  tableView.webContents.loadURL(tbl.tableUrl);
  await sleep(3000);

  // 用 127.0.0.1 而非 localhost：localhost 可能解析到 IPv6 ::1，
  // 而 CDP 只监听 IPv4，会得到 ECONNREFUSED ::1:9222
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  let page = null;
  for (const ctx of browser.contexts()) {
    page = ctx.pages().find(p => {
      try { return p.url().includes('feishu.cn') || p.url() === tbl.tableUrl; } catch (_) { return false; }
    });
    if (page) break;
  }
  if (!page) throw new Error('未找到表格页面');
  await sleep(2000);

  await waitForTableReady(page, maxWaitSeconds);

  sendLog('info', '浏览器就绪');

  // 提取 token
  try {
    const extracted = await page.evaluate(() => {
      const zoomRaw = localStorage.getItem('sheetZoom');
      if (zoomRaw) {
        try {
          const arr = JSON.parse(zoomRaw);
          if (arr && arr[0]) {
            const parts = arr[0].split('_');
            if (parts.length >= 2) return { token: parts[0], sheetId: parts[1], source: 'localStorage:sheetZoom' };
          }
        } catch (_) {}
      }
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        const m = k.match(/^__sheet_need_recover_(\w+?)_\d+__$/);
        if (m && m[1].length > 10) return { token: m[1], source: 'localStorage:recoverKey' };
      }
      return null;
    });
    const config = core.config;
    if (extracted && extracted.token) {
      if (extracted.token !== config?.spreadsheetToken) {
        sendLog('info', `检测到表格 token: ${extracted.token} (${extracted.source})`);
        config.spreadsheetToken = extracted.token;
        if (extracted.sheetId && extracted.sheetId !== config?.sheetId) {
          config.sheetId = extracted.sheetId;
        }
        const fs = require('fs');
        fs.writeFileSync(getConfigFile(), JSON.stringify(config, null, 2), 'utf-8');
      }
    }
  } catch (_) {}

  core.playwrightCtx = { app: browser, page };
  return core.playwrightCtx;
}

async function refreshTableForRetry() {
  const core = require('./core');
  const { page } = await ensureBrowser(30);
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
    await waitForTableReady(page, 30);
  } catch (error) {
    if (core.stopRequested || !page.isClosed()) throw error;
    const { page: replacement } = await ensureBrowser(30);
    await waitForTableReady(replacement, 30);
  }
}

function isLoginURL(value) {
  try {
    const url = new URL(value);
    return /(^|\.)(?:accounts|passport)\.feishu\.cn$/i.test(url.hostname)
      || /\/(?:login|passport|qr)(?:\/|$)/i.test(url.pathname);
  } catch (_) { return false; }
}

async function waitForTableReady(page, maxWaitSeconds = 480) {
  const core = require('./core');
  let loginPrompted = false;
  sendLog('info', '等待表格加载并恢复登录状态...');
  for (let tick = 0; tick < maxWaitSeconds; tick++) {
    if (core.stopRequested) throw new Error('已停止加载表格');
    if (page.isClosed?.()) throw new Error('飞书表格页面已关闭');
    try {
      const ready = await page.evaluate(({ canvas, formula, pattern }) => {
        const visible = element => {
          if (!element) return false;
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const re = new RegExp(pattern);
        return visible(document.querySelector(canvas)) && visible(document.querySelector(formula))
          && [...document.querySelectorAll('input')].some(input => visible(input) && re.test(input.value.trim()));
      }, { canvas: CONFIG.selectors.dropCanvas, formula: CONFIG.selectors.formulaBar, pattern: CONFIG.cellAddrPattern });
      if (ready) {
        sendLog('info', loginPrompted ? '登录完成，表格已就绪' : '已恢复登录状态，表格已就绪');
        return;
      }
      if (!loginPrompted && isLoginURL(page.url())) {
        loginPrompted = true;
        sendLog('info', '飞书当前需要登录，请在下方表格中扫码');
      }
    } catch (_) { /* 页面跳转期间继续等待 */ }
    if (tick > 0 && tick % 30 === 0) sendLog('info', `等待表格就绪... (${tick}s)`);
    await sleep(1000);
  }
  throw new Error(loginPrompted ? '登录超时' : '表格加载超时');
}

async function dismissOverwriteDialog() {
  const core = require('./core');
  try {
    const page = core.playwrightCtx.page;
    if (!page || core.stopRequested) return false;

    const clicked = await page.evaluate(confirmOverwriteOnPage);

    if (clicked) {
      sendLog('info', `  已自动确认对话框 (按钮: "${clicked}")`);
    }
    return !!clicked;
  } catch (_) {
    return false;
  }
}

function confirmOverwriteOnPage() {
  const semanticDialog = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
  const dialogSelector = `${semanticDialog}, .ud__modal, .ud__modal__content, .ud__dialog, .ud__dialog__content`;
  const buttonSelector = 'button, [role="button"], input[type="button"], input[type="submit"]';
  const normalize = text => (text || '').replace(/\s+/g, ' ').trim();
  const isVisible = element => !element.closest('[aria-hidden="true"], [inert]')
    && element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  const buttonLabel = button => normalize(button.innerText || button.value || button.getAttribute('aria-label') || button.textContent);
  const confirmLabel = /^(?:confirm(?: replacement| overwrite)?|ok|yes(?:,? (?:replace|overwrite)(?: all)?)?|(?:replace|overwrite)(?: existing (?:files?|content|data)| all)?|continue(?: anyway)?|确定|确认|是|替换(?:全部)?|覆盖(?:全部)?|继续)$/i;
  const cancelLabel = /^(?:cancel|no|取消|否)$/i;
  const overwriteMessages = [
    /(?:覆盖|替换)|\boverwrite\b/i,
    /\breplace\b.{0,100}\b(?:files?|attachments?|videos?|contents?|cells?|existing data)\b/i,
    /\b(?:files?|attachments?|videos?)\b.{0,100}\balready exists?\b/i,
    /\b(?:content|data)\b.{0,100}\breplace (?:it|them)\b/i,
    /^(?:confirm replacement|replace\??)$/i,
  ];
  const candidates = new Map();

  for (const dialog of document.querySelectorAll(dialogSelector)) {
    if (!isVisible(dialog)) continue;
    const buttons = [...dialog.querySelectorAll(buttonSelector)].filter(isVisible);
    if (!dialog.matches(semanticDialog) && !buttons.some(button => cancelLabel.test(buttonLabel(button)))) continue;

    // 用标题和正文识别覆盖提示。按钮上的 Replace 或表格正文不能充当弹窗说明。
    const message = dialog.cloneNode(true);
    message.querySelectorAll(buttonSelector).forEach(button => button.remove());
    const description = normalize(`${dialog.getAttribute('aria-label') || ''} ${message.textContent || ''}`);
    if (!overwriteMessages.some(pattern => pattern.test(description))) continue;

    for (const button of buttons) {
      if (button.closest(':disabled, [aria-disabled="true"]')) continue;
      const label = buttonLabel(button);
      if (confirmLabel.test(label)) candidates.set(button, label);
    }
  }

  if (candidates.size !== 1) return null;
  const [[button, label]] = candidates;
  button.click();
  return label;
}

module.exports = {
  get tableView() { return tableView; }, set tableView(v) { tableView = v; },
  updateTableViewBounds, healthCheck, ensureBrowser, refreshTableForRetry, dismissOverwriteDialog,
  isLoginURL, waitForTableReady,
};
