/**
 * 浏览器管理模块 — WebContentsView + CDP + 健康自检 + 弹窗处理
 */
'use strict';

const { WebContentsView } = require('electron');
const { chromium } = require('playwright');
const { sleep, sendLog, sendStatus, CONFIG, getTableConfig, getConfigFile } = require('./core');

let tableView = null;
let healthFailCount = 0;

function getTableView() { return tableView; }
function setTableView(v) { tableView = v; }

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
      tableView.setBounds(bounds);
    }
  }).catch(() => {});
}

async function healthCheck() {
  const core = require('./core');
  if (core.stopRequested || !core.monitoring) return;
  try {
    if (core.playwrightCtx.page) {
      await core.playwrightCtx.page.title();
      healthFailCount = 0;
      return;
    }
  } catch (_) {}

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

async function ensureBrowser() {
  const core = require('./core');
  if (core.playwrightCtx.page) {
    try { await core.playwrightCtx.page.title(); return core.playwrightCtx; }
    catch (_) { sendLog('warn', '浏览器断连，重新启动...'); }
  }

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
    webPreferences: { contextIsolation: false, nodeIntegration: true },
  });
  tableView.setBounds({ x: 22, y: 260, width: 916, height: 420 });
  core.mainWindow.contentView.addChildView(tableView);
  setTimeout(updateTableViewBounds, 1000);
  setTimeout(updateTableViewBounds, 3000);
  core.mainWindow.on('resize', updateTableViewBounds);
  tableView.webContents.loadURL(tbl.tableUrl);
  await sleep(3000);

  const browser = await chromium.connectOverCDP('http://localhost:9222');
  let page = null;
  for (const ctx of browser.contexts()) {
    page = ctx.pages().find(p => {
      try { return p.url().includes('feishu.cn') || p.url() === tbl.tableUrl; } catch (_) { return false; }
    });
    if (page) break;
  }
  if (!page) throw new Error('未找到表格页面');
  await sleep(2000);

  let isLoggedIn = false;
  try { isLoggedIn = await page.evaluate((sel) => !!document.querySelector(sel), CONFIG.selectors.cellInput); } catch (_) {}

  if (!isLoggedIn) {
    sendLog('info', '请在下方的表格中完成飞书登录（扫码）...');
    for (let i = 0; i < 96; i++) {
      if (core.stopRequested) break;
      await sleep(5000);
      try {
        const url = page.url();
        if (/feishu\.cn/.test(url) && !/login|passport|qr/.test(url) && url !== 'about:blank') {
          sendLog('info', '登录成功');
          isLoggedIn = true;
          break;
        }
      } catch (_) {}
      if (i === 0) sendLog('info', '  等待扫码...');
      if (i > 0 && i % 12 === 0) sendLog('info', `  等待中... (${i * 5}s)`);
    }
  }
  if (!isLoggedIn) throw new Error('登录超时');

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

async function dismissOverwriteDialog() {
  const core = require('./core');
  try {
    const page = core.playwrightCtx.page;
    if (!page) return false;

    const clicked = await page.evaluate(() => {
      const confirmTexts = ['确定', '替换', '覆盖', '继续', '确认'];
      const allButtons = document.querySelectorAll('button, [role="button"], div[class*="btn"]');

      for (const btn of allButtons) {
        const text = (btn.textContent || '').trim();
        if (!confirmTexts.some(ct => text.includes(ct))) continue;

        let parent = btn.parentElement;
        for (let i = 0; i < 10 && parent; i++) {
          const cls = (parent.className?.toString?.() || parent.className || '');
          if (/modal|dialog|overlay|popup|confirm|drawer/i.test(cls)) {
            btn.click();
            return text;
          }
          parent = parent.parentElement;
        }
      }
      return null;
    });

    if (clicked) {
      sendLog('info', `  已自动确认对话框 (按钮: "${clicked}")`);
    }
    return !!clicked;
  } catch (_) {
    return false;
  }
}

module.exports = {
  get tableView() { return tableView; }, set tableView(v) { tableView = v; },
  updateTableViewBounds, healthCheck, ensureBrowser, dismissOverwriteDialog,
};