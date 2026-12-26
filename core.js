/**
 * 核心模块 — 配置、全局状态、工具函数、日志、配置/状态管理
 */
'use strict';

const path = require('path');
const fs = require('fs');

// ============================================================
// 全局状态（由 main.js 在创建窗口后赋值）
// ============================================================
let mainWindow = null;
let floatWindow = null;
let tray = null;
let trayUpdater = null;
let trayStatus = 'stopped';
let trayProgress = 0;
let monitoring = false;
let stopRequested = false;
let playwrightCtx = { app: null, page: null };
let config = null;
let closeAction = null;

let state = null;
let seen = {};

// 从 main.js 引用 app 对象（用于 isPackaged 判断）
let _app = null;
function setApp(app) { _app = app; }

// ============================================================
// 配置
// ============================================================
const CONFIG = {
  // 数据目录（配置、状态、日志、补丁解包）
  //
  // Windows 新安装版使用用户 AppData。已有便携版 data 保持原位置。
  //
  // macOS：必须放到用户目录，不能用 execPath 推。
  //   process.execPath 是 /…/飞书自动上传.app/Contents/MacOS/飞书自动上传，
  //   取 dirname 得到的是 .app 包体内部。往里写有三个问题：
  //     1. 破坏 ad-hoc 签名，之后可能打不开；
  //     2. 包体常常只读 —— 未签名应用被 Gatekeeper 搬到只读临时路径运行
  //        （App Translocation），建目录直接失败；
  //     3. 用户换个位置放 app，数据就丢了。
  //   失败后果很重：main.js 启动时建这个目录，抛错会让 setupIPC() 整段跳过，
  //   界面还在但所有 IPC 调用全部失败 —— 表现为「档位能调、设置点不开、
  //   启动卡在 STARTING、激活框也不弹」。
  get dataDir() {
    if (!(_app && _app.isPackaged)) return path.join(__dirname, 'data');
    if (process.platform === 'darwin') {
      const home = process.env.HOME || (_app.getPath && _app.getPath('home')) || __dirname;
      return path.join(home, 'Library', 'Application Support', '飞书自动上传');
    }
    if (process.platform === 'win32') {
      const legacy = path.win32.join(path.win32.dirname(process.execPath), 'data');
      if (['config.json', 'auto_upload_state.json', 'electron-data'].some(name =>
        fs.existsSync(path.win32.join(legacy, name)))) return legacy;
      const appData = (_app.getPath && _app.getPath('appData')) || process.env.APPDATA;
      if (!appData) throw new Error('无法定位 Windows 用户数据目录');
      return path.win32.join(appData, '飞书自动上传');
    }
    return path.join(path.dirname(process.execPath), 'data');
  },
  pollInterval: 3,
  maxRetries: 3,
  retryDelays: [10, 30, 60],
  selectors: {
    // 注意：ud__native-input 是飞书 UD 组件库所有输入框的通用类，页面上有多个
    // （字号框、查找框、下拉搜索框…）。不能用 querySelector 直接取第一个，
    // 必须用 upload.js 的 findNameBox() 按「值是单元格地址」特征筛选。
    cellInput: 'input.ud__native-input',
    formulaBar: '.formulabar__inputarea',
    dropCanvas: 'canvas.faster-single-canvas',
    tempFileId: '__temp_upload__',
  },
  // 单元格地址格式，如 A1 / D12 / AB3，或区域 D2:D37
  cellAddrPattern: '^(?:[A-Z]{1,3}[1-9]\\d*(?::[A-Z]{1,3}[1-9]\\d*)?|[1-9]\\d*:[1-9]\\d*)$',
  videoExts: new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.flv', '.wmv']),
};

// ============================================================
// 工具函数
// ============================================================
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function getTodayMD() {
  const now = new Date();
  return `${now.getMonth() + 1}.${now.getDate()}`;
}

function getDatePrefix() {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${m}${d}`;
}

function getTodayDir() {
  const dir = (config && config.productDir) || '';
  return path.join(dir, getTodayMD());
}

function createDailyFolders() {
  const today = getTodayMD();
  const rawDir = path.join((config && config.rawDir) || '', today);
  const productDir = path.join((config && config.productDir) || '', today);

  if (config && config.rawDir) {
    for (const sub of ['前贴', 'ai']) {
      const subDir = path.join(rawDir, sub);
      if (fs.existsSync(subDir)) {
        sendLog('info', `  子文件夹已存在: 原始素材\\${today}\\${sub}`);
      } else {
        try {
          fs.mkdirSync(subDir, { recursive: true });
          sendLog('info', `  已创建子文件夹: 原始素材\\${today}\\${sub}`);
        } catch (e) {
          sendLog('warn', `  创建子文件夹失败 ${subDir}: ${e.message}`);
        }
      }
    }
  }

  const modifyDir = path.join(productDir, '修改');
  if (fs.existsSync(modifyDir)) {
    sendLog('info', `  子文件夹已存在: 成品\\${today}\\修改`);
  } else {
    try {
      fs.mkdirSync(modifyDir, { recursive: true });
      sendLog('info', `  已创建子文件夹: 成品\\${today}\\修改`);
    } catch (e) {
      sendLog('warn', `  创建子文件夹失败 ${modifyDir}: ${e.message}`);
    }
  }
}

function isVideoFile(filePath) {
  return CONFIG.videoExts.has(path.extname(filePath).toLowerCase());
}

function isUuidTempFile(filePath) {
  const base = path.basename(filePath);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\./i.test(base);
}

function getStateFile() {
  return path.join(CONFIG.dataDir, 'auto_upload_state.json');
}

function getLogFile() {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return path.join(CONFIG.dataDir, `auto_upload_${date}.log`);
}

function cleanOldLogs() {
  const now = Date.now();
  const maxAge = 3 * 24 * 60 * 60 * 1000;
  try {
    const files = fs.readdirSync(CONFIG.dataDir);
    for (const f of files) {
      if (!f.startsWith('auto_upload_') || !f.endsWith('.log')) continue;
      const full = path.join(CONFIG.dataDir, f);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > maxAge) {
          fs.unlinkSync(full);
        }
      } catch (_) {}
    }
  } catch (_) {}
}

function getConfigFile() {
  return path.join(CONFIG.dataDir, 'config.json');
}

function getTableConfig() {
  return {
    spreadsheetToken: (config && config.spreadsheetToken) || '',
    sheetId: (config && config.sheetId) || '',
    tableUrl: (config && config.tableUrl) || '',
  };
}

// ============================================================
// 日志 & 状态推送
// ============================================================
function sendFloatStatus(status, step) {
  trayStatus = status === 'running' && /上传/.test(step || '') ? 'uploading' : status;
  if (trayStatus !== 'uploading') trayProgress = 0;
  if (trayUpdater) trayUpdater(trayStatus, trayProgress);
  if (floatWindow && !floatWindow.isDestroyed()) {
    // 状态更新可能每个文件触发多次。不要在这里 show()：Electron 会激活
    // 悬浮窗所在应用，打断用户当前窗口。仅更新已经可见的悬浮窗。
    if (floatWindow.isVisible()) floatWindow.webContents.send('float-status-update', { status, step });
  }
}

function sendLog(type, message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('log-message', { type, message });
  }
  const now = new Date();
  const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${now.toTimeString().slice(0, 8)}`;
  const line = `[${ts}] ${message}`;
  try { fs.appendFileSync(getLogFile(), line + '\n'); } catch (_) {}

  if (type === 'uploading') sendFloatStatus('running', '上传中…');
  else if (type === 'error') sendFloatStatus('error', '出错');
  else if (type === 'done' || type === 'skip' || type === 'found') sendFloatStatus('running', '监控中…');
}

function sendStatus(running) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('status-changed', { running });
  }
  if (running) {
    // 开始监控时最多显示一次，并保持当前前台应用不变。
    if (floatWindow && !floatWindow.isDestroyed() && !floatWindow.isVisible()) floatWindow.showInactive();
    sendFloatStatus('running', '监控中…');
  } else sendFloatStatus('stopped', '');
}

function sendFloatProgress(pct, text) {
  trayStatus = 'uploading';
  trayProgress = Math.max(0, Math.min(100, Number(pct) || 0));
  if (trayUpdater) trayUpdater(trayStatus, trayProgress);
  if (floatWindow && !floatWindow.isDestroyed()) {
    floatWindow.webContents.send('float-progress-update', { pct, text });
  }
}

// ============================================================
// 配置管理
// ============================================================
function loadConfig() {
  try {
    if (fs.existsSync(getConfigFile())) {
      return JSON.parse(fs.readFileSync(getConfigFile(), 'utf-8'));
    }
  } catch (_) {}
  return null;
}

async function saveConfig(cfg) {
  try {
    if (cfg.tableUrl && !cfg.spreadsheetToken) {
      const tokenMatch = cfg.tableUrl.match(/\/wiki\/([^/?]+)/);
      if (tokenMatch) cfg.spreadsheetToken = tokenMatch[1];
    }
    if (!fs.existsSync(CONFIG.dataDir)) fs.mkdirSync(CONFIG.dataDir, { recursive: true });
    fs.writeFileSync(getConfigFile(), JSON.stringify(cfg, null, 2), 'utf-8');
    config = cfg;
    return true;
  } catch (e) {
    sendLog('error', `配置保存失败: ${e.message}`);
    return false;
  }
}

// ============================================================
// 状态管理
// ============================================================
// 状态版本 2：改为「只记结构、行号现算」的版式模型（layout），
// 不再有 keywords/keywordOrder/nextRow 那套固定 3 行预留的结构。
const STATE_VERSION = 2;

function freshState() {
  return {
    version: STATE_VERSION,
    layout: null,          // 由 upload.emptyLayout() 初始化
    usedRows: 1,           // 表格里已用到第几行（第 1 行是表头）
    processedFiles: {},
    lastDate: getTodayMD(),
  };
}

function loadState() {
  try {
    if (fs.existsSync(getStateFile())) {
      const s = JSON.parse(fs.readFileSync(getStateFile(), 'utf-8'));
      // 旧版状态（固定 3 行预留那套）与新版式不兼容，直接重建
      if (!s || s.version !== STATE_VERSION) {
        sendLog('info', '检测到旧版状态文件，已按新版式重建');
        return freshState();
      }
      return s;
    }
  } catch (e) {
    sendLog('error', `状态文件读取失败，从头开始: ${e.message}`);
  }
  return freshState();
}

function saveState(s) {
  try {
    if (!fs.existsSync(CONFIG.dataDir)) fs.mkdirSync(CONFIG.dataDir, { recursive: true });
    const sf = getStateFile();
    if (fs.existsSync(sf)) fs.copyFileSync(sf, sf + '.bak');
    fs.writeFileSync(sf, JSON.stringify(s, null, 2), 'utf-8');
  } catch (e) {
    sendLog('error', `状态保存失败: ${e.message}`);
  }
}

module.exports = {
  get mainWindow() { return mainWindow; }, set mainWindow(v) { mainWindow = v; },
  get floatWindow() { return floatWindow; }, set floatWindow(v) { floatWindow = v; },
  get tray() { return tray; }, set tray(v) { tray = v; },
  setTrayUpdater(fn) { trayUpdater = fn; if (trayUpdater) trayUpdater(trayStatus, trayProgress); },
  get monitoring() { return monitoring; }, set monitoring(v) { monitoring = v; },
  get stopRequested() { return stopRequested; }, set stopRequested(v) { stopRequested = v; },
  get playwrightCtx() { return playwrightCtx; },
  set playwrightCtx(v) { playwrightCtx = v; },
  get config() { return config; }, set config(v) { config = v; },
  get closeAction() { return closeAction; }, set closeAction(v) { closeAction = v; },
  get state() { return state; }, set state(v) { state = v; },
  get seen() { return seen; }, set seen(v) { seen = v; },
  setApp, STATE_VERSION, freshState,
  CONFIG, sleep, getTodayMD, getDatePrefix, getTodayDir, createDailyFolders,
  isVideoFile, isUuidTempFile, getStateFile, getLogFile, cleanOldLogs, getConfigFile, getTableConfig,
  sendLog, sendStatus, sendFloatProgress, sendFloatStatus,
  loadConfig, saveConfig, loadState, saveState,
};
