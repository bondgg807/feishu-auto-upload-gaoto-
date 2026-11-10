/**
 * Preload script - 安全桥接主进程与渲染进程
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 激活
  activate: (code) => ipcRenderer.invoke('activate', code),
  isActivated: () => ipcRenderer.invoke('is-activated'),

  // 配置
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (cfg) => ipcRenderer.invoke('save-config', cfg),

  // 监控控制
  startMonitor: () => ipcRenderer.invoke('start-monitor'),
  stopMonitor: () => ipcRenderer.invoke('stop-monitor'),
  getStatus: () => ipcRenderer.invoke('get-status'),
  showConfirm: (message) => ipcRenderer.invoke('show-confirm', message),
  selectDirectory: () => ipcRenderer.invoke('select-directory'),

  // 日志监听
  onLogMessage: (callback) => {
    ipcRenderer.on('log-message', (_event, data) => callback(data));
  },
  onStatusChanged: (callback) => {
    ipcRenderer.on('status-changed', (_event, data) => callback(data));
  },
  onFloatStatus: (callback) => {
    ipcRenderer.on('float-status-update', (_event, data) => callback(data));
  },
  floatClick: () => ipcRenderer.send('float-window-clicked'),
  floatResize: (size) => ipcRenderer.send('float-resize', { w: Math.round(Number(size.w) || 0), h: Math.round(Number(size.h) || 0) }),
  floatDragStart: (pos) => ipcRenderer.send('float-drag-start', { sx: Math.round(Number(pos.sx) || 0), sy: Math.round(Number(pos.sy) || 0) }),
  floatDragMove: (pos) => ipcRenderer.send('float-drag-move', { sx: Math.round(Number(pos.sx) || 0), sy: Math.round(Number(pos.sy) || 0) }),
  floatDragEnd: () => ipcRenderer.send('float-drag-end'),
  onFloatEdge: (callback) => ipcRenderer.on('float-edge', (_event, data) => callback(data)),
  onFloatProgress: (callback) => ipcRenderer.on('float-progress-update', (_event, data) => callback(data)),
  hideTableView: () => ipcRenderer.send('hide-table-view'),
  showTableView: () => ipcRenderer.send('show-table-view'),

  // 档位切换时同步系统标题栏按钮配色
  setTitleBarTheme: (t) => ipcRenderer.send('set-titlebar-theme', {
    color: String((t && t.color) || ''),
    symbolColor: String((t && t.symbolColor) || ''),
  }),

  // 热更新
  onUpdateAvailable: (callback) => ipcRenderer.on('update-available', (_event, data) => callback(data)),
  restartApp: () => ipcRenderer.invoke('update:restart'),
});
