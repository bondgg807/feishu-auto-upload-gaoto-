/**
 * 监控模块 — 文件发现、重命名、稳定性检测、主循环
 */
'use strict';

const path = require('path');
const fs = require('fs');
const {
  CONFIG, sleep, sendLog, sendStatus, sendFloatStatus,
  getTodayMD, getDatePrefix, getTodayDir, createDailyFolders,
  isVideoFile, isUuidTempFile, saveState,
} = require('./core');
const { ensureBrowser, healthCheck, refreshTableForRetry } = require('./browser');
const { uploadOneFile, deleteRowRange, classifyFile, currentCellOf, computeRows } = require('./upload');

// 同一个文件最多重试几次。到上限后不再每轮扫描都试 ——
// 持续性失败（比如目标格被占用）会把日志刷满，真问题反而看不见。
// 文件被重新导出（修改时间变化）或重启监控后重新计数。
const MAX_UPLOAD_ATTEMPTS = 3;
const TABLE_RETRY_REASONS = new Set([
  'row_alloc_failed', 'browser_unavailable', 'table_not_ready', 'cell_read_failed', 'cell_nav_failed',
]);
let activeMonitor = null;

function replaceExistingFile(sourcePath, targetPath) {
  if (path.resolve(sourcePath) === path.resolve(targetPath)) return;
  if (!fs.existsSync(targetPath)) {
    fs.renameSync(sourcePath, targetPath);
    return;
  }

  const backupPath = `${targetPath}.replace-backup-${process.pid}-${Date.now()}`;
  fs.renameSync(targetPath, backupPath);
  try {
    fs.renameSync(sourcePath, targetPath);
  } catch (error) {
    try { fs.renameSync(backupPath, targetPath); }
    catch (restoreError) {
      error.message += ` (旧文件备份在 ${backupPath}，恢复失败: ${restoreError.message})`;
    }
    throw error;
  }

  try { fs.unlinkSync(backupPath); }
  catch (error) { sendLog('warn', `旧版本备份未能清理: ${path.basename(backupPath)} (${error.message})`); }
}

// ============================================================
// 文件重命名
// ============================================================
function needsRename(filePath, datePrefix) {
  const baseName = path.basename(filePath);
  return !/^\d{4}-[^-]+-/.test(baseName) && !baseName.startsWith(datePrefix + '-') && !/修改|迭代|修复/.test(baseName);
}

async function renameIfNeeded(filePath, datePrefix) {
  const core = require('./core');
  const dirName = path.dirname(filePath);
  const baseName = path.basename(filePath);

  if (!needsRename(filePath, datePrefix)) return filePath;

  const userName = (core.config && core.config.userName) || '';
  if (!userName) {
    sendLog('error', '请先在设置中填写用户名');
    return null;
  }
  const newName = `${datePrefix}-${userName}-${baseName}`;
  const newPath = path.join(dirName, newName);

  for (let retry = 0; retry < 5; retry++) {
    try {
      const replacing = fs.existsSync(newPath);
      replaceExistingFile(filePath, newPath);
      sendLog(replacing ? 'warn' : 'info', replacing
        ? `  重命名并替换旧文件: ${baseName} → ${newName}`
        : `  重命名: ${baseName} → ${newName}`);
      return newPath;
    } catch (e) {
      if (e.code === 'ENOENT') {
        sendLog('warn', `  重命名跳过: 文件已不存在 (${baseName})`);
        return null;
      }
      if (e.code === 'EBUSY' && retry < 4) {
        sendLog('warn', `  重命名被锁，等待重试... (${retry + 1}/5)`);
        await sleep(3000);
      } else {
        sendLog('error', `  重命名失败: ${e.message}`);
        return filePath;
      }
    }
  }
  return filePath;
}

// ============================================================
// 文件稳定性检测
// ============================================================
async function waitForStable(filePath, maxWaitMs = 60000, result = {}) {
  const core = require('./core');
  const checkInterval = 1000;
  let lastSize = -1;
  let lastMtime = -1;
  let lastIdentity = '';
  let stableCount = 0;
  const requiredStable = 10;

  result.reason = 'timeout';
  for (let elapsed = 0; elapsed <= maxWaitMs; elapsed += checkInterval) {
    if (core.stopRequested) {
      result.reason = 'stopped';
      return false;
    }
    try {
      const stat = fs.statSync(filePath);
      const identity = `${stat.dev}:${stat.ino}:${stat.ctimeMs}`;
      if (stat.size === lastSize && stat.mtimeMs === lastMtime && identity === lastIdentity && stat.size > 0) {
        stableCount++;
        if (stableCount >= requiredStable) {
          result.reason = 'stable';
          return true;
        }
      } else {
        stableCount = 0;
        lastSize = stat.size;
        lastMtime = stat.mtimeMs;
        lastIdentity = identity;
      }
    } catch (error) {
      result.reason = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unreadable';
      result.error = error.code || error.message;
      return false;
    }
    if (elapsed < maxWaitMs) await sleep(checkInterval);
  }
  return false;
}

function logUnstableFile(filePath, result) {
  const name = path.basename(filePath);
  if (result.reason === 'missing') {
    sendLog('info', `文件已移动或重命名，重新扫描: ${name}`);
  } else if (result.reason === 'unreadable') {
    sendLog('warn', `无法读取文件，稍后重试: ${name} (${result.error})`);
  } else if (result.reason !== 'stopped') {
    sendLog('warn', `文件尚未稳定，稍后重试: ${name}`);
  }
}

// ============================================================
// 文件发现
// ============================================================
function findVideoFiles(dir) {
  const results = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/^\.__jianying_export_temp_folder_/i.test(entry.name)) results.push(...findVideoFiles(full));
      } else if (entry.isFile() && isVideoFile(full)) {
        // macOS 在部分外置盘生成 ._ 元数据文件。也跳过旧版误加过命名前缀的文件。
        if (/^(?:\d{4}-[^-]+-)?\._/.test(entry.name) || isUuidTempFile(full)) continue;
        results.push(full);
      }
    }
  } catch (_) {}
  return results;
}

// 把旧版误记为“无版本”的整行改成正确版本，只有两列都属于同一版本且行号不变时才迁移。
function migrateLegacyVariant(state, cls, filePath) {
  const group = state.layout?.[cls.block]?.groups?.[cls.groupKey];
  const legacy = group?.variants?.[''];
  if (!legacy || group.variants[cls.variant] || legacy[cls.col] !== path.basename(filePath)) return false;
  const names = [legacy.D, legacy.E].filter(Boolean);
  if (!names.every(name => {
    const parsed = classifyFile(name);
    return parsed && parsed.block === cls.block && parsed.groupKey === cls.groupKey && parsed.variant === cls.variant;
  })) return false;
  const oldRows = computeRows(state.layout).rows;
  group.variants[cls.variant] = legacy;
  delete group.variants[''];
  group.order[group.order.indexOf('')] = cls.variant;
  const newRows = computeRows(state.layout).rows;
  const oldKey = `${cls.block}|${cls.groupKey}|`;
  const newKey = `${cls.block}|${cls.groupKey}|${cls.variant}`;
  if (oldRows.get(oldKey) !== newRows.get(newKey)) {
    group.variants[''] = legacy;
    delete group.variants[cls.variant];
    group.order[group.order.indexOf(cls.variant)] = '';
    return false;
  }
  for (const [file, record] of Object.entries(state.processedFiles || {})) {
    if (names.includes(path.basename(file)) && record.block === cls.block && (record.variant || '') === '') record.variant = cls.variant;
  }
  saveState(state);
  return true;
}

// ============================================================
// 监控主循环
// ============================================================
function canRetry(record) {
  return record?.skipped && record.reason !== 'classify_failed' && record.reason !== 'file_gone';
}

function requestFailedRetry() {
  const core = require('./core');
  const run = activeMonitor;
  if (!run || !core.monitoring || core.stopRequested) {
    return { success: false, message: '请在监控运行时使用重试' };
  }
  if (run.retry) return { success: false, message: '已有重试请求在处理' };
  const today = getTodayMD();
  if (core.state.lastDate !== today || !Object.values(core.state.processedFiles).some(canRetry)) {
    return { success: true, message: '今天没有可重试的失败项' };
  }
  return new Promise(resolve => {
    run.retry = { today, directory: getTodayDir(), resolve };
    sendLog('info', '已请求重试。将在当前文件处理完后执行。');
  });
}

async function prepareFailedRetry(request, files) {
  const core = require('./core');
  const isCurrent = () => !core.stopRequested && request.today === getTodayMD()
    && request.today === core.state.lastDate && request.directory === getTodayDir();
  if (!isCurrent()) return { success: false, message: '监控已停止或目录已切换，请重新发起重试' };
  const failed = files.map(file => core.state.processedFiles[file.replace(/\\/g, '/')]).filter(canRetry);
  if (!failed.length) return { success: true, message: '当前目录没有可重试的失败项' };
  try {
    if (failed.some(record => TABLE_RETRY_REASONS.has(record.reason))) {
      sendLog('info', '正在刷新飞书表格，恢复后重试失败项');
      await refreshTableForRetry();
    } else {
      await ensureBrowser(30);
    }
  } catch (error) {
    return { success: false, message: `飞书表格未就绪，重试未开始（${error.message}）` };
  }
  if (!isCurrent()) return { success: false, message: '监控已停止或目录已切换，请重新发起重试' };
  for (const record of failed) {
    record.attempts = 0;
    delete record.quietedAt;
  }
  saveState(core.state);
  sendLog('info', `已将 ${failed.length} 个失败文件重新加入扫描队列`);
  return { success: true };
}

async function monitorLoop() {
  const run = { retry: null };
  activeMonitor = run;
  try {
    await runMonitor(run);
  } finally {
    if (activeMonitor === run) activeMonitor = null;
    run.retry?.resolve({ success: false, message: '监控已结束，重试取消' });
  }
}

async function runMonitor(run) {
  const core = require('./core');
  let currentDate = getTodayMD();
  let lastHealthCheck = Date.now();

  while (!core.stopRequested) {
    try {
      const today = getTodayMD();

      if (today !== currentDate) {
        sendLog('info', `日期变更: ${currentDate} → ${today}`);

        // 昨天用到第几行：按版式结构算，而不是只看 usedRows。
        //
        // usedRows 记的是「写入那一刻的行号」，而插行只把已有内容往下顶，
        // 被顶到计数器之下的行，清理时就够不着了。
        // 例：混剪先落在第 2 行（usedRows=2），之后普通视频不断插在它上面，
        // 把它顶到第 9 行，而那些新文件都写在第 2~7 行、不会抬高 usedRows，
        // 于是清理只删到第 7 行，混剪那行留在表里 —— 这就是「隔天没删干净」。
        //
        // 结构算出来的 lastRow 才是真实末行。两者取大值：
        // 旧状态档可能没有 layout，这时仍退回 usedRows。
        let prevUsedRows = core.state.usedRows || 1;
        if (core.state.layout) {
          try {
            const { lastRow } = computeRows(core.state.layout);
            if (lastRow > prevUsedRows) {
              sendLog('info', `  按版式算到第 ${lastRow} 行（计数器记的是 ${prevUsedRows}）`);
              prevUsedRows = lastRow;
            }
          } catch (_) { /* 结构损坏就按计数器来 */ }
        }

        const todayDir = getTodayDir();
        if (!fs.existsSync(todayDir)) {
          try {
            fs.mkdirSync(todayDir, { recursive: true });
            sendLog('info', `已创建当天文件夹: 成品\\${today}`);
          } catch (e) {
            sendLog('error', `创建文件夹失败: ${e.message}`);
          }
        }
        if (core.config && core.config.rawDir) {
          const rawDir = path.join(core.config.rawDir, today);
          if (fs.existsSync(rawDir)) {
            sendLog('info', `当天文件夹已存在: 原始素材\\${today}`);
          } else {
            try {
              fs.mkdirSync(rawDir, { recursive: true });
              sendLog('info', `已创建当天文件夹: 原始素材\\${today}`);
            } catch (e) {
              sendLog('error', `创建文件夹失败: ${e.message}`);
            }
          }
        }
        createDailyFolders();

        // 跨天：把昨天用过的行整行删掉（不是只清内容），表格回到只剩表头
        if (core.config && core.config.clearPreviousRows && prevUsedRows > 1) {
          try {
            const page = core.playwrightCtx.page;
            if (!page || !await deleteRowRange(page, 2, prevUsedRows)) throw new Error('往期内容清理失败');
          } catch (e) {
            sendLog('error', `清除往期行失败，监控已停止: ${e.message}`);
            core.stopRequested = true;
            core.monitoring = false;
            break;
          }
        }

        currentDate = today;
        core.state.layout = null;
        core.state.usedRows = 1;
        core.state.processedFiles = {};
        core.state.lastDate = today;
        saveState(core.state);
      }

      const todayDir = getTodayDir();
      const files = findVideoFiles(todayDir);
      if (run.retry) {
        const request = run.retry;
        try {
          request.resolve(await prepareFailedRetry(request, files));
        } catch (error) {
          request.resolve({ success: false, message: `重试未开始（${error.message}）` });
        } finally {
          run.retry = null;
        }
        // 刷新表格期间可能跨天或切换目录，下一轮重新取文件列表。
        continue;
      }
      if (files.length) {
        const datePrefix = getDatePrefix();
        const handledPaths = new Set();

        for (const filePath of files) {
          if (core.stopRequested || run.retry) break;
          if (handledPaths.has(filePath)) continue;

          let pendingAttempts = 0;   // 这个文件此前已失败几次（见下面的重试上限）

          // 导出源文件必须先稳定，才能重命名或替换已有成品。
          const renaming = needsRename(filePath, datePrefix);
          const stability = {};
          if (renaming && !await waitForStable(filePath, 60000, stability)) {
            if (!core.stopRequested) logUnstableFile(filePath, stability);
            if (stability.reason === 'missing') break;
            continue;
          }
          let actualPath = await renameIfNeeded(filePath, datePrefix);
          if (actualPath === null) continue;
          handledPaths.add(actualPath);
          const normPath = actualPath.replace(/\\/g, '/');

          if (core.state.processedFiles[normPath]) {
            const rec = core.state.processedFiles[normPath];
            if (rec.skipped) {
              // 分类失败是文件名的问题，重试多少次都一样
              if (rec.reason === 'classify_failed' && !renaming) continue;

              // 其他失败允许重试（可能是浏览器临时断连这类），但要有上限。
              // 早先无条件删记录重试，遇到「格子被占用」这种持续性失败会
              // 每轮扫描重试一次、永不停止 —— 日志被刷满，真问题埋在里面看不见。
              const tries = rec.attempts || 0;
              if (tries >= MAX_UPLOAD_ATTEMPTS && !renaming) {
                let mt = null;
                try { mt = fs.statSync(actualPath).mtimeMs; } catch (_) {}
                // 文件被重新导出（修改时间变了）才给新的机会
                if (mt !== null && rec.mtimeAtSkip && mt !== rec.mtimeAtSkip) {
                  sendLog('info', `文件已更新，重新尝试: ${path.basename(actualPath)}`);
                } else {
                  if (!rec.quietedAt) {
                    sendLog('warn', `已重试 ${tries} 次仍失败，暂不再试: ${path.basename(actualPath)}`
                      + '（可点击「重试失败项」，或修改文件后自动重试）');
                    rec.quietedAt = new Date().toISOString();
                    saveState(core.state);
                  }
                  continue;
                }
              }
              // 保留已累计的次数，交给下面失败分支继续累加
              pendingAttempts = tries;
            } else {
              try {
                const mtime = fs.statSync(actualPath).mtimeMs;
                const lastSeen = core.seen[actualPath];
                if (renaming || (lastSeen && mtime !== lastSeen)) {
                  sendLog('found', `文件更新: ${path.basename(actualPath)}`);
                  if (core.stopRequested) break;
                  const stability = {};
                  if (!await waitForStable(actualPath, 60000, stability)) {
                    if (!core.stopRequested) logUnstableFile(actualPath, stability);
                    if (stability.reason === 'missing') break;
                    continue;
                  }
                  const uploadMtime = fs.statSync(actualPath).mtimeMs;
                  // 按结构现算目标格，不用存档里的地址 —— 插行会让行号下移，
                  // 存下来的绝对地址会过期，拿它重传就会传错格子
                  const cls = classifyFile(actualPath);
                  const oldRecord = core.state.processedFiles[normPath];
                  const versionChanged = cls && (oldRecord.variant || '') !== (cls.variant || '');
                  if (versionChanged && migrateLegacyVariant(core.state, cls, actualPath)) {
                    sendLog('info', `已修正旧版本记录: ${path.basename(actualPath)}`);
                  }
                  const liveCell = cls ? currentCellOf(core.state, cls) : null;
                  // 旧记录可能是 A、B 误共用的一格；找不到正确版本时分配新行，不能回退旧格。
                  const prevCell = liveCell || (versionChanged ? null : oldRecord.cell);
                  const result = await uploadOneFile(actualPath, prevCell);
                  if (result.success) {
                    core.state.processedFiles[normPath] = {
                      block: result.cls.block, theme: result.cls.theme,
                      variant: result.cls.variant, platform: result.cls.platform,
                      cell: result.cell, uploadedAt: new Date().toISOString(), mtimeAtUpload: uploadMtime,
                    };
                    core.seen[actualPath] = uploadMtime;
                    saveState(core.state);
                  }
                }
              } catch (_) {}
              continue;
            }
          }

          const todayCount = Object.values(core.state.processedFiles).filter(r => !r.skipped).length + 1;
          sendLog('found', `发现 (第 ${todayCount} 个): ${path.basename(actualPath)}`);
          sendFloatStatus('running', `上传中 (${todayCount})`);
          const stable = await waitForStable(actualPath, 60000, stability);
          if (core.stopRequested) break;
          if (!stable) {
            logUnstableFile(actualPath, stability);
            if (stability.reason === 'missing') break;
            continue;
          }

          let uploadMtime;
          try { uploadMtime = fs.statSync(actualPath).mtimeMs; } catch (_) { continue; }
          const result = await uploadOneFile(actualPath);
          if (result.reason === 'row_alloc_failed') {
            sendLog('warn', `表格插行未成功，跳过当前文件并继续监控: ${path.basename(actualPath)}`);
          }
          if (result.success) {
            core.state.processedFiles[normPath] = {
              block: result.cls.block,
              theme: result.cls.theme,
              variant: result.cls.variant,
              platform: result.cls.platform,
              cell: result.cell,
              uploadedAt: new Date().toISOString(),
              mtimeAtUpload: uploadMtime,
            };
            // 记录表格已用到第几行，供跨天删行用
            const rowNum = parseInt(String(result.cell).replace(/^[A-Z]+/, ''), 10);
            if (rowNum && rowNum > (core.state.usedRows || 1)) core.state.usedRows = rowNum;
            saveState(core.state);
          } else {
            let mt = null;
            try { mt = fs.statSync(actualPath).mtimeMs; } catch (_) {}
            core.state.processedFiles[normPath] = {
              skipped: true,
              reason: result.reason,
              attempts: pendingAttempts + 1,     // 累计失败次数，到上限就不再刷
              mtimeAtSkip: mt,                   // 文件重新导出后允许再试
              scannedAt: new Date().toISOString(),
            };
            saveState(core.state);
          }
          pendingAttempts = 0;

          if (result.success) core.seen[actualPath] = uploadMtime;
        }
      }
    } catch (e) {
      sendLog('error', `监控异常: ${e.message}`);
      try { await ensureBrowser(); } catch (_) {}
    }

    if (run.retry) continue;
    for (let i = 0; i < CONFIG.pollInterval; i++) {
      if (core.stopRequested || run.retry) break;
      await sleep(1000);
    }
    if (run.retry) continue;

    // 探活不必每轮（3秒）都做 —— 间隔 30 秒足够，也避免页面忙时反复重试拖慢主循环
    if (core.monitoring && !core.stopRequested && Date.now() - lastHealthCheck >= 30000) {
      lastHealthCheck = Date.now();
      await healthCheck();
    }
  }

  // 清理
  if (core.playwrightCtx.app) {
    try { await core.playwrightCtx.app.close(); } catch (_) {}
    core.playwrightCtx = { app: null, page: null };
  }
  const browser = require('./browser');
  if (browser.tableView) {
    core.mainWindow.contentView.removeChildView(browser.tableView);
    browser.tableView = null;
  }
  sendLog('info', '监控已停止');
  sendStatus(false);
}

module.exports = {
  renameIfNeeded, replaceExistingFile, waitForStable, findVideoFiles, migrateLegacyVariant,
  monitorLoop, requestFailedRetry, isMonitorActive: () => activeMonitor !== null,
};
