'use strict';

const path = require('node:path');
const fs = require('node:fs');
const PARTITION = 'persist:feishu-table';
const TABLE_LANGUAGES = 'zh-CN,zh,en-US,en';
let tableSession = null;
let flushTimer = null;
let flushPending = Promise.resolve();

function configureStorage(app, dataDir) {
  if (app.isReady()) throw new Error('浏览器数据目录必须在 Electron 就绪前设置');
  const directory = path.join(dataDir, 'electron-data');
  fs.mkdirSync(directory, { recursive: true });
  app.setPath('userData', directory);
  app.setPath('sessionData', directory);
  return directory;
}

function isFeishuCookie(cookie) {
  const domain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
  return domain === 'feishu.cn' || domain.endsWith('.feishu.cn');
}

function cookieForImport(cookie) {
  const domain = cookie.domain.replace(/^\./, '');
  const result = {
    url: `${cookie.secure ? 'https' : 'http'}://${domain}${cookie.path || '/'}`,
    name: cookie.name, value: cookie.value, path: cookie.path || '/',
    secure: cookie.secure, httpOnly: cookie.httpOnly,
  };
  if (!cookie.hostOnly) result.domain = cookie.domain;
  if (cookie.sameSite) result.sameSite = cookie.sameSite;
  if (typeof cookie.expirationDate === 'number') result.expirationDate = cookie.expirationDate;
  return result;
}

async function getTableSession() {
  if (tableSession) return tableSession;
  const { session } = require('electron');
  const candidate = session.fromPartition(PARTITION);
  if (!candidate.isPersistent()) throw new Error('表格登录会话未使用持久存储');
  // 在创建内嵌表格前设置语言优先级，复用原浏览器标识和持久会话。
  candidate.setUserAgent(candidate.getUserAgent(), TABLE_LANGUAGES);

  // 仅在新会话尚无飞书 Cookie 时尝试导入本程序原会话，旧数据不删除。
  try {
    const existing = (await candidate.cookies.get({})).filter(isFeishuCookie);
    if (!existing.length && session.defaultSession !== candidate) {
      const previous = (await session.defaultSession.cookies.get({})).filter(isFeishuCookie);
      for (const cookie of previous) await candidate.cookies.set(cookieForImport(cookie));
      if (previous.length) await candidate.cookies.flushStore();
    }
  } catch (_) {
    // 不记录 Cookie 或错误参数，避免把登录信息写入日志。
    require('./core').sendLog('warn', '旧登录会话未能导入，可在新会话中重新登录一次');
  }
  tableSession = candidate;
  candidate.cookies.on('changed', () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushSession().catch(() => require('./core').sendLog('warn', '登录状态写入失败，请检查数据目录')); 
    }, 500);
    if (flushTimer.unref) flushTimer.unref();
  });
  require('./core').sendLog('info', '飞书表格使用固定持久会话，退出前保存登录数据');
  return tableSession;
}

function flushSession() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!tableSession) return Promise.resolve();
  flushPending = flushPending.catch(() => {}).then(async () => {
    tableSession.flushStorageData();
    await tableSession.cookies.flushStore();
  });
  return flushPending;
}

module.exports = { PARTITION, configureStorage, getTableSession, flushSession, isFeishuCookie, cookieForImport };
