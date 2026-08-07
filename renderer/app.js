/**
 * 飞书视频自动上传 - 渲染进程
 */

// ============================================================
// DOM 元素
// ============================================================
const $toggleBtn = document.getElementById('toggleBtn');
const $statusBar = document.getElementById('statusBar');
const $statusText = document.getElementById('statusText');
const $statusSub = document.getElementById('statusSub');
const $headerDate = document.getElementById('headerDate');
const $logList = document.getElementById('logList');
const $activationModal = document.getElementById('activationModal');
const $activationInput = document.getElementById('activationInput');
const $activationError = document.getElementById('activationError');
const $activationBtn = document.getElementById('activationBtn');
const $firstRunModal = document.getElementById('firstRunModal');
const $nameInput = document.getElementById('nameInput');
const $nameError = document.getElementById('nameError');
const $urlInput = document.getElementById('urlInput');
const $urlError = document.getElementById('urlError');
const $nameConfirmBtn = document.getElementById('nameConfirmBtn');
const $settingsModal = document.getElementById('settingsModal');
const $settingsNameInput = document.getElementById('settingsNameInput');
const $settingsNameError = document.getElementById('settingsNameError');
const $settingsUrlInput = document.getElementById('settingsUrlInput');
const $settingsUrlError = document.getElementById('settingsUrlError');
const $settingsSaveBtn = document.getElementById('settingsSaveBtn');
const $settingsCancelBtn = document.getElementById('settingsCancelBtn');
const $settingsLink = document.getElementById('settingsLink');
const $settingsClearRows = document.getElementById('settingsClearRows');
const $updateBar = document.getElementById('updateBar');
const $updateBarText = document.getElementById('updateBarText');
const $updateRestartBtn = document.getElementById('updateRestartBtn');
const $productDirInput = document.getElementById('productDirInput');
const $productDirError = document.getElementById('productDirError');
const $productDirBrowseBtn = document.getElementById('productDirBrowseBtn');
const $rawDirInput = document.getElementById('rawDirInput');
const $rawDirError = document.getElementById('rawDirError');
const $rawDirBrowseBtn = document.getElementById('rawDirBrowseBtn');
const $settingsProductDirInput = document.getElementById('settingsProductDirInput');
const $settingsRawDirInput = document.getElementById('settingsRawDirInput');
const $settingsProductDirBrowseBtn = document.getElementById('settingsProductDirBrowseBtn');
const $settingsRawDirBrowseBtn = document.getElementById('settingsRawDirBrowseBtn');

// ============================================================
// 状态
// ============================================================
let running = false;
let logCount = 0;
const MAX_LOG = 100;

// ============================================================
// 日期时间
// ============================================================
function updateDateTime() {
  const now = new Date();
  const md = `${now.getMonth() + 1}.${now.getDate()}`;
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  $headerDate.textContent = `${md} · ${hm}`;
}

updateDateTime();
setInterval(updateDateTime, 30000);

// ============================================================
// 日志
// ============================================================
function addLog(type, message) {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  const time = `${h}:${m}:${s}`;

  const el = document.createElement('div');
  el.className = `log-item type-${type}`;
  el.innerHTML = `<span class="time">${time}</span>${escapeHtml(message)}`;

  // 移除空状态提示
  if (logCount === 0) {
    const empty = $logList.querySelector('.log-empty');
    if (empty) empty.remove();
  }

  $logList.appendChild(el);
  logCount++;

  // 限制数量
  while (logCount > MAX_LOG) {
    $logList.firstChild.remove();
    logCount--;
  }

  // 自动滚到底部
  $logList.scrollTop = $logList.scrollHeight;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ============================================================
// 状态 UI — 和浮窗一致的 CSS class 驱动
// ============================================================
function setRunning(r) {
  running = r;

  // 清旧状态类
  $statusBar.classList.remove('state-running', 'state-stopped', 'state-error', 'uploading');

  if (r) {
    $toggleBtn.textContent = '停止';
    $toggleBtn.className = 'btn btn-stop';
    $statusBar.classList.add('state-running');
    $statusText.textContent = '监控中…';
  } else {
    $toggleBtn.textContent = '启动';
    $toggleBtn.className = 'btn btn-start';
    $statusBar.classList.add('state-stopped');
    $statusText.textContent = '已停止';
    $statusSub.textContent = '';
  }
}

// ============================================================
// 按钮事件
// ============================================================
$toggleBtn.addEventListener('click', async () => {
  if (running) {
    const confirmed = await window.api.showConfirm('确定要停止监控吗？');
    if (!confirmed) return;
    $toggleBtn.disabled = true;
    $toggleBtn.textContent = '停止中…';
    await window.api.stopMonitor();
    $toggleBtn.disabled = false;
  } else {
    $toggleBtn.disabled = true;
    $toggleBtn.textContent = '启动中…';
    const result = await window.api.startMonitor();
    $toggleBtn.disabled = false;
    if (!result.success) {
      addLog('error', result.message || '启动失败');
    }
  }
});

// ============================================================
// 设置弹窗
// ============================================================
$settingsLink.addEventListener('click', async () => {
  const cfg = await window.api.getConfig();
  $settingsNameInput.value = (cfg && cfg.userName) || '';
  $settingsUrlInput.value = (cfg && cfg.tableUrl) || '';
  $settingsProductDirInput.value = (cfg && cfg.productDir) || '';
  $settingsRawDirInput.value = (cfg && cfg.rawDir) || '';
  $settingsClearRows.checked = (cfg && cfg.clearPreviousRows) || false;
  $settingsNameError.classList.add('hidden');
  $settingsUrlError.classList.add('hidden');
  $settingsModal.classList.remove('hidden');
  window.api.hideTableView();
  $settingsNameInput.focus();
});

$settingsCancelBtn.addEventListener('click', () => {
  $settingsModal.classList.add('hidden');
  window.api.showTableView();
});

$settingsSaveBtn.addEventListener('click', async () => {
  const name = $settingsNameInput.value.trim();
  const url = $settingsUrlInput.value.trim();
  const productDir = $settingsProductDirInput.value.trim();
  const rawDir = $settingsRawDirInput.value.trim();
  let ok = true;
  if (!name) { $settingsNameError.classList.remove('hidden'); ok = false; }
  else { $settingsNameError.classList.add('hidden'); }
  if (!url) { $settingsUrlError.classList.remove('hidden'); ok = false; }
  else { $settingsUrlError.classList.add('hidden'); }
  if (!productDir) { addLog('warn', '成品目录不能为空'); ok = false; }
  if (!ok) return;

  await window.api.saveConfig({ userName: name, tableUrl: url, productDir, rawDir, firstRun: false, clearPreviousRows: $settingsClearRows.checked });
  $settingsModal.classList.add('hidden');
  window.api.showTableView();
  addLog('info', `设置已更新: ${name}`);
});

// 回车保存
$settingsNameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $settingsSaveBtn.click();
});
$settingsUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $settingsSaveBtn.click();
});

// ============================================================
// 首次使用弹窗
// ============================================================
$nameConfirmBtn.addEventListener('click', async () => {
  const name = $nameInput.value.trim();
  const url = $urlInput.value.trim();
  const productDir = $productDirInput.value.trim();
  const rawDir = $rawDirInput.value.trim();
  let ok = true;
  if (!name) { $nameError.classList.remove('hidden'); ok = false; }
  else { $nameError.classList.add('hidden'); }
  if (!url) { $urlError.classList.remove('hidden'); ok = false; }
  else { $urlError.classList.add('hidden'); }
  if (!productDir) { $productDirError.classList.remove('hidden'); ok = false; }
  else { $productDirError.classList.add('hidden'); }
  if (!ok) return;

  await window.api.saveConfig({ userName: name, tableUrl: url, productDir, rawDir: rawDir || '', firstRun: false, activated: true });
  $firstRunModal.classList.add('hidden');
  addLog('info', `欢迎！你的名字: ${name}，表格已关联`);
  addLog('info', `成品目录: ${productDir}`);
  if (rawDir) addLog('info', `原始素材目录: ${rawDir}`);
});

$nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $urlInput.focus();
});
$urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $nameConfirmBtn.click();
});

// ============================================================
// 目录浏览按钮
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
// IPC 事件监听
// ============================================================
window.api.onLogMessage(({ type, message }) => {
  addLog(type, message);

  // 根据日志类型更新状态栏动画（和浮窗一致）
  if (type === 'uploading') {
    $statusBar.classList.add('uploading');
    $statusText.textContent = '上传中…';
  } else if (type === 'error') {
    $statusBar.classList.add('state-error');
    $statusText.textContent = '出错';
  } else if (type === 'found' || type === 'done' || type === 'info') {
    // 恢复监控中状态（如果正在运行）
    if (running) {
      $statusBar.classList.remove('uploading', 'state-error');
      $statusBar.classList.add('state-running');
      $statusText.textContent = '监控中…';
    }
  }
});

window.api.onStatusChanged(({ running: r }) => {
  setRunning(r);
  $toggleBtn.disabled = false;
});

// ============================================================
// 日志展开/收起
// ============================================================

// ============================================================
// 激活
// ============================================================
$activationBtn.addEventListener('click', async () => {
  const code = $activationInput.value.trim();
  if (!code) {
    $activationError.textContent = '请输入激活码';
    $activationError.classList.remove('hidden');
    return;
  }
  $activationBtn.disabled = true;
  $activationBtn.textContent = '验证中…';
  try {
    const result = await window.api.activate(code);
    if (result.valid) {
      // 标记已激活
      const cfg = await window.api.getConfig() || {};
      cfg.activated = true;
      await window.api.saveConfig(cfg);
      $activationModal.classList.add('hidden');
      // 进入首次使用
      $firstRunModal.classList.remove('hidden');
      setTimeout(() => $nameInput.focus(), 100);
    } else {
      $activationError.textContent = result.reason || '激活码无效';
      $activationError.classList.remove('hidden');
    }
  } catch (e) {
    $activationError.textContent = '验证失败，请重试';
    $activationError.classList.remove('hidden');
  }
  $activationBtn.disabled = false;
  $activationBtn.textContent = '激活';
});

$activationInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $activationBtn.click();
});

// ============================================================
// 热更新
// ============================================================
window.api.onUpdateAvailable(({ version }) => {
  $updateBarText.textContent = `发现新版本 v${version}，已自动更新，重启后生效`;
  $updateBar.classList.remove('hidden');
});

$updateRestartBtn.addEventListener('click', async () => {
  await window.api.restartApp();
});

// ============================================================
// 初始化
// ============================================================
async function init() {
  const cfg = await window.api.getConfig();

  // 更新路径信息
  if (cfg && cfg.productDir) {
    $statusSub.textContent = `成品: ${cfg.productDir}`;
  }

  // 先检查激活状态
  if (!cfg || !cfg.activated) {
    $activationModal.classList.remove('hidden');
    setTimeout(() => $activationInput.focus(), 100);
    return;
  }

  if (!cfg || cfg.firstRun !== false) {
    // 首次使用
    $firstRunModal.classList.remove('hidden');
    setTimeout(() => $nameInput.focus(), 100);
  }

  // 恢复运行状态
  const status = await window.api.getStatus();
  if (status && status.running) {
    setRunning(true);
  }
}

init();
