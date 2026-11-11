/**
 * 飞书视频自动上传 - Electron 主进程
 */
'use strict';

const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// 核心模块
const core = require('./core');
const browser = require('./browser');
const upload = require('./upload');
const monitor = require('./monitor');

// ============================================================
// 单实例锁
// 必须在 appendSwitch 之前抢锁：CDP 端口是 Chromium 启动时绑定的，
// 第二个实例若走到那一步，会先因 9222 被占用而报错。
// 抢不到锁说明已有实例在运行，直接退出，由已有实例把窗口显示出来。
// ============================================================
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!core.mainWindow || core.mainWindow.isDestroyed()) return;
    if (core.mainWindow.isMinimized()) core.mainWindow.restore();
    showMainWindow();
  });
}

// CDP 端口
app.commandLine.appendSwitch('remote-debugging-port', '9222');
core.setApp(app);

// 全局异常记录到 data 目录，方便远程排障
process.on('uncaughtException', (err) => {
  try {
    fs.appendFileSync(path.join(core.CONFIG.dataDir, '_crash.log'),
      `[${new Date().toISOString()}] ${err && err.stack || err}\n`);
  } catch (_) {}
});

// ============================================================
// 激活码校验
// ============================================================
const ACTIVATION_HASHES = [
  "70f66f068b169d6f31abb56571968dcac1e920ae9fa7306e3511110a9533d64d",
  "5a2d7b47475b466ba8973547f661bf6c3869e12cc9037df6523c25730673068b",
  "a16fe2b37727867c31ae3c5213f9d8784b8c3e1eb734015739d8bc43d6be078b",
  "cef2059460fcab4d4b929c0da3d3ff90509cf078b712965ddbd5ade245dd7502",
  "94709d80b0c01201a8e085a758d4e87e61a91e08d43384b2948368deeaf450be",
  "d7e0b18d9c9f45559d485cf5b6af3d38b89385140dfb3a608c75f33b6adcfd19",
  "a192aa40af8db87c6a0e15f0f1f8662a50b36fc8e09d401a828d9d0375c94d9f",
  "b9ea641a38ae96e081b83c1a6029f119b55b7938cf8c6b211f1252035618ca69",
  "d4bd650014e0f936d216254957fc175edcaeadfef23d071972f2e580f855263d",
  "73cddd69376c6da48386c3976fef0a902a73dfe0f9fe7af47d4ea5149c23db25",
  "b08de543620923fd85af8a43f20242f7951381b9ab27f224a4e8ace36f26452a",
  "cd19d926725ff67c0492577e90a4fa54332f1fe6cfa3c85dd354c534c298954b",
  "ce059c6719f9d1d08ee255b9788dba42f48c850a99e94dfc28b20bfb8d55be80",
  "9501e797b404e3f6c5a2d238caee958dc96e28f264a01f3b31136eb634130acf",
  "3a5ca963d183d2c26812b3cdcd488abc3ada55a841e0fff77263db696b9a4d05",
  "3f698a1159f20a5b0e8bb1a4526c1bc0b5417791a27c0fa75ea1bc6d59a69d5b",
  "5adc9c417b1d6daea34f1d8e86e98c47797fc4cde0826c769436e287e58b7bfb",
  "3b7fce5de2e2cca703a888d0413d13a02a83cf56603b44e6fe010b26991482ec",
  "7d205a33122967c634dc025c54667000d7d31463611b001dff2f4a89145dcf4d",
  "16cae25e4989b3359b0294f2d541a77b67c01240f3791cf2aa0e0dc5cd1223cf",
  "a236b2cf904648c1f2c174f31f981514a88f06257f22eb0967cdd2ad2fcaaf94",
  "bb3aa0d0825af277bfd057d35b2b92b1c351451caac7505b210a54833aa9339b",
  "700cbca8c8dd712218e804eeee7cf033f8a3accfc9e2389fcf8ad450b497edbb",
  "d792b3af434a7313efe4d3fb6fc667838da5ffb0087ef9a27e8376096196207f",
  "e7bcf228b8c40b129da7428dc3e423afab713f32b124b5b8bac640e15a272d27",
  "ecfe024ef1afb144eeee5bd7e4e15911d4a4195cea5a0e54c08d98d16f36116b",
  "7ea7edbdc179c94fde2456c2058886c0dce42c37fda68ad811632b6c109c9705",
  "8321257a5ea9a31d80350e0a30d684c4e38a50b2a40505ac5840721868f6433e",
  "3ab7d26043a1b826e9540b1ebec7f0d754b06c48564e24150bff7d0f8dd7f95e",
  "97db7ec7520c595e5f121e3c2ef2bb99292666422ad9f2644bf9fb510a6b423a"
];

let usedActivations = [];

// 数据目录不可写时记下原因，界面启动后弹给用户看
let dataDirError = null;

function loadUsedActivations() {
  try {
    const f = path.join(core.CONFIG.dataDir, 'activations.json');
    if (fs.existsSync(f)) {
      usedActivations = JSON.parse(fs.readFileSync(f, 'utf-8'));
    }
  } catch (_) { usedActivations = []; }
}

function saveUsedActivations() {
  try {
    if (!fs.existsSync(core.CONFIG.dataDir)) fs.mkdirSync(core.CONFIG.dataDir, { recursive: true });
    fs.writeFileSync(path.join(core.CONFIG.dataDir, 'activations.json'), JSON.stringify(usedActivations, null, 2), 'utf-8');
  } catch (_) {}
}

function validateActivationCode(code) {
  const clean = code.replace(/\s/g, '').toUpperCase();
  const hash = crypto.createHash('sha256').update(clean).digest('hex');
  const idx = ACTIVATION_HASHES.indexOf(hash);
  if (idx === -1) return { valid: false, reason: '激活码无效' };
  const usedIdx = usedActivations.findIndex(u => u.idx === idx);
  if (usedIdx !== -1) {
    return { valid: true, idx, alreadyUsed: true };
  }
  return { valid: true, idx, alreadyUsed: false };
}

function markActivationUsed(idx, userName) {
  usedActivations.push({ idx, userName, activatedAt: new Date().toISOString() });
  saveUsedActivations();
}

function isActivated() {
  return core.config && core.config.activated === true;
}

// ============================================================
// 图标生成
// ============================================================
function pointInArrow(px, py) {
  const verts = [
    [ 0.00, -0.72],
    [-0.54,  0.08],
    [-0.20,  0.08],
    [-0.20,  0.48],
    [ 0.20,  0.48],
    [ 0.20,  0.08],
    [ 0.54,  0.08],
  ];
  let inside = false;
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const [xi, yi] = verts[i];
    const [xj, yj] = verts[j];
    if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function makeIcon(size) {
  const buf = Buffer.alloc(size * size * 4, 0);
  const cx = (size - 1) / 2, cy = (size - 1) / 2;
  const R = size / 2 - 1, innerR = R - 2, glowR = R + 2;
  const green = { r: 34, g: 197, b: 94 }, white = { r: 255, g: 255, b: 255 };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - cx) / R, dy = (y - cy) / R;
      const d = Math.sqrt(dx * dx + dy * dy);
      let r = 0, g = 0, b = 0, a = 0;

      if (d <= 1) {
        const color = pointInArrow(dx, dy) ? white : green;
        r = color.r; g = color.g; b = color.b;
        if (d <= innerR / R) { a = 255; }
        else { a = Math.round(255 * (1 - (d - innerR / R) / (1 - innerR / R))); }
      } else if (d <= glowR / R) {
        r = green.r; g = green.g; b = green.b;
        a = Math.round(50 * (1 - (d - 1) / (glowR / R - 1)));
      }

      const idx = (y * size + x) * 4;
      buf[idx] = r; buf[idx + 1] = g; buf[idx + 2] = b; buf[idx + 3] = a;
    }
  }
  return nativeImage.createFromBuffer(buf, { width: size, height: size });
}

function makeMultiSizeIcon(sizes) {
  const icon = nativeImage.createEmpty();
  for (const { size, scale } of sizes) {
    icon.addRepresentation({ scaleFactor: scale, buffer: makeIcon(size).toPNG(), width: size, height: size });
  }
  return icon;
}

// ============================================================
// 窗口 / 托盘 / 退出
// ============================================================
function createTray() {
  const icon = makeMultiSizeIcon([{ size: 16, scale: 1 }, { size: 32, scale: 2 }]);

  // macOS 菜单栏图标必须是「模板图像」：系统按深色/浅色菜单栏自动反色，
  // 否则绿色圆标在浅色菜单栏上会很突兀，而且不随系统主题变化。
  if (process.platform === 'darwin') {
    try { icon.setTemplateImage(true); } catch (_) {}
  }

  core.tray = new Tray(icon);
  core.tray.setToolTip('飞书视频自动上传');

  const contextMenu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showMainWindow() },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  ]);
  core.tray.setContextMenu(contextMenu);

  core.tray.on('click', () => {
    if (core.mainWindow && !core.mainWindow.isDestroyed()) {
      core.mainWindow.isVisible() ? hideMainWindow() : showMainWindow();
    }
  });
}

async function showMainWindow() {
  if (!core.mainWindow || core.mainWindow.isDestroyed()) return;
  core.mainWindow.setOpacity(0);
  core.mainWindow.show();
  core.mainWindow.focus();
  for (let i = 0; i <= 10; i++) { core.mainWindow.setOpacity(i / 10); await core.sleep(25); }
}

async function hideMainWindow() {
  if (!core.mainWindow || core.mainWindow.isDestroyed()) return;
  for (let i = 10; i >= 0; i--) { core.mainWindow.setOpacity(i / 10); await core.sleep(25); }
  core.mainWindow.hide();
  core.mainWindow.setOpacity(1);
}

async function showQuitConfirm() {
  const { response } = await dialog.showMessageBox(core.mainWindow, {
    type: 'question', buttons: ['取消', '确定关闭'], defaultId: 0,
    title: '确认关闭', message: '确定要关闭程序吗？',
  });
  return response === 1;
}

async function quitApp() {
  core.stopRequested = true;
  core.monitoring = false;
  if (core.playwrightCtx.app) {
    try { await core.playwrightCtx.app.close(); } catch (_) {}
    core.playwrightCtx = { app: null, page: null };
  }
  if (browser.tableView) { core.mainWindow.contentView.removeChildView(browser.tableView); browser.tableView = null; }
  if (core.floatWindow && !core.floatWindow.isDestroyed()) core.floatWindow.destroy();
  if (core.tray) core.tray.destroy();
  if (core.mainWindow && !core.mainWindow.isDestroyed()) core.mainWindow.destroy();
  app.quit();
}

// 灵动岛停靠状态：edge=吸附边缘，x/y=吸附后位置
let floatDock = { edge: 'top', x: null, y: null };
let floatMoving = false;   // 程序内移动标记（防止事件循环触发）
let dragCursorStart = null; // 手动拖拽：按下时的光标屏幕坐标
let dragWinStart = null;    // 手动拖拽：按下时的窗口位置

// 取窗口当前所在的显示器（多屏时按实际所在屏计算）
function getFloatDisplay() {
  const { screen } = require('electron');
  const [x, y] = core.floatWindow.getPosition();
  const [w, h] = core.floatWindow.getSize();
  return screen.getDisplayMatching({ x, y, width: w, height: h });
}

function applyFloatPosition() {
  if (!core.floatWindow || core.floatWindow.isDestroyed()) return;
  const wa = getFloatDisplay().workArea;
  const [w, h] = core.floatWindow.getSize();
  let x, y;
  switch (floatDock.edge) {
    case 'bottom': x = floatDock.x ?? Math.round(wa.x + (wa.width - w) / 2); y = wa.y + wa.height - h; break;
    case 'left':   x = wa.x; y = floatDock.y ?? 0; break;
    case 'right':  x = wa.x + wa.width - w; y = floatDock.y ?? 0; break;
    default:       x = floatDock.x ?? Math.round(wa.x + (wa.width - w) / 2); y = wa.y; break; // top
  }
  floatMoving = true;
  core.floatWindow.setPosition(Math.round(x), Math.round(y));
  setTimeout(() => { floatMoving = false; }, 100);
}

function snapFloatToEdge() {
  if (!core.floatWindow || core.floatWindow.isDestroyed()) return;
  const wa = getFloatDisplay().workArea;
  const [x, y] = core.floatWindow.getPosition();
  const [w, h] = core.floatWindow.getSize();

  const dTop = y - wa.y;
  const dBottom = (wa.y + wa.height) - (y + h);
  const dLeft = x - wa.x;
  const dRight = (wa.x + wa.width) - (x + w);
  const min = Math.min(dTop, dBottom, dLeft, dRight);

  if (min === dBottom) {
    floatDock = { edge: 'bottom', x, y: wa.y + wa.height - h };
  } else if (min === dLeft) {
    floatDock = { edge: 'left', x: wa.x, y };
  } else if (min === dRight) {
    floatDock = { edge: 'right', x: wa.x + wa.width - w, y };
  } else {
    floatDock = { edge: 'top', x, y: wa.y };
  }
  applyFloatPosition();
  // 通知渲染进程翻转胶囊形状
  core.floatWindow.webContents.send('float-edge', { edge: floatDock.edge });
}

function createFloatWindow() {
  core.floatWindow = new BrowserWindow({
    width: 170, height: 26,
    frame: false, transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true, skipTaskbar: true, resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  core.floatWindow.setBackgroundColor('#00000000');
  core.floatWindow.loadFile(path.join(__dirname, 'renderer', 'float.html'));
  applyFloatPosition();
  core.floatWindow.setVisibleOnAllWorkspaces(true);
  core.floatWindow.on('close', (e) => { e.preventDefault(); core.floatWindow.hide(); });
}

function createWindow() {
  const appIcon = makeMultiSizeIcon([
    { size: 32, scale: 1 }, { size: 64, scale: 2 }, { size: 128, scale: 4 },
  ]);

  core.mainWindow = new BrowserWindow({
    width: 960, height: 750, minWidth: 960, minHeight: 750, resizable: true,
    icon: appIcon,
    backgroundColor: '#0d1117',
    // 隐藏系统标题栏，只留窗口控制按钮（由系统绘制）。
    // Windows：按钮在右上角，颜色可指定（titleBarOverlay）。原先只写了
    //   titleBarOverlay 却没写 titleBarStyle，配置不生效，所以一直是默认样式。
    // macOS：'hiddenInset' 保留左上角三个红黄绿圆点并内缩一点，
    //   颜色由系统控制、不可指定，所以 titleBarOverlay 不传。
    titleBarStyle: process.platform === 'win32' ? 'hidden'
      : process.platform === 'darwin' ? 'hiddenInset' : 'default',
    titleBarOverlay: process.platform === 'win32' ? {
      color: '#0d1117', symbolColor: '#8b949e', height: 34,
    } : undefined,
    // Mac 上圆点按钮占左上角，头部要留出左侧空间（见 renderer/style.css 的 .is-mac）
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 12 } : undefined,
    title: '飞书视频自动上传',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
    },
  });

  core.mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  core.mainWindow.setMenuBarVisibility(false);

  core.mainWindow.on('closed', () => { core.mainWindow = null; });

  core.mainWindow.on('close', async (e) => {
    e.preventDefault();

    if (core.closeAction === 'tray') { hideMainWindow(); return; }
    if (core.closeAction === 'quit') {
      const confirmed = await showQuitConfirm();
      if (confirmed) quitApp();
      return;
    }

    const { response, checkboxChecked } = await dialog.showMessageBox(core.mainWindow, {
      type: 'question',
      buttons: ['最小化到托盘', '退出程序', '取消'],
      defaultId: 0, cancelId: 2,
      checkboxLabel: '记住我的选择',
      title: '关闭窗口', message: '请选择关闭行为',
    });

    if (checkboxChecked) {
      core.closeAction = response === 0 ? 'tray' : 'quit';
      if (core.config) {
        core.config.closeAction = core.closeAction;
        try { fs.writeFileSync(core.getConfigFile(), JSON.stringify(core.config, null, 2), 'utf-8'); } catch (_) {}
      }
    }

    if (response === 0) { hideMainWindow(); }
    else if (response === 1) {
      const confirmed = await showQuitConfirm();
      if (confirmed) quitApp();
    }
  });
}

// ============================================================
// IPC
// ============================================================
function setupIPC() {
  ipcMain.handle('activate', (_event, code) => {
    const result = validateActivationCode(code);
    if (result.valid && !result.alreadyUsed) markActivationUsed(result.idx, '');
    return result;
  });

  ipcMain.handle('is-activated', () => isActivated());

  // 附上版本号给界面显示。只在返回值上加，不写进配置文件，
  // 否则存档里会留一个过期的版本号字段。
  ipcMain.handle('get-config', () => {
    // 即便还没有配置，也要把这几项带回去 ——
    // 数据目录不可写时 core.config 正好是 null，而那恰恰是最需要告诉用户的时候。
    // 返回对象里没有 activated 字段，界面仍会走到「弹激活框」那条分支。
    const base = core.config || {};
    return Object.assign({}, base, {
      appVersion: app.getVersion(),
      platform: process.platform,     // 界面要据此调整标题栏留白（Mac 圆点在左）
      dataDirError,                   // 非空表示数据目录不可写，配置存不下来
    });
  });

  ipcMain.handle('save-config', async (_event, cfg) => {
    if (core.config && core.config.activated) cfg.activated = true;
    delete cfg.appVersion;          // 界面传回来的也要摘掉
    delete cfg.platform;
    return await core.saveConfig(cfg);
  });

  ipcMain.handle('start-monitor', async () => {
    if (core.monitoring) return { success: false, message: '已在运行中' };

    core.monitoring = true;
    core.stopRequested = false;
    core.state = core.loadState();

    const prevDate = core.state.lastDate;
    const prevUsedRows = core.state.usedRows || 1;

    const today = core.getTodayMD();
    if (core.state.lastDate !== today) {
      core.sendLog('info', `日期变更: ${core.state.lastDate} → ${today}，重置表格状态`);
      core.state.layout = null;
      core.state.usedRows = 1;
      core.state.processedFiles = {};
      core.state.lastDate = today;
      core.saveState(core.state);
    }

    core.seen = {};
    for (const [fp] of Object.entries(core.state.processedFiles || {})) {
      try {
        // 存档里的键一律用正斜杠。Windows 下要换回反斜杠才能 stat；
        // macOS 本来就是正斜杠，换了会得到无效路径 —— seen 表整个为空，
        // 「文件更新后重传」就失效了。
        const real = process.platform === 'win32' ? fp.replace(/\//g, '\\') : fp;
        core.seen[real] = fs.statSync(real).mtimeMs;
      } catch (_) {}
    }

    if (!core.config || !core.config.productDir) {
      core.sendLog('error', '请先在设置中配置成品目录');
      core.monitoring = false;
      core.sendStatus(false);
      return { success: false, message: '请先在设置中配置成品目录' };
    }

    core.sendStatus(true);
    core.sendLog('info', '====== 监控已启动 ======');
    core.sendLog('info', `成品目录: ${core.config.productDir}`);
    if (core.config.rawDir) core.sendLog('info', `原始素材目录: ${core.config.rawDir}`);
    core.sendLog('info', `用户名: ${(core.config && core.config.userName) || '未设置'}`);

    const todayDir = core.getTodayDir();
    if (fs.existsSync(todayDir)) {
      core.sendLog('info', `当天文件夹已存在: 成品\\${today}`);
    } else {
      try {
        fs.mkdirSync(todayDir, { recursive: true });
        core.sendLog('info', `已创建当天文件夹: 成品\\${today}`);
      } catch (e) {
        core.sendLog('error', `创建文件夹失败: ${e.message}`);
      }
    }
    if (core.config && core.config.rawDir) {
      const rawDir = path.join(core.config.rawDir, today);
      if (fs.existsSync(rawDir)) {
        core.sendLog('info', `当天文件夹已存在: 原始素材\\${today}`);
      } else {
        try {
          fs.mkdirSync(rawDir, { recursive: true });
          core.sendLog('info', `已创建当天文件夹: 原始素材\\${today}`);
        } catch (e) {
          core.sendLog('error', `创建文件夹失败: ${e.message}`);
        }
      }
    }
    core.createDailyFolders();

    core.sendLog('info', '正在打开飞书表格...');
    try { await browser.ensureBrowser(); } catch (e) { core.sendLog('error', `浏览器启动失败: ${e.message}`); }

    // 跨天：整行删除昨天用过的行，表格回到只剩表头
    if (core.config && core.config.clearPreviousRows && prevDate && prevDate !== today && prevUsedRows > 1) {
      try {
        const page = core.playwrightCtx.page;
        if (page) await upload.deleteRowRange(page, 2, prevUsedRows);
        else core.sendLog('warn', '浏览器未就绪，跳过往期行清理');
      } catch (e) {
        core.sendLog('warn', `清除往期行失败: ${e.message}`);
      }
    }

    monitor.monitorLoop().catch(e => {
      core.sendLog('error', `监控崩溃: ${e.message}`);
      core.monitoring = false;
      core.sendStatus(false);
    });

    return { success: true };
  });

  ipcMain.handle('stop-monitor', () => {
    if (!core.monitoring) return { success: false, message: '未在运行' };
    core.stopRequested = true;
    core.monitoring = false;
    core.sendLog('info', '正在停止...');
    return { success: true };
  });

  ipcMain.handle('show-confirm', async (_event, message) => {
    const { response } = await dialog.showMessageBox(core.mainWindow, {
      type: 'question', buttons: ['取消', '确定'], defaultId: 1,
      title: '确认', message: message,
    });
    return response === 1;
  });

  ipcMain.handle('select-directory', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(core.mainWindow, {
      properties: ['openDirectory'],
    });
    if (canceled || filePaths.length === 0) return null;
    return filePaths[0];
  });

  // 档位切换时同步系统标题栏按钮的配色，否则三个按钮会和界面脱节
  ipcMain.on('set-titlebar-theme', (_event, { color, symbolColor }) => {
    if (process.platform !== 'win32') return;
    if (!core.mainWindow || core.mainWindow.isDestroyed()) return;
    try {
      core.mainWindow.setTitleBarOverlay({
        color: String(color || '#0d1117'),
        symbolColor: String(symbolColor || '#8b949e'),
        height: 34,
      });
      core.mainWindow.setBackgroundColor(String(color || '#0d1117'));
    } catch (_) {}
  });

  ipcMain.on('hide-table-view', () => {
    if (browser.tableView) { core.mainWindow.contentView.removeChildView(browser.tableView); }
  });
  ipcMain.on('show-table-view', () => {
    if (browser.tableView) { core.mainWindow.contentView.addChildView(browser.tableView); browser.updateTableViewBounds(); }
  });

  ipcMain.on('float-window-clicked', () => {
    if (core.mainWindow && !core.mainWindow.isDestroyed()) {
      core.mainWindow.isVisible() ? hideMainWindow() : showMainWindow();
    }
  });

  ipcMain.on('float-resize', (_event, { w, h }) => {
    if (core.floatWindow && !core.floatWindow.isDestroyed()) {
      // 尺寸+位置一次完成，避免中间态
      const wa = getFloatDisplay().workArea;
      let x, y;
      switch (floatDock.edge) {
        case 'bottom': x = floatDock.x ?? Math.round(wa.x + (wa.width - w) / 2); y = wa.y + wa.height - h; break;
        case 'left':   x = wa.x; y = floatDock.y ?? 0; break;
        case 'right':  x = wa.x + wa.width - w; y = floatDock.y ?? 0; break;
        default:       x = floatDock.x ?? Math.round(wa.x + (wa.width - w) / 2); y = wa.y; break; // top
      }
      floatMoving = true;
      // 临时切可缩放（resizable:false 时 setBounds 会被 Windows 钳制），调完切回，避免边缘出现拉伸光标
      core.floatWindow.setResizable(true);
      core.floatWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h });
      core.floatWindow.setResizable(false);
      setTimeout(() => { floatMoving = false; }, 100);
    }
  });

  // 手动拖拽：按下时记录起点
  ipcMain.on('float-drag-start', (_event, { sx, sy }) => {
    if (!core.floatWindow || core.floatWindow.isDestroyed()) return;
    dragCursorStart = { x: sx, y: sy };
    dragWinStart = { x: core.floatWindow.getPosition()[0], y: core.floatWindow.getPosition()[1] };
  });

  // 手动拖拽：移动中实时跟随
  ipcMain.on('float-drag-move', (_event, { sx, sy }) => {
    if (!core.floatWindow || core.floatWindow.isDestroyed()) return;
    if (!dragCursorStart || !dragWinStart) return;
    floatMoving = true;
    core.floatWindow.setPosition(
      dragWinStart.x + (sx - dragCursorStart.x),
      dragWinStart.y + (sy - dragCursorStart.y)
    );
    setTimeout(() => { floatMoving = false; }, 100);
  });

  // 手动拖拽：松手 → 立即吸附
  ipcMain.on('float-drag-end', () => {
    dragCursorStart = null;
    dragWinStart = null;
    snapFloatToEdge();
  });

  ipcMain.handle('get-status', () => ({ running: core.monitoring }));

  ipcMain.handle('update:restart', async () => { app.relaunch(); app.exit(0); });
}

// ============================================================
// 热更新
// ============================================================
let pendingUpdateVersion = null;

function safeRmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    // 逐个删文件再删目录
    try {
      for (const f of fs.readdirSync(dir)) {
        try { fs.rmSync(path.join(dir, f), { force: true }); } catch (_) {}
      }
      fs.rmdirSync(dir);
    } catch (_) {
      // 改名兜底，下次不会被检测到
      try { fs.renameSync(dir, dir + '.old'); } catch (_) {}
    }
  }
}

function checkPatchUpdate() {
  // Windows 上 Electron 的 ASAR 补丁 fs 会锁定文件，必须关闭
  process.noAsar = true;
  try {
    // 补丁放哪都认：
    //   Windows —— exe 同级的 patch/（一直如此，用户习惯）
    //   macOS   —— exe 同级在 .app 包体内部，用户不好放，
    //              所以也认数据目录下的 patch/
    const candidates = [
      path.join(path.dirname(process.execPath), 'patch'),
      path.join(core.CONFIG.dataDir, 'patch'),
    ];
    let patchDir = null;
    for (const d of candidates) {
      if (fs.existsSync(path.join(d, 'app.asar')) && fs.existsSync(path.join(d, 'patch.json'))) {
        patchDir = d;
        break;
      }
    }
    if (!patchDir) return;

    const patchAsar = path.join(patchDir, 'app.asar');
    const patchJson = path.join(patchDir, 'patch.json');

    const patchInfo = JSON.parse(fs.readFileSync(patchJson, 'utf-8'));
    const currentVer = app.getVersion();

    if (patchInfo.version === currentVer) {
      safeRmDir(patchDir);
      return;
    }

    const asarTarget = path.join(process.resourcesPath, 'app.asar');
    const asarBackup = asarTarget + '.bak';
    if (fs.existsSync(asarBackup)) fs.rmSync(asarBackup);
    if (fs.existsSync(asarTarget)) fs.copyFileSync(asarTarget, asarBackup);
    fs.copyFileSync(patchAsar, asarTarget);
    safeRmDir(patchDir);

    pendingUpdateVersion = patchInfo.version;
  } catch (e) {
    pendingUpdateVersion = null;
  } finally {
    process.noAsar = false;
  }
}

// ============================================================
// 应用启动
// ============================================================
app.whenReady().then(async () => {
  // 抢锁失败的实例不建窗口（app.quit() 是异步的，否则会闪一下）
  if (!gotTheLock) return;

  // 建数据目录。这里**绝不能让异常漏出去** ——
  // 它一抛，后面的 setupIPC() 就整段跳过，而窗口已经由 Electron 渲染出来，
  // 于是界面看着正常、但所有 IPC 调用全部失败：
  // 档位能调（纯 CSS，不走 IPC），设置点不开、启动卡在 STARTING、
  // 激活框也不弹（init() 第一行 await getConfig() 就被拒绝、整个函数中断）。
  // macOS 上尤其容易踩：旧版本把 data 放在 .app 包体内部，而包体常常只读。
  let dataDirOk = true;
  try {
    if (!fs.existsSync(core.CONFIG.dataDir)) {
      fs.mkdirSync(core.CONFIG.dataDir, { recursive: true });
    }
    // 真写一个文件验证可写 —— 某些情况下目录存在却不允许写入
    const probe = path.join(core.CONFIG.dataDir, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    dataDirOk = false;
    dataDirError = `${core.CONFIG.dataDir}\n${e && e.message || e}`;
  }

  if (dataDirOk) {
    const electronDataDir = path.join(core.CONFIG.dataDir, 'electron-data');
    try { app.setPath('userData', electronDataDir); } catch (_) {}
    try { core.cleanOldLogs(); } catch (_) {}
    try { loadUsedActivations(); } catch (_) {}
    try { core.config = core.loadConfig(); } catch (_) { core.config = null; }
    core.closeAction = (core.config && core.config.closeAction) || null;
  }

  setupIPC();
  checkPatchUpdate();

  createTray();
  createFloatWindow();
  createWindow();

  if (pendingUpdateVersion) {
    let notified = false;
    const notifyUpdate = () => {
      if (notified) return;
      notified = true;
      core.sendLog('info', `已更新到 v${pendingUpdateVersion}，重启后生效`);
      core.mainWindow.webContents.send('update-available', { version: pendingUpdateVersion });
    };
    core.mainWindow.webContents.on('did-finish-load', notifyUpdate);
    // 兜底：3 秒后如果页面已加载直接通知
    setTimeout(notifyUpdate, 3000);
  }

  if (core.config && core.config.tableUrl && !core.config.spreadsheetToken) {
    const m = core.config.tableUrl.match(/\/wiki\/([^/?]+)/);
    if (m) {
      core.config.spreadsheetToken = m[1];
      try { fs.writeFileSync(core.getConfigFile(), JSON.stringify(core.config, null, 2), 'utf-8'); } catch (_) {}
    }
  }
});

app.on('window-all-closed', () => {});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});