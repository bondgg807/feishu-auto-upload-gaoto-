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
const { ensureBrowser, healthCheck } = require('./browser');
const { uploadOneFile, deleteRowRange, classifyFile, currentCellOf, computeRows } = require('./upload');

// 同一个文件最多重试几次。到上限后不再每轮扫描都试 ——
// 持续性失败（比如目标格被占用）会把日志刷满，真问题反而看不见。
// 文件被重新导出（修改时间变化）或重启监控后重新计数。
const MAX_UPLOAD_ATTEMPTS = 3;

// ============================================================
// 文件重命名
// ============================================================
function renameIfNeeded(filePath, datePrefix) {
  const core = require('./core');
  const dirName = path.dirname(filePath);
  const baseName = path.basename(filePath);

  if (/^\d{4}-[^-]+-/.test(baseName)) return filePath;
  if (baseName.startsWith(datePrefix + '-')) return filePath;
  if (/修改|迭代|修复/.test(baseName)) return filePath;

  const userName = (core.config && core.config.userName) || 'gzd';
  const newName = `${datePrefix}-${userName}-${baseName}`;
  const newPath = path.join(dirName, newName);

  for (let retry = 0; retry < 5; retry++) {
    try {
      fs.renameSync(filePath, newPath);
      sendLog('info', `  重命名: ${baseName} → ${newName}`);
      return newPath;
    } catch (e) {
      if (e.code === 'ENOENT') {
        sendLog('warn', `  重命名跳过: 文件已不存在 (${baseName})`);
        return null;
      }
      if (e.code === 'EBUSY' && retry < 4) {
        sendLog('warn', `  重命名被锁，等待重试... (${retry + 1}/5)`);
        const end = Date.now() + 3000;
        while (Date.now() < end) { /* wait */ }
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
async function waitForStable(filePath, maxWaitMs = 15000) {
  const core = require('./core');
  const checkInterval = 1000;
  let lastSize = -1;
  let stableCount = 0;
  const requiredStable = 3;

  for (let elapsed = 0; elapsed < maxWaitMs; elapsed += checkInterval) {
    if (core.stopRequested) return false;
    await sleep(checkInterval);
    try {
      const stat = fs.statSync(filePath);
      if (stat.size === lastSize && stat.size > 0) {
        stableCount++;
        if (stableCount >= requiredStable) return true;
      } else {
        stableCount = 0;
        lastSize = stat.size;
      }
    } catch (_) {
      stableCount = 0;
    }
  }
  return true;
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
        results.push(...findVideoFiles(full));
      } else if (entry.isFile() && isVideoFile(full)) {
        if (isUuidTempFile(full)) continue;
        results.push(full);
      }
    }
  } catch (_) {}
  return results;
}

// ============================================================
// 监控主循环
// ============================================================
async function monitorLoop() {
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
            if (page) await deleteRowRange(page, 2, prevUsedRows);
            else sendLog('warn', '浏览器未就绪，跳过往期行清理');
          } catch (e) {
            sendLog('warn', `清除往期行失败: ${e.message}`);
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
      if (fs.existsSync(todayDir)) {
        const datePrefix = getDatePrefix();
        const files = findVideoFiles(todayDir);

        for (const filePath of files) {
          if (core.stopRequested) break;

          let pendingAttempts = 0;   // 这个文件此前已失败几次（见下面的重试上限）

          let actualPath = renameIfNeeded(filePath, datePrefix);
          if (actualPath === null) continue;
          const normPath = actualPath.replace(/\\/g, '/');

          if (core.state.processedFiles[normPath]) {
            const rec = core.state.processedFiles[normPath];
            if (rec.skipped) {
              // 分类失败是文件名的问题，重试多少次都一样
              if (rec.reason === 'classify_failed') continue;

              // 其他失败允许重试（可能是浏览器临时断连这类），但要有上限。
              // 早先无条件删记录重试，遇到「格子被占用」这种持续性失败会
              // 每轮扫描重试一次、永不停止 —— 日志被刷满，真问题埋在里面看不见。
              const tries = rec.attempts || 0;
              if (tries >= MAX_UPLOAD_ATTEMPTS) {
                let mt = null;
                try { mt = fs.statSync(actualPath).mtimeMs; } catch (_) {}
                // 文件被重新导出（修改时间变了）才给新的机会
                if (mt !== null && rec.mtimeAtSkip && mt !== rec.mtimeAtSkip) {
                  sendLog('info', `文件已更新，重新尝试: ${path.basename(actualPath)}`);
                } else {
                  if (!rec.quietedAt) {
                    sendLog('warn', `已重试 ${tries} 次仍失败，暂不再试: ${path.basename(actualPath)}`
                      + `（修改文件或重启监控后会重新尝试）`);
                    rec.quietedAt = new Date().toISOString();
                    saveState(core.state);
                  }
                  continue;
                }
              }
              // 保留已累计的次数，交给下面失败分支继续累加
              pendingAttempts = tries;
              delete core.state.processedFiles[normPath];
            } else {
              try {
                const mtime = fs.statSync(actualPath).mtimeMs;
                const lastSeen = core.seen[actualPath];
                core.seen[actualPath] = mtime;
                if (lastSeen && mtime > lastSeen) {
                  sendLog('found', `文件更新: ${path.basename(actualPath)}`);
                  if (core.stopRequested) break;
                  // 按结构现算目标格，不用存档里的地址 —— 插行会让行号下移，
                  // 存下来的绝对地址会过期，拿它重传就会传错格子
                  const cls = classifyFile(actualPath);
                  const liveCell = cls ? currentCellOf(core.state, cls) : null;
                  const prevCell = liveCell || core.state.processedFiles[normPath].cell;
                  const result = await uploadOneFile(actualPath, prevCell);
                  if (result.success) {
                    core.state.processedFiles[normPath] = {
                      block: result.cls.block, theme: result.cls.theme,
                      variant: result.cls.variant, platform: result.cls.platform,
                      cell: result.cell, uploadedAt: new Date().toISOString(),
                    };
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
          await waitForStable(actualPath);
          if (core.stopRequested) break;

          const result = await uploadOneFile(actualPath);
          if (result.success) {
            core.state.processedFiles[normPath] = {
              block: result.cls.block,
              theme: result.cls.theme,
              variant: result.cls.variant,
              platform: result.cls.platform,
              cell: result.cell,
              uploadedAt: new Date().toISOString(),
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

          try { core.seen[actualPath] = fs.statSync(actualPath).mtimeMs; } catch (_) {}
        }
      }
    } catch (e) {
      sendLog('error', `监控异常: ${e.message}`);
      try { await ensureBrowser(); } catch (_) {}
    }

    for (let i = 0; i < CONFIG.pollInterval; i++) {
      if (core.stopRequested) break;
      await sleep(1000);
    }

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

module.exports = { renameIfNeeded, waitForStable, findVideoFiles, monitorLoop };