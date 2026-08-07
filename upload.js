/**
 * 上传模块 — 分类、行分配、上传、验证、表格操作
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { CONFIG, sleep, sendLog, sendFloatProgress, sendFloatStatus } = require('./core');
const { ensureBrowser, dismissOverwriteDialog } = require('./browser');

// ============================================================
// 文件名解析
// ============================================================
function classifyFile(filePath) {
  const baseName = path.basename(filePath, path.extname(filePath));
  const clean = baseName.replace(/^\d{4}-[^-]+-/, '');

  let platform, col;
  const lower = clean.toLowerCase();
  if (lower.includes('视频号')) {
    platform = '视频号';
    col = 'E';
  } else if (lower.includes('ip')) {
    platform = 'IP';
    col = 'D';
  } else {
    sendLog('warn', `  无法判断平台: ${baseName}`);
    return null;
  }

  const variantMatch = clean.match(/【([A-C])】/);
  if (!variantMatch) {
    sendLog('warn', `  无法提取变体: ${baseName}`);
    return null;
  }
  const variant = variantMatch[1];

  const parts = clean.split('】');
  const lastPart = parts[parts.length - 1];
  const keyword = lastPart.split('-').filter(s => s.trim()).shift() || '';
  if (!keyword) {
    sendLog('warn', `  无法提取关键词: ${baseName}`);
    return null;
  }

  const isModification = /修改|迭代|修复/.test(baseName);
  return { keyword, variant, platform, col, baseName: clean, isModification };
}

// ============================================================
// 行分配
// ============================================================
const VARIANT_OFFSET = { A: 0, B: 1, C: 2 };

function allocateCell(stateObj, classification) {
  const { keyword, variant, col, isModification } = classification;

  if (isModification) {
    const row = stateObj.nextRow;
    stateObj.nextRow += 1;
    sendLog('info', `  修改/迭代 "${keyword}" → 行 ${row} (独立行)`);
    return `${col}${row}`;
  }

  const existingKw = stateObj.keywords[keyword];

  if (existingKw && existingKw.variants[variant][col] !== null) {
    sendLog('info', `  关键词 "${keyword}" ${variant}${col} 已占用，分配新行`);
    const row = stateObj.nextRow;
    stateObj.nextRow += 3;
    stateObj.keywords[keyword] = {
      startRow: row,
      variants: {
        A: { D: null, E: null },
        B: { D: null, E: null },
        C: { D: null, E: null },
      },
    };
    const newRow = row + VARIANT_OFFSET[variant];
    return `${col}${newRow}`;
  }

  if (!existingKw) {
    stateObj.keywords[keyword] = {
      startRow: stateObj.nextRow,
      variants: {
        A: { D: null, E: null },
        B: { D: null, E: null },
        C: { D: null, E: null },
      },
    };
    stateObj.keywordOrder.push(keyword);
    sendLog('info', `  新关键词 "${keyword}" → 行 ${stateObj.nextRow}-${stateObj.nextRow + 2}`);
    stateObj.nextRow += 3;
  }

  const kw = stateObj.keywords[keyword];
  const row = kw.startRow + VARIANT_OFFSET[variant];
  return `${col}${row}`;
}

// ============================================================
// 单元格验证
// ============================================================
async function checkCellFromPage(cell, fileName) {
  try {
    await ensureBrowser();
    const core = require('./core');
    const page = core.playwrightCtx.page;

    const navOk = await page.evaluate(({ cellAddr, selector }) => {
      const ns = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const nb = document.querySelector(selector);
      if (!nb) return false;
      ns.call(nb, cellAddr);
      nb.dispatchEvent(new Event('input', { bubbles: true }));
      nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return true;
    }, { cellAddr: cell, selector: CONFIG.selectors.cellInput });

    if (!navOk) return false;
    await sleep(2000);

    const hasError = await page.evaluate(() => {
      const toasts = document.querySelectorAll('[class*="toast"], [class*="notification"], [class*="message"]');
      for (const t of toasts) {
        if (t.textContent && /失败|错误|无法|不支持|过大/.test(t.textContent)) return true;
      }
      return false;
    });

    if (hasError) {
      sendLog('warn', '  页面显示错误提示');
      return false;
    }

    const hasContent = await page.evaluate((fname) => {
      const all = document.querySelectorAll('*');
      for (const el of all) {
        if (el.children.length === 0 && el.textContent && el.textContent.includes(fname)) {
          return true;
        }
      }
      return false;
    }, fileName);

    return hasContent;
  } catch (_) {
    return false;
  }
}

// ============================================================
// 清除单元格内容
// ============================================================
async function clearCellContent(page, cell) {
  try {
    const navOk = await page.evaluate(({ cellAddr, selector }) => {
      const ns = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const nb = document.querySelector(selector);
      if (!nb) return false;
      ns.call(nb, cellAddr);
      nb.dispatchEvent(new Event('input', { bubbles: true }));
      nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      nb.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return true;
    }, { cellAddr: cell, selector: CONFIG.selectors.cellInput });

    if (!navOk) {
      sendLog('warn', `  clearCell: 无法导航到 ${cell}`);
      return false;
    }

    await sleep(500);
    await page.keyboard.press('Delete');
    sendLog('info', `  已清除 ${cell} 旧内容`);
    await sleep(500);
    return true;
  } catch (e) {
    sendLog('warn', `  clearCell 异常: ${e.message}`);
    return false;
  }
}

// ============================================================
// 清除表格行
// ============================================================
async function clearTableRows(startRow, endRow) {
  const core = require('./core');
  const page = core.playwrightCtx.page;
  if (!page) return;

  const rowCount = endRow - startRow + 1;
  sendLog('info', `清除往期内容: D/E列 第${startRow}行 ~ 第${endRow}行`);

  const navToCell = async (cell) => {
    const ok = await page.evaluate(({ cellAddr, selector }) => {
      const ns = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const nb = document.querySelector(selector);
      if (!nb) return false;
      ns.call(nb, cellAddr);
      nb.dispatchEvent(new Event('input', { bubbles: true }));
      nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      nb.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return true;
    }, { cellAddr: cell, selector: CONFIG.selectors.cellInput });
    if (!ok) {
      sendLog('warn', `  清除: 无法导航到 ${cell}`);
      throw new Error(`nav_failed:${cell}`);
    }
    await sleep(300);
  };

  const clearColumn = async (col) => {
    await navToCell(`${col}${startRow}`);
    await page.keyboard.down('Shift');
    for (let i = 0; i < rowCount; i++) {
      await page.keyboard.press('ArrowDown');
      await sleep(80);
    }
    await page.keyboard.up('Shift');
    await sleep(200);
    await page.keyboard.press('Delete');
    await sleep(500);
    sendLog('info', `  已清除 ${col}${startRow}:${col}${endRow}`);
  };

  await clearColumn('D');
  await clearColumn('E');
  sendLog('info', '  清除完成');
}

// ============================================================
// 核心上传
// ============================================================
async function uploadOneFile(filePath, targetCell = null) {
  const core = require('./core');
  const fileName = path.basename(filePath);

  if (!fs.existsSync(filePath)) {
    sendLog('skip', `跳过 (文件已移走): ${fileName}`);
    return { success: false, reason: 'file_gone' };
  }

  const cls = classifyFile(filePath);
  if (!cls) {
    sendLog('skip', `跳过 (无法分类): ${fileName}`);
    return { success: false, reason: 'classify_failed' };
  }

  sendLog('uploading', `上传: ${fileName} (${cls.keyword}-${cls.variant} → ${cls.col}列)`);

  const cell = targetCell || allocateCell(core.state, cls);
  sendLog('info', `  目标: ${cell}`);

  let dragResult = '';
  let page = null;
  let fileSize = 0;
  for (let attempt = 0; attempt <= CONFIG.maxRetries; attempt++) {
    if (core.stopRequested) return { success: false, reason: 'stopped' };

    if (attempt > 0) {
      const delay = CONFIG.retryDelays[attempt - 1] || 60;
      sendLog('warn', `  重试 ${attempt}/${CONFIG.maxRetries}，等待 ${delay}s...`);
      await sleep(delay * 1000);
      if (core.stopRequested) return { success: false, reason: 'stopped' };
    }

    try {
      await ensureBrowser();
      page = core.playwrightCtx.page;

      const navResult = await page.evaluate(({ cellAddr, selector }) => {
        const ns = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const nb = document.querySelector(selector);
        if (!nb) return 'ERR:no_cell_input';
        ns.call(nb, cellAddr);
        nb.dispatchEvent(new Event('input', { bubbles: true }));
        nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        nb.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        return 'ok';
      }, { cellAddr: cell, selector: CONFIG.selectors.cellInput });

      if (navResult !== 'ok') {
        sendLog('error', `  无法定位单元格 ${cell} (${navResult})`);
        if (attempt === CONFIG.maxRetries) return { success: false, reason: 'cell_nav_failed' };
        continue;
      }

      if (targetCell) {
        await clearCellContent(page, cell);
      }

      await page.evaluate((tempId) => {
        const old = document.getElementById(tempId);
        if (old) old.remove();
        const i = document.createElement('input');
        i.type = 'file';
        i.id = tempId;
        i.style.display = 'none';
        document.body.appendChild(i);
      }, CONFIG.selectors.tempFileId);

      fileSize = (() => { try { return fs.statSync(filePath).size; } catch (_) { return 0; } })();
      await page.evaluate(() => {
        window.__uploadAccum = 0;
        window.__uploadProgress = { loaded: 0, total: 0, pct: 0 };
      });
      await page.evaluate((fileTotal) => {
        window.__uploadTotal = fileTotal || 1;
        window.__uploadAccum = 0;
        window.__uploadProgress = { loaded: 0, total: fileTotal, pct: 0 };
        if (window.__uploadHooked) return;
        window.__uploadHooked = true;

        const activeReqs = new Map();
        const OrigXHR = window.XMLHttpRequest;
        const HookedXHR = function () {
          const xhr = new OrigXHR();
          xhr.addEventListener('loadstart', () => {
            activeReqs.set(xhr, 0);
            xhr.upload.addEventListener('progress', (e) => {
              if (!e.lengthComputable || e.total < 50000) return;
              const prev = activeReqs.get(xhr) || 0;
              const inc = e.loaded - prev;
              if (inc > 0) {
                activeReqs.set(xhr, e.loaded);
                window.__uploadAccum += inc;
                const pct = Math.min(Math.round(window.__uploadAccum / window.__uploadTotal * 100), 99);
                window.__uploadProgress = { loaded: window.__uploadAccum, total: window.__uploadTotal, pct };
              }
            });
            xhr.addEventListener('loadend', () => { activeReqs.delete(xhr); });
          });
          return xhr;
        };
        HookedXHR.prototype = OrigXHR.prototype;
        HookedXHR.UNSENT = OrigXHR.UNSENT;
        HookedXHR.OPENED = OrigXHR.OPENED;
        HookedXHR.HEADERS_RECEIVED = OrigXHR.HEADERS_RECEIVED;
        HookedXHR.LOADING = OrigXHR.LOADING;
        HookedXHR.DONE = OrigXHR.DONE;
        window.XMLHttpRequest = HookedXHR;
      }, fileSize);

      await page.evaluate(({ tempId, filePath, fileName }) => {
        const fs = require('fs');
        const path = require('path');
        const ext = path.extname(fileName).toLowerCase();
        const mimeMap = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv' };
        const mime = mimeMap[ext] || 'video/mp4';
        const buffer = fs.readFileSync(filePath);
        const blob = new Blob([buffer], { type: mime });
        const file = new File([blob], fileName, { type: mime });
        const dt = new DataTransfer();
        dt.items.add(file);
        const input = document.getElementById(tempId);
        input.files = dt.files;
      }, { tempId: CONFIG.selectors.tempFileId, filePath, fileName });

      dragResult = await page.evaluate(({ tempId, canvasSelector }) => {
        const i = document.getElementById(tempId);
        if (!i) return 'ERR:no_temp_input';
        const f = i.files[0];
        if (!f || f.size === 0) return 'ERR:file_size_zero';

        const dt = new DataTransfer();
        dt.items.add(f);

        let target = document.querySelector(canvasSelector);
        if (!target) {
          target = document.querySelector('div[class*="spreadsheet"]') ||
                    document.querySelector('div[class*="sheet"]') ||
                    document.body;
        }

        const opts = (el) => ({
          bubbles: true, cancelable: true, dataTransfer: dt,
          clientX: 500, clientY: 300,
          screenX: 500, screenY: 300,
        });

        const bo = opts(document.body);
        document.body.dispatchEvent(new DragEvent('dragstart', bo));
        document.body.dispatchEvent(new DragEvent('drag', bo));
        const o = opts(target);
        target.dispatchEvent(new DragEvent('dragenter', o));
        target.dispatchEvent(new DragEvent('dragover', o));
        target.dispatchEvent(new DragEvent('drop', o));
        document.body.dispatchEvent(new DragEvent('dragend', opts(document.body)));

        i.remove();
        return `ok:${f.size} target:${target.tagName}.${target.className.slice(0,30)}`;
      }, { tempId: CONFIG.selectors.tempFileId, canvasSelector: CONFIG.selectors.dropCanvas });

      sendLog('info', `  拖拽结果: ${dragResult}`);
      await sleep(1500);
      await dismissOverwriteDialog();

      if (dragResult.startsWith('ERR')) {
        sendLog('error', `  拖拽失败: ${dragResult}`);
        if (dragResult === 'ERR:file_size_zero') {
          sendLog('error', `  文件大小为0，路径可能错误: ${filePath}`);
          return { success: false, reason: 'file_size_zero' };
        }
        if (attempt === CONFIG.maxRetries) return { success: false, reason: dragResult };
        continue;
      }

      break;

    } catch (e) {
      sendLog('error', `  异常: ${e.message}`);
      if (attempt === CONFIG.maxRetries) return { success: false, reason: e.message };
    }
  }

  sendLog('info', '  等待飞书处理...');
  for (let tick = 0; tick < 3600; tick++) {
    if (core.stopRequested) return { success: false, reason: 'stopped' };
    await sleep(500);

    try {
      const prog = await page.evaluate(() => {
        const p = window.__uploadProgress;
        return p || { loaded: 0, total: 0, pct: 0 };
      });
      if (prog.pct > 0) {
        const mbLoaded = (prog.loaded / 1048576).toFixed(0);
        const mbTotal = (prog.total / 1048576).toFixed(0);
        sendFloatProgress(prog.pct, `上传 ${prog.pct}% · ${mbLoaded}/${mbTotal}MB`);
      }
    } catch (_) {}

    if (tick % 2 === 0) await dismissOverwriteDialog();

    if (tick % 6 === 0) {
      const confirmed = await checkCellFromPage(cell, fileName);
      if (confirmed) {
        sendFloatProgress(100, '✓ 完成');
        sendLog('done', `✓ 完成: ${fileName} → ${cell}`);
        return { success: true, cell, cls };
      }
      const sec = tick / 2;
      if (sec === 30) sendLog('info', `  等待 ${cell}... (${sec}s)`);
      else if (sec > 30 && sec % 60 === 0) sendLog('info', `  等待 ${cell}... (${sec}s)`);
    }
  }

  sendLog('error', '  验证超时 (600s)，可能上传未完成');
  return { success: false, reason: 'verify_timeout' };
}

module.exports = {
  classifyFile, allocateCell,
  checkCellFromPage, clearCellContent, clearTableRows,
  uploadOneFile,
};