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
const browserSession = require('./browser-session');

core.setApp(app);
let dataDirError = null;
try { browserSession.configureStorage(app, core.CONFIG.dataDir); }
catch (error) { dataDirError = String(error.message || error); }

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

let quittingAfterFlush = false;
app.on('before-quit', event => {
  if (!gotTheLock || quittingAfterFlush) return;
  event.preventDefault();
  core.stopRequested = true;
  core.monitoring = false;
  browserSession.flushSession().catch(() => {
    core.sendLog('warn', '退出前保存登录状态失败，请检查数据目录');
  }).finally(() => {
    quittingAfterFlush = true;
    app.quit();
  });
});

// 全局异常记录到 data 目录，方便远程排障
process.on('uncaughtException', (err) => {
  try {
    fs.appendFileSync(path.join(core.CONFIG.dataDir, '_crash.log'),
      `[${new Date().toISOString()}] ${err && err.stack || err}\n`);
  } catch (_) {}
});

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

function makeTrayStatusIcon(status, progress = 0, pulse = 1) {
  const colors = { stopped: [255, 255, 255], running: [255, 255, 255], uploading: [60, 220, 110], error: [255, 75, 75] };
  const c = colors[status] || colors.stopped;
  const pct = status === 'uploading' ? Math.max(0, Math.min(100, progress)) / 100 : 1;
  const render = (size) => {
    const ss = 4, n = size * ss, hi = Buffer.alloc(n * n * 4, 0);
    const put = (x, y, color, alpha = 1) => {
      if (x < 0 || y < 0 || x >= n || y >= n) return;
      const i = (y * n + x) * 4;
      hi[i] = color[0]; hi[i + 1] = color[1]; hi[i + 2] = color[2]; hi[i + 3] = Math.round(255 * alpha);
    };
    const bolt = [
      [n*.59, n*.035], [n*.28, n*.53], [n*.48, n*.53],
      [n*.38, n*.965], [n*.75, n*.39], [n*.55, n*.39],
    ];
    const top = n * .035, bottom = n * .965;
    const track = [255, 255, 255];
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      let inside = false;
      for (let i = 0, j = bolt.length - 1; i < bolt.length; j = i++) {
        const [xi, yi] = bolt[i], [xj, yj] = bolt[j];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
      }
      if (!inside) continue;
      if (status !== 'uploading') {
        put(x, y, c);
        continue;
      }
      const wave = Math.sin((x / n) * Math.PI * 4) * n * .018;
      const waterline = bottom - pct * (bottom - top) + wave;
      const fill = Math.max(0.72, 0.86 + 0.14 * pulse);
      put(x, y, y >= waterline ? c.map(channel => Math.round(channel * fill)) : track);
    }
    if (status === 'uploading') {
      const lx = n * .84, ly = n * .17;
      const radius = n * .045;
      const halo = n * .105;
      for (let y = Math.floor(ly - halo); y <= Math.ceil(ly + halo); y++) {
        for (let x = Math.floor(lx - halo); x <= Math.ceil(lx + halo); x++) {
          const d = Math.hypot(x - lx, y - ly);
          if (d <= radius) put(x, y, c, 0.55 + pulse * 0.45);
          else if (d < halo) put(x, y, c, (1 - (d - radius) / (halo - radius)) * pulse * 0.55);
        }
      }
    }
    const out = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const i = (((y * ss + sy) * n) + x * ss + sx) * 4;
        const alpha = hi[i + 3] / 255;
        r += hi[i] * alpha; g += hi[i + 1] * alpha; b += hi[i + 2] * alpha; a += hi[i + 3];
      }
      const i = (y * size + x) * 4;
      out[i] = a ? Math.round(r * 255 / a) : 0;
      out[i + 1] = a ? Math.round(g * 255 / a) : 0;
      out[i + 2] = a ? Math.round(b * 255 / a) : 0;
      out[i + 3] = Math.round(a / 16);
    }
    return nativeImage.createFromBuffer(out, { width: size, height: size }).toPNG();
  };
  const icon = nativeImage.createEmpty();
  icon.addRepresentation({ scaleFactor: 1, buffer: render(18), width: 18, height: 18 });
  icon.addRepresentation({ scaleFactor: 2, buffer: render(36), width: 18, height: 18 });
  return icon;
}

// ============================================================
// 窗口 / 托盘 / 退出
// ============================================================
function createTray() {
  const icon = process.platform === 'darwin'
    ? makeTrayStatusIcon('stopped')
    : makeMultiSizeIcon([{ size: 16, scale: 1 }, { size: 32, scale: 2 }]);
  if (process.platform === 'darwin') icon.setTemplateImage(false);

  core.tray = new Tray(icon);
  core.tray.setToolTip('飞书视频自动上传');
  if (process.platform === 'darwin') {
    let animationTimer = null;
    let currentStatus = 'stopped';
    let currentProgress = 0;
    const renderStatus = (pulse = 1) => {
      if (!core.tray || core.tray.isDestroyed()) return;
      const statusIcon = makeTrayStatusIcon(currentStatus, currentProgress, pulse);
      statusIcon.setTemplateImage(false);
      core.tray.setImage(statusIcon);
    };
    core.setTrayUpdater((status, progress) => {
      currentStatus = status;
      currentProgress = progress;
      if (status === 'uploading') {
        if (!animationTimer) {
          animationTimer = setInterval(() => renderStatus((Math.sin(Date.now() / 420) + 1) / 2), 90);
        }
        renderStatus((Math.sin(Date.now() / 420) + 1) / 2);
      } else {
        if (animationTimer) clearInterval(animationTimer);
        animationTimer = null;
        renderStatus();
      }
    });
  }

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
  try { await browserSession.flushSession(); }
  catch (_) { core.sendLog('warn', '保存登录状态失败，请检查数据目录'); }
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
    frame: false, transparent: false, roundedCorners: false,
    backgroundColor: '#071009', hasShadow: false,
    alwaysOnTop: true, skipTaskbar: true, resizable: false,
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  core.floatWindow.setBackgroundColor('#071009');
  core.floatWindow.loadFile(path.join(__dirname, 'renderer', 'float.html'));
  applyFloatPosition();
  core.floatWindow.setVisibleOnAllWorkspaces(true);
  core.floatWindow.on('close', (e) => { e.preventDefault(); core.floatWindow.hide(); });
}

function createWindow() {
  const appIcon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  if (process.platform === 'darwin' && app.dock && !appIcon.isEmpty()) app.dock.setIcon(appIcon);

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
  // 附上版本号给界面显示。只在返回值上加，不写进配置文件，
  // 否则存档里会留一个过期的版本号字段。
  ipcMain.handle('get-config', () => {
    // 即便还没有配置，也要把这几项带回去 ——
    // 数据目录不可写时 core.config 正好是 null，而那恰恰是最需要告诉用户的时候。
    const base = core.config || {};
    return Object.assign({}, base, {
      appVersion: app.getVersion(),
      platform: process.platform,     // 界面要据此调整标题栏留白（Mac 圆点在左）
      dataDirError,                   // 非空表示数据目录不可写，配置存不下来
    });
  });

  ipcMain.handle('save-config', async (_event, cfg) => {
    delete cfg.appVersion;          // 界面传回来的也要摘掉
    delete cfg.platform;
    return await core.saveConfig(cfg);
  });

  ipcMain.handle('start-monitor', async () => {
    if (core.monitoring) return { success: false, message: '已在运行中' };
    if (monitor.isMonitorActive()) return { success: false, message: '监控正在停止，请稍等' };

    core.monitoring = true;
    core.stopRequested = false;
    core.state = core.loadState();
    // 明确重新启动监控时，重新尝试之前失败的文件，成功记录保持原样。
    let retryCount = 0;
    for (const record of Object.values(core.state.processedFiles || {})) {
      if (!record.skipped || record.reason === 'classify_failed') continue;
      record.attempts = 0;
      delete record.quietedAt;
      retryCount++;
    }
    if (retryCount) {
      core.saveState(core.state);
      core.sendLog('info', `重新启动监控，将重试 ${retryCount} 个未成功文件`);
    }

    const prevDate = core.state.lastDate;
    let prevUsedRows = core.state.usedRows || 1;
    if (core.state.layout) prevUsedRows = Math.max(prevUsedRows, upload.computeRows(core.state.layout).lastRow);

    const today = core.getTodayMD();

    core.seen = {};
    for (const [fp, record] of Object.entries(core.state.processedFiles || {})) {
      try {
        // 存档里的键一律用正斜杠。Windows 下要换回反斜杠才能 stat；
        // macOS 本来就是正斜杠，换了会得到无效路径 —— seen 表整个为空，
        // 「文件更新后重传」就失效了。
        const real = process.platform === 'win32' ? fp.replace(/\//g, '\\') : fp;
        core.seen[real] = record.mtimeAtUpload ?? fs.statSync(real).mtimeMs;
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
    try { await browser.ensureBrowser(); } catch (e) {
      core.monitoring = false;
      core.sendStatus(false);
      core.sendLog('error', `浏览器启动失败: ${e.message}`);
      return { success: false, message: e.message };
    }

    // 跨天：整行删除昨天用过的行，表格回到只剩表头
    if (core.config && core.config.clearPreviousRows && prevDate && prevDate !== today && prevUsedRows > 1) {
      try {
        const page = core.playwrightCtx.page;
        if (!page || !await upload.deleteRowRange(page, 2, prevUsedRows)) throw new Error('往期内容清理失败');
      } catch (e) {
        core.monitoring = false;
        core.sendStatus(false);
        core.sendLog('error', `清除往期行失败: ${e.message}`);
        return { success: false, message: e.message };
      }
    }

    if (prevDate !== today) {
      core.state.layout = null;
      core.state.usedRows = 1;
      core.state.processedFiles = {};
      core.state.lastDate = today;
      core.seen = {};
      core.saveState(core.state);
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

  ipcMain.handle('retry-failed', () => monitor.requestFailedRetry());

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

    const patchData = fs.readFileSync(patchAsar);
    const digest = crypto.createHash('md5').update(patchData).digest('hex');
    if (!patchInfo.version || patchInfo.asarSize !== patchData.length || patchInfo.asarMD5 !== digest) {
      throw new Error('补丁文件校验失败');
    }

    if (patchInfo.version === currentVer) {
      safeRmDir(patchDir);
      return;
    }

    const asarTarget = path.join(process.resourcesPath, 'app.asar');
    const asarBackup = asarTarget + '.bak';
    if (fs.existsSync(asarBackup)) fs.rmSync(asarBackup);
    if (fs.existsSync(asarTarget)) fs.copyFileSync(asarTarget, asarBackup);
    try {
      fs.copyFileSync(patchAsar, asarTarget);
    } catch (e) {
      if (fs.existsSync(asarBackup)) fs.copyFileSync(asarBackup, asarTarget);
      throw e;
    }
    safeRmDir(patchDir);

    pendingUpdateVersion = patchInfo.version;
  } catch (e) {
    pendingUpdateVersion = null;
    core.sendLog('error', `补丁更新失败: ${e.message}`);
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
    try { core.cleanOldLogs(); } catch (_) {}
    try { core.config = core.loadConfig(); } catch (_) { core.config = null; }
    core.closeAction = (core.config && core.config.closeAction) || null;
  }

  setupIPC();
  checkPatchUpdate();

  createTray();
  if (process.platform !== 'darwin') createFloatWindow();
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
