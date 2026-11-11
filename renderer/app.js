/**
 * 飞书视频自动上传 — 渲染进程（终端风格）
 */

// ============================================================
// DOM
// ============================================================
const $ = (id) => document.getElementById(id);

const $toggleBtn = $('toggleBtn');
const $statusBar = $('statusBar');
const $statusText = $('statusText');
const $logList = $('logList');
const $appVer = $('appVer');
const $appTitle = $('appTitle');

const $mFiles = $('mFiles');
const $mRow = $('mRow');
const $mDate = $('mDate');
const $mNow = $('mNow');

const $visSlider = $('visSlider');
const $sheetToggle = $('sheetToggle');
const $tableMount = $('tableMount');
const $app = $('app');
const $rain = $('rain');

const $activationModal = $('activationModal');
const $activationInput = $('activationInput');
const $activationError = $('activationError');
const $activationBtn = $('activationBtn');

const $firstRunModal = $('firstRunModal');
const $nameInput = $('nameInput');
const $nameError = $('nameError');
const $urlInput = $('urlInput');
const $urlError = $('urlError');
const $nameConfirmBtn = $('nameConfirmBtn');
const $productDirInput = $('productDirInput');
const $productDirError = $('productDirError');
const $productDirBrowseBtn = $('productDirBrowseBtn');
const $rawDirInput = $('rawDirInput');
const $rawDirBrowseBtn = $('rawDirBrowseBtn');

const $settingsModal = $('settingsModal');
const $settingsNameInput = $('settingsNameInput');
const $settingsNameError = $('settingsNameError');
const $settingsUrlInput = $('settingsUrlInput');
const $settingsUrlError = $('settingsUrlError');
const $settingsSaveBtn = $('settingsSaveBtn');
const $settingsCancelBtn = $('settingsCancelBtn');
const $settingsLink = $('settingsLink');
const $settingsClearRows = $('settingsClearRows');
const $settingsRain = $('settingsRain');
const $settingsProductDirInput = $('settingsProductDirInput');
const $settingsRawDirInput = $('settingsRawDirInput');
const $settingsProductDirBrowseBtn = $('settingsProductDirBrowseBtn');
const $settingsRawDirBrowseBtn = $('settingsRawDirBrowseBtn');

const $updateBar = $('updateBar');
const $updateBarText = $('updateBarText');
const $updateRestartBtn = $('updateRestartBtn');

// ============================================================
// 状态
// ============================================================
let running = false;
let logCount = 0;
const MAX_LOG = 300;

let visualLevel = 1;        // 0=LOW 1=MID 2=MAX
let rainEnabled = true;     // MAX 档是否开数字雨
let sheetCollapsed = false;
let todayCount = 0;

const LEVEL_CLASS = ['v-low', 'v-mid', 'v-max'];

// ============================================================
// 视觉档位
// ============================================================
// 各档对应的系统标题栏按钮配色（底色跟界面一致，图标色取档位的灰绿）
const TITLEBAR_THEME = [
  { color: '#0d1117', symbolColor: '#8b949e' },   // LOW
  { color: '#050a06', symbolColor: '#8fe8a0' },   // MID
  { color: '#000000', symbolColor: '#5ef08a' },   // MAX
];

function applyVisual(lv) {
  visualLevel = Math.max(0, Math.min(2, Number(lv) || 0));
  document.body.classList.remove('v-low', 'v-mid', 'v-max');
  document.body.classList.add(LEVEL_CLASS[visualLevel]);
  try { window.api.setTitleBarTheme(TITLEBAR_THEME[visualLevel]); } catch (_) {}
  $visSlider.dataset.pos = String(visualLevel);
  $visSlider.querySelectorAll('.seg').forEach((el) => {
    el.classList.toggle('on', Number(el.dataset.lv) === visualLevel);
  });
  // 标题大小写跟档位走（LOW 用小写，更像开发工具）
  $appTitle.textContent = visualLevel === 0 ? 'feishu-auto-upload' : 'FEISHU-AUTO-UPLOAD';
  document.querySelectorAll('.meta .k').forEach((el) => {
    const t = el.textContent.trim();
    el.textContent = (visualLevel === 0 ? t.toLowerCase() : t.toUpperCase()).padEnd(6, ' ') + ' ';
  });
  if (visualLevel === 2 && rainEnabled) startRain(); else stopRain();
}

$visSlider.addEventListener('click', async (e) => {
  const seg = e.target.closest('.seg');
  if (!seg) return;
  applyVisual(seg.dataset.lv);
  try {
    const cfg = (await window.api.getConfig()) || {};
    cfg.visualLevel = visualLevel;
    await window.api.saveConfig(cfg);
  } catch (_) {}
});

// ============================================================
// 数字雨（仅 MAX 档）
// ============================================================
let rainTimer = null;
function startRain() {
  if (rainTimer) return;
  const ctx = $rain.getContext('2d');
  const GLYPH = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﬧﬨ0123456789ABCDEF';
  const fs = 14;
  let drops = [];
  const fit = () => {
    $rain.width = window.innerWidth;
    $rain.height = window.innerHeight;
    const cols = Math.max(1, Math.floor($rain.width / fs));
    drops = new Array(cols).fill(0).map(() => Math.random() * $rain.height / fs);
  };
  fit();
  window.addEventListener('resize', fit);
  $rain._fit = fit;
  rainTimer = setInterval(() => {
    ctx.fillStyle = 'rgba(0,0,0,0.09)';
    ctx.fillRect(0, 0, $rain.width, $rain.height);
    ctx.font = fs + 'px monospace';
    for (let i = 0; i < drops.length; i++) {
      ctx.fillStyle = Math.random() > 0.97 ? '#d6ffe4' : '#2ecc71';
      ctx.fillText(GLYPH[Math.floor(Math.random() * GLYPH.length)], i * fs, drops[i] * fs);
      if (drops[i] * fs > $rain.height && Math.random() > 0.975) drops[i] = 0;
      drops[i] += 0.55;
    }
  }, 70);
}
function stopRain() {
  if (rainTimer) { clearInterval(rainTimer); rainTimer = null; }
  if ($rain._fit) { window.removeEventListener('resize', $rain._fit); $rain._fit = null; }
  try { $rain.getContext('2d').clearRect(0, 0, $rain.width, $rain.height); } catch (_) {}
}

// ============================================================
// 表格收起 / 展开
// ============================================================
function applySheet(collapsed) {
  sheetCollapsed = !!collapsed;
  $app.classList.toggle('collapsed', sheetCollapsed);
  $tableMount.classList.toggle('shut', sheetCollapsed);
  $tableMount.classList.toggle('open', !sheetCollapsed);
  $logList.classList.toggle('big', sheetCollapsed);
  $logList.classList.toggle('small', !sheetCollapsed);
  if (sheetCollapsed) window.api.hideTableView();
  else window.api.showTableView();
}

$sheetToggle.addEventListener('click', () => applySheet(!sheetCollapsed));

// ============================================================
// 信息行
// ============================================================
function updateDateTime() {
  const n = new Date();
  $mDate.textContent = `${n.getMonth() + 1}.${n.getDate()}`;
}
updateDateTime();
setInterval(updateDateTime, 30000);

// ============================================================
// 日志 —— 四列：时间 / 级别 / 内容 / 落点单元格
//
// 从日志文本里把「落点」和「行号」抽出来单独成列，这样竖着能对齐成列，
// 一眼能看出每个文件落在哪个格子。抽不出来就显示 —。
// ============================================================
const LV_MAP = {
  done:     { lv: 'DONE', cls: 'ok' },
  uploading:{ lv: 'UP',   cls: 'up' },
  found:    { lv: 'NEW',  cls: 'inf' },
  info:     { lv: 'SYS',  cls: 'inf' },
  warn:     { lv: 'WARN', cls: 'ins' },
  error:    { lv: 'ERR',  cls: 'err2' },
  skip:     { lv: 'SKIP', cls: 'inf' },
};

// 从消息里提取单元格地址（D5 / E12 这种）
function pickCell(msg) {
  const arrow = msg.match(/→\s*([A-Z]{1,3}\d+)\b/);
  if (arrow) return arrow[1];
  const target = msg.match(/目标:\s*([A-Z]{1,3}\d+)\b/);
  if (target) return target[1];
  const row = msg.match(/第\s*(\d+)\s*行/);
  if (row) return '行' + row[1];
  const any = msg.match(/\b([A-Z]{1,3}\d+)\b/);
  if (any) return any[1];
  return '—';
}

// 消息瘦身：去掉已经单独成列的信息和缩进
function slimMessage(msg) {
  return msg
    .replace(/^\s+/, '')
    .replace(/^✓\s*完成:\s*/, '')
    .replace(/^上传:\s*/, '')
    .replace(/^发现\s*\(第\s*\d+\s*个\):\s*/, '')
    .replace(/\s*→\s*[A-Z]{1,3}\d+\s*$/, '')
    .replace(/^\d{4}-[^-]+-/, '')          // 文件名日期和用户名前缀
    .replace(/\.(mp4|mov|avi|mkv)$/i, '')
    .trim() || msg.trim();
}

function addLog(type, message) {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n) => String(n).padStart(2, '0')).join(':');

  const map = LV_MAP[type] || { lv: 'SYS', cls: 'inf' };
  const cell = pickCell(message);
  const text = slimMessage(message);

  if (logCount === 0) {
    const empty = $logList.querySelector('.log-empty');
    if (empty) empty.remove();
  }

  const el = document.createElement('div');
  el.className = `lrow ${map.cls}`;
  el.innerHTML =
    `<span class="c-t">${time}</span>` +
    `<span class="c-l">${map.lv}</span>` +
    `<span class="c-m" title="${escapeHtml(message.trim())}">${escapeHtml(text)}</span>` +
    `<span class="c-r">${escapeHtml(cell)}</span>`;

  $logList.appendChild(el);
  logCount++;
  while (logCount > MAX_LOG) { $logList.firstChild.remove(); logCount--; }
  $logList.scrollTop = $logList.scrollHeight;

  // 顺带维护信息行
  if (type === 'done') {
    todayCount++;
    $mFiles.textContent = String(todayCount);
    const m = cell.match(/^[A-Z]+(\d+)$/);
    if (m) $mRow.textContent = m[1];
  }
  if (type === 'uploading' || type === 'found') $mNow.textContent = text.slice(0, 18);
}

function escapeHtml(str) {
  const d = document.createElement('div');
  d.textContent = String(str);
  return d.innerHTML;
}

// ============================================================
// 运行状态
// ============================================================
function setRunning(r) {
  running = r;
  $statusBar.classList.remove('state-running', 'state-stopped', 'state-error');
  if (r) {
    $toggleBtn.innerHTML = '<span class="ic">■</span>STOP';
    $toggleBtn.classList.add('stop');
    $statusBar.classList.add('state-running');
    $statusText.textContent = 'RUNNING';
  } else {
    $toggleBtn.innerHTML = '<span class="ic">▶</span>START';
    $toggleBtn.classList.remove('stop');
    $statusBar.classList.add('state-stopped');
    $statusText.textContent = 'STOPPED';
    $mNow.textContent = '—';
  }
}

$toggleBtn.addEventListener('click', async () => {
  if (running) {
    const ok = await window.api.showConfirm('确定要停止监控吗？');
    if (!ok) return;
    $toggleBtn.disabled = true;
    $toggleBtn.innerHTML = '<span class="ic">■</span>STOPPING';
    await window.api.stopMonitor();
    $toggleBtn.disabled = false;
  } else {
    $toggleBtn.disabled = true;
    $toggleBtn.innerHTML = '<span class="ic">▶</span>STARTING';
    // IPC 若没有处理器，invoke 会被拒绝；不接住的话后面两行都不执行，
    // 按钮就永远停在 STARTING，用户看不出发生了什么。
    try {
      const r = await window.api.startMonitor();
      if (!r || !r.success) addLog('error', (r && r.message) || '启动失败');
    } catch (e) {
      addLog('error', '启动失败：主进程未响应（' + (e && e.message || e) + '）');
      setRunning(false);
    }
    $toggleBtn.disabled = false;
  }
});

// ============================================================
// 设置
// ============================================================
$settingsLink.addEventListener('click', async () => {
  const cfg = (await window.api.getConfig()) || {};
  $settingsNameInput.value = cfg.userName || '';
  $settingsUrlInput.value = cfg.tableUrl || '';
  $settingsProductDirInput.value = cfg.productDir || '';
  $settingsRawDirInput.value = cfg.rawDir || '';
  $settingsClearRows.checked = !!cfg.clearPreviousRows;
  $settingsRain.checked = cfg.rainEnabled !== false;
  $settingsNameError.classList.add('hidden');
  $settingsUrlError.classList.add('hidden');
  $settingsModal.classList.remove('hidden');
  window.api.hideTableView();
  $settingsNameInput.focus();
});

function closeSettings() {
  $settingsModal.classList.add('hidden');
  if (!sheetCollapsed) window.api.showTableView();
}

$settingsCancelBtn.addEventListener('click', closeSettings);

$settingsSaveBtn.addEventListener('click', async () => {
  const name = $settingsNameInput.value.trim();
  const url = $settingsUrlInput.value.trim();
  const productDir = $settingsProductDirInput.value.trim();
  const rawDir = $settingsRawDirInput.value.trim();

  let ok = true;
  if (!name) { $settingsNameError.classList.remove('hidden'); ok = false; }
  else $settingsNameError.classList.add('hidden');
  if (!url) { $settingsUrlError.classList.remove('hidden'); ok = false; }
  else $settingsUrlError.classList.add('hidden');
  if (!productDir) { addLog('warn', '成品目录不能为空'); ok = false; }
  if (!ok) return;

  rainEnabled = $settingsRain.checked;
  await window.api.saveConfig({
    userName: name, tableUrl: url, productDir, rawDir,
    firstRun: false,
    clearPreviousRows: $settingsClearRows.checked,
    visualLevel, rainEnabled,
  });
  closeSettings();
  applyVisual(visualLevel);   // 数字雨开关可能变了
  addLog('info', `设置已更新: ${name}`);
});

[$settingsNameInput, $settingsUrlInput].forEach((el) => {
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') $settingsSaveBtn.click(); });
});

// ============================================================
// 首次使用
// ============================================================
$nameConfirmBtn.addEventListener('click', async () => {
  const name = $nameInput.value.trim();
  const url = $urlInput.value.trim();
  const productDir = $productDirInput.value.trim();
  const rawDir = $rawDirInput.value.trim();

  let ok = true;
  if (!name) { $nameError.classList.remove('hidden'); ok = false; }
  else $nameError.classList.add('hidden');
  if (!url) { $urlError.classList.remove('hidden'); ok = false; }
  else $urlError.classList.add('hidden');
  if (!productDir) { $productDirError.classList.remove('hidden'); ok = false; }
  else $productDirError.classList.add('hidden');
  if (!ok) return;

  await window.api.saveConfig({
    userName: name, tableUrl: url, productDir, rawDir: rawDir || '',
    firstRun: false, activated: true, visualLevel, rainEnabled,
  });
  $firstRunModal.classList.add('hidden');
  addLog('info', `欢迎，${name}，表格已关联`);
  addLog('info', `成品目录: ${productDir}`);
  if (rawDir) addLog('info', `原始素材目录: ${rawDir}`);
});

$nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') $urlInput.focus(); });
$urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') $productDirInput.focus(); });

// ============================================================
// 目录浏览
// ============================================================
async function browseDir(input) {
  const dir = await window.api.selectDirectory();
  if (dir) input.value = dir;
}
$productDirBrowseBtn.addEventListener('click', () => browseDir($productDirInput));
$rawDirBrowseBtn.addEventListener('click', () => browseDir($rawDirInput));
$settingsProductDirBrowseBtn.addEventListener('click', () => browseDir($settingsProductDirInput));
$settingsRawDirBrowseBtn.addEventListener('click', () => browseDir($settingsRawDirInput));

// ============================================================
// 激活
// ============================================================
$activationBtn.addEventListener('click', async () => {
  const code = $activationInput.value.trim();
  if (!code) {
    $activationError.textContent = '▲ 请输入激活码';
    $activationError.classList.remove('hidden');
    return;
  }
  $activationBtn.disabled = true;
  $activationBtn.textContent = 'VERIFYING';
  try {
    const r = await window.api.activate(code);
    if (r.valid) {
      const cfg = (await window.api.getConfig()) || {};
      cfg.activated = true;
      await window.api.saveConfig(cfg);
      $activationModal.classList.add('hidden');
      $firstRunModal.classList.remove('hidden');
      setTimeout(() => $nameInput.focus(), 100);
    } else {
      $activationError.textContent = '▲ ' + (r.reason || '激活码无效');
      $activationError.classList.remove('hidden');
    }
  } catch (_) {
    $activationError.textContent = '▲ 验证失败，请重试';
    $activationError.classList.remove('hidden');
  }
  $activationBtn.disabled = false;
  $activationBtn.textContent = 'ACTIVATE';
});

$activationInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $activationBtn.click();
});

// ESC 关设置
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$settingsModal.classList.contains('hidden')) closeSettings();
});

// ============================================================
// IPC
// ============================================================
window.api.onLogMessage(({ type, message }) => {
  addLog(type, message);
  if (type === 'error') {
    $statusBar.classList.remove('state-running', 'state-stopped');
    $statusBar.classList.add('state-error');
    $statusText.textContent = 'ERROR';
  } else if (running && $statusBar.classList.contains('state-error')) {
    $statusBar.classList.remove('state-error');
    $statusBar.classList.add('state-running');
    $statusText.textContent = 'RUNNING';
  }
});

window.api.onStatusChanged(({ running: r }) => {
  setRunning(r);
  $toggleBtn.disabled = false;
});

window.api.onUpdateAvailable(({ version }) => {
  $updateBarText.textContent = `发现新版本 v${version}，已下载，重启后生效`;
  $updateBar.classList.remove('hidden');
});

$updateRestartBtn.addEventListener('click', () => window.api.restartApp());

// ============================================================
// 初始化
// ============================================================
async function init() {
  // 取配置要容错：主进程若没注册 IPC（早先数据目录建失败就会这样），
  // 这里会抛错而让 init 整段中断 —— 结果是界面在、档位能调（纯 CSS），
  // 但激活框不弹、设置点不开、启动卡在 STARTING，看不出任何原因。
  let cfg = null;
  let ipcBroken = false;
  try {
    cfg = await window.api.getConfig();
  } catch (e) {
    ipcBroken = true;
    addLog('error', '主进程未就绪，功能不可用：' + (e && e.message || e));
  }

  if (cfg && cfg.appVersion) $appVer.textContent = 'v' + cfg.appVersion;
  // Mac 的窗口圆点在左上角，头部留白要换边（见 style.css 的 .is-mac）
  if (cfg && cfg.platform === 'darwin') document.body.classList.add('is-mac');
  rainEnabled = !cfg || cfg.rainEnabled !== false;
  applyVisual(cfg && cfg.visualLevel !== undefined ? cfg.visualLevel : 1);

  // 数据目录不可写：配置存不下来，先把原因明确告诉用户，不要让他们对着
  // 一个点不动的界面猜。
  if (ipcBroken || (cfg && cfg.dataDirError)) {
    const detail = (cfg && cfg.dataDirError) || '主进程 IPC 未注册';
    addLog('error', '数据目录无法写入，配置与日志都存不下来');
    addLog('error', detail);
    if (cfg && cfg.platform === 'darwin') {
      addLog('warn', '请把「飞书自动上传.app」拖到「应用程序」文件夹后再打开，');
      addLog('warn', '或先双击解压目录里的「首次使用.command」');
    }
    return;
  }

  if (!cfg || !cfg.activated) {
    $activationModal.classList.remove('hidden');
    setTimeout(() => $activationInput.focus(), 100);
    return;
  }

  if (!cfg || cfg.firstRun !== false) {
    $firstRunModal.classList.remove('hidden');
    setTimeout(() => $nameInput.focus(), 100);
  }

  try {
    const st = await window.api.getStatus();
    setRunning(!!(st && st.running));
  } catch (_) { setRunning(false); }
}

init();
