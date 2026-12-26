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
//
// 解析顺序：剥前缀和标记 → 定列 → 定块 → 取主题和版本 → 拼分组键。
//
// 列（看平台标记，IP 开头优先）：
//   以 IP 开头   → D 列（哪怕后面还有「视频号」，如 IP示例账号49视频号）
//   含「视频号」 → E 列
//   两者都没有   → D 列
//
// 块（决定在表格里从上到下的分区，块之间空一行）：
//   普通  默认。没有平台标记的文件也归这里
//   修改  名字含「修改/迭代/修复」
//   混剪  名字含「混剪」且没有字母版本【A】~【Z】
//
// 主题与版本：
//   普通/修改  版本取【A】~【Z】的字母（可以没有）；
//              主题取最后一个】之后的第一段，取不到退回账号名
//   混剪       版本取「混剪」后面的编号（容许隔一个右括号，如【AI混剪】1）；
//              主题就用账号名
//
// 落在同一行的条件：同块 + 同分组键 + 同版本，D 与 E 两列并排。
// 分组键是「账号|主题」—— 用账号区分，避免不同账号用了同一主题名时挤到一行。
//
// 两条容易看错的规则：
//   1. 「无平台」不再是一个有效分类。没有平台标记的文件占 D 列，
//      和它的视频号版（E 列）本就是同一视频的两面，必须同块才能并排。
//      BLOCK_ORDER 里仍留着这个名字，只为兼容旧状态档里已有的记录。
//   2. 带字母版本的「混剪」不算编号混剪系列。例如
//      「示例部门【B】【混剪】【AI前贴】啥价-示例作者」，
//      真主题是「啥价」、版本是 B，「混剪」只是个标签。
// ============================================================

// 块顺序（决定表格里从上到下的排列）
//
// 「无平台」不再作为新文件的归类目标：没有平台标记的文件占 D 列，
// 和视频号版（E 列）本就是同一个视频的两个版本，应当并排在同一行。
// 原先把它单独成块，于是「示例部门-【A】备忘录大字报」和
// 「示例部门视频号-【A】备忘录大字报」被分到两个区、隔着空行，排不到一起。
//
// 仍保留在顺序表里是为了兼容旧状态档 —— 里面可能已有归在该块下的记录，
// 删掉会让这些行算不出行号、表格与模型错位。
const BLOCK_ORDER = ['普通', '无平台', '修改', '混剪'];

// 去掉「修改/迭代/修复/混剪」这类标记（可能写成（修改）、（修改1）、【修改】或裸写）。
// 必须先去掉再判 IP 前缀和提账号，否则「（修改）IP示例账号」会被当成一个新账号，
// 导致同一视频的 IP 版和视频号版分到两行、并排不上。
//
// 标记后面可能跟编号：实际文件名里有「（修改1）」。原来的正则要求
// 右括号紧跟标记词，带数字的匹配不上，于是只剩下裸词替换，
// 残留的「（1）」会粘在账号名前面。
function stripMarkers(s) {
  return s
    .replace(/[（(【\[]\s*(修改|迭代|修复|混剪)\s*\d*\s*[）)】\]]/g, '')
    .replace(/(修改|迭代|修复)\s*\d*/g, '')
    .replace(/^[-\s]+|[-\s]+$/g, '');
}

// 剥掉「日期-用户名-」前缀。
// 不能只认开头：文件名可能以「（修改1）」之类的标记打头，前缀被挤到中间。
function stripDatePrefix(s) {
  // 同一批素材里同时存在 1204-abc- 和 1204abc- 两种历史格式。
  // 两者都应剥掉日期及用户名，否则同一账号会生成不同 groupKey。
  return s.replace(/(^|[）)】\]\s])\d{4}-?[^-]+-/, '$1');
}

// 账号名：第一个【之前的部分，去掉标记、IP 前缀、视频号字样、首尾的 - 和空格
function extractAccount(clean) {
  let s = stripMarkers(clean.split('【')[0]);
  s = s.replace(/^IP/i, '');
  s = s.replace(/视频号/g, '');
  return s.replace(/^[-\s]+|[-\s]+$/g, '');
}

function classifyFile(filePath) {
  const baseName = path.basename(filePath, path.extname(filePath));
  const clean = stripDatePrefix(baseName);

  // 列 / 平台：IP 开头优先。判定前先去掉标记，否则「（修改）IP示例账号」判不出 IP
  const forPlatform = stripMarkers(clean);
  let platform, col;
  if (/^IP/i.test(forPlatform)) {
    platform = 'IP';
    col = 'D';
  } else if (/视频号/.test(forPlatform)) {
    platform = '视频号';
    col = 'E';
  } else {
    platform = '无平台';
    col = 'D';
  }

  const account = extractAccount(clean);
  const isModification = /修改|迭代|修复/.test(clean);

  // 字母版本【A】~【Z】。有它就说明这是「某主题的第 N 个版本」，
  // 即便名字里带「混剪」也只是个标签 —— 比如
  // 「示例部门【B】【混剪】【AI前贴】啥价-示例作者」，
  // 真主题是「啥价」、版本是 B，该和它的视频号版并排，
  // 不能当成编号混剪系列挤到一行里去。
  const letterMatch = clean.match(/【([A-Z])(?:】|[-－])/);

  // 编号混剪系列：名字含「混剪」且没有字母版本，如
  // 「示例部门-【AI前贴】【AI混剪】1」
  const isMix = /混剪/.test(clean) && !letterMatch;

  let block, theme, variant;

  if (isMix) {
    // 按账号分组，版本取「混剪」后面的编号。
    // 编号常写在括号外（【AI混剪】1），所以要允许中间隔一个右括号 ——
    // 旧正则 /混剪\s*(\d+)\s*$/ 要求数字紧跟「混剪」，匹配不上「混剪】1」，
    // 于是整个系列版本全空、8 个文件挤同一行，后面 7 个被「不覆盖」挡死。
    block = '混剪';
    theme = account;
    const m = clean.match(/混剪\s*[】\]）)]?\s*(\d+)/) || clean.match(/(\d+)\s*$/);
    variant = m ? m[1] : '';
  } else {
    // 无平台的文件也归「普通」：它占 D 列，和视频号版同主题同版本时要并排
    block = isModification ? '修改' : '普通';
    variant = letterMatch ? letterMatch[1] : '';
    // 主题位于最后一个标签之后。末尾连字符后的最后一段通常是署名，
    // 主题本身可能含连字符，保留中间内容，避免把关键词截成第一小段。
    const parts = clean.split('】');
    const last = parts[parts.length - 1];
    const tail = last.split(/[（(]/)[0].trim();
    const themeParts = tail.split(/[-－]/).map(s => s.trim()).filter(Boolean);
    if (themeParts.length > 1) themeParts.pop();
    // “】主题-署名”与“】 -署名”是两种格式，后者的署名不能当主题。
    const authorOnly = /^[-－]/.test(tail) && themeParts.length === 1;
    theme = authorOnly ? '' : themeParts.join('-').trim();
    if (!theme) {
      const tags = Array.from(clean.matchAll(/【([^】]+)】/g), m => m[1]);
      const tokens = tags.flatMap(tag => tag.split(/[-－]/))
        .map(s => s.trim()).filter(s => s && !/^[A-Z]$/i.test(s) && !/^(?:ai)?前贴$/i.test(s));
      // 无外部主题的口播素材以标签中的编号区分，同编号的 A/B 仍在一起。
      const number = [...tokens].reverse().find(s => /^\d+$/.test(s));
      theme = number ? `编号${number}` : tokens.join('-') || account;
    }
  }

  if (!theme) {
    sendLog('warn', `  无法提取主题: ${baseName}`);
    return null;
  }

  // 分组键：账号+主题
  const groupKey = account ? `${account}|${theme}` : theme;

  return {
    block, account, theme, groupKey, variant,
    platform, col, baseName: clean, isModification, isMix,
  };
}

// ============================================================
// 版式与行号计算
//
// 状态只记「结构」，不记行号 —— 行号每次按结构从上往下算出来。
// 这样插行之后不需要去改一堆已存的行号记录（那是最容易出错的地方）。
//
// 结构形状（每个块一个键，键名取自 BLOCK_ORDER）：
//   layout = {
//     '普通':   { order: ['示例账号|原谅', ...], groups: { '示例账号|原谅': { order:['A','B'], variants:{ A:{D:'文件',E:null}, ... } } } },
//     '无平台': {...}, '修改': {...}, '混剪': {...}
//   }
// 其中 '无平台' 只会在旧状态档里有内容 —— 新文件一律归 '普通'（见上面的分类说明）。
// ============================================================

function emptyLayout() {
  const l = {};
  for (const b of BLOCK_ORDER) l[b] = { order: [], groups: {} };
  return l;
}

// 版本排序：无版本排最前，然后数字按大小（混剪1<混剪2<混剪10），再字母 A→Z
function compareVariant(a, b) {
  if (a === b) return 0;
  if (a === '') return -1;
  if (b === '') return 1;
  const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
  if (na && nb) return Number(a) - Number(b);
  if (na) return -1;
  if (nb) return 1;
  return a < b ? -1 : 1;
}

// 按结构算出每个 (块,分组,版本) 占第几行。返回 { rows: Map, lastRow, blankRows: [] }
// 规则：从第 2 行起（第 1 行是表头）；块按 BLOCK_ORDER；非空块之间空一行；
//       块内分组按加入顺序；分组内版本按 compareVariant 排。
function computeRows(layout) {
  const rows = new Map();   // key: `块|分组键|版本` → 行号
  const blankRows = [];
  let row = 2;
  let firstBlock = true;

  for (const block of BLOCK_ORDER) {
    const blk = layout[block];
    if (!blk || !blk.order.length) continue;

    if (!firstBlock) { blankRows.push(row); row++; }
    firstBlock = false;

    for (const gk of blk.order) {
      const g = blk.groups[gk];
      if (!g) continue;
      const variants = g.order.slice().sort(compareVariant);
      for (const v of variants) {
        rows.set(`${block}|${gk}|${v}`, row);
        row++;
      }
    }
  }

  return { rows, lastRow: row - 1, blankRows };
}

// 把分类结果登记进结构。返回 { isNewRow, key }
// isNewRow=true 表示这是一个全新的 (分组,版本) 组合，表格里需要多一行
function registerInLayout(layout, cls) {
  const { block, groupKey, variant } = cls;
  if (!layout[block]) layout[block] = { order: [], groups: {} };
  const blk = layout[block];

  if (!blk.groups[groupKey]) {
    blk.groups[groupKey] = { order: [], variants: {} };
    blk.order.push(groupKey);
  }
  const g = blk.groups[groupKey];

  let isNewRow = false;
  if (!g.variants[variant]) {
    g.variants[variant] = { D: null, E: null };
    g.order.push(variant);
    isNewRow = true;
  }

  return { isNewRow, key: `${block}|${groupKey}|${variant}` };
}

// ============================================================
// 名称框定位 + 带校验的单元格导航
//
// 背景：'input.ud__native-input' 是飞书 UD 组件库的通用类，页面上同时存在
// 字号框、查找框、下拉搜索框等多个同类元素。旧代码用 querySelector 取第一个，
// 飞书改版后第一个变成了工具栏字号框，于是单元格地址被写进字号框，
// 选区从不移动，文件全部落在用户当前手选的格子上。
//
// 现在改为按特征筛选：名称框永远显示当前单元格地址，用「值匹配地址格式」
// 来认它，与类名无关。导航后必须回读校验 —— 名称框会静默拒绝越界地址
// （保持原值不变，不报错），只有回读才能发现。
// ============================================================

// 返回名称框在 document.querySelectorAll('input') 中的下标，找不到返回 null
async function locateNameBoxIndex(page) {
  return await page.evaluate(({ reSrc, formulaBarSel }) => {
    const re = new RegExp(reSrc);
    const inputs = Array.from(document.querySelectorAll('input'));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    // 策略1：可见、非只读、值本身就是单元格地址
    for (let i = 0; i < inputs.length; i++) {
      const el = inputs[i];
      if (!visible(el) || el.readOnly) continue;
      if (re.test((el.value || '').trim())) return i;
    }

    // 策略2：可见、非只读、位于编辑栏左侧且与之垂直重叠
    const fb = document.querySelector(formulaBarSel);
    if (fb) {
      const fr = fb.getBoundingClientRect();
      for (let i = 0; i < inputs.length; i++) {
        const el = inputs[i];
        if (!visible(el) || el.readOnly) continue;
        const r = el.getBoundingClientRect();
        if (r.top < fr.bottom && r.bottom > fr.top && r.right <= fr.left + 8) return i;
      }
    }

    return null;
  }, { reSrc: CONFIG.cellAddrPattern, formulaBarSel: CONFIG.selectors.formulaBar });
}

async function findNameBox(page) {
  const idx = await locateNameBoxIndex(page);
  if (idx === null) return null;
  const handles = await page.$$('input');
  return handles[idx] || null;
}

// 读当前选区地址
async function readCurrentCell(page) {
  const nb = await findNameBox(page);
  if (!nb) return null;
  try { return (await nb.inputValue()).trim(); } catch (_) { return null; }
}

// 名称框可能先更新，网格真实选区稍后才变化。优先读取飞书表格模型，
// 避免名称框显示目标地址但文件仍投放到上一个格子。
async function readGridActiveCell(page) {
  return await page.evaluate(() => {
    try {
      const sheet = window.Spread?.spread?.getActiveSheet?.();
      if (!sheet || typeof sheet.getSelections !== 'function') return { available: false };
      const ranges = sheet.getSelections();
      if (!Array.isArray(ranges) || ranges.length !== 1) return { available: true, address: null };
      const range = ranges[0];
      const row = range.rowFrom();
      const rows = range.rowCount();
      const column = range.colFrom();
      const columns = range.colCount();
      if (![row, rows, column, columns].every(Number.isInteger)) return { available: true, address: null };
      if (rows < 1 || columns < 1 || row < 0 || column < 0) return { available: true, address: null };
      const columnName = index => {
        let n = index + 1;
        let letters = '';
        while (n > 0) {
          const remainder = (n - 1) % 26;
          letters = String.fromCharCode(65 + remainder) + letters;
          n = Math.floor((n - 1) / 26);
        }
        return letters;
      };
      const first = `${columnName(column)}${row + 1}`;
      if (rows === 1 && columns === 1) return { available: true, address: first };
      const last = `${columnName(column + columns - 1)}${row + rows}`;
      return { available: true, address: `${first}:${last}` };
    } catch (_) {
      return { available: false };
    }
  }).catch(() => ({ available: false }));
}

async function waitForCellSelection(page, cell, timeoutMs = 1800) {
  const deadline = Date.now() + timeoutMs;
  let lastGrid = null;
  let lastName = null;
  while (Date.now() <= deadline) {
    const grid = await readGridActiveCell(page);
    const name = await readCurrentCell(page);
    lastGrid = grid;
    lastName = name;
    // 无法读取真实网格选区时不能把名称框当成成功依据。
    if (grid.available && grid.address === cell) return true;
    await sleep(150);
  }
  return { ok: false, grid: lastGrid, name: lastName };
}

// 用合成事件把地址写进名称框。
// 必须用合成事件而非 Playwright 的真实点击：程序常驻托盘，窗口隐藏时
// 真实点击会因元素不可见而超时失败，合成事件不受可见性影响。
// 原先的 bug 根源是选错了元素（选到工具栏字号框），不是合成事件不管用。
async function dispatchCellNav(page, idx, cell) {
  return await page.evaluate(({ i, cellAddr }) => {
    const el = document.querySelectorAll('input')[i];
    if (!el) return false;

    // 必须先聚焦名称框。地址输入回车后，飞书会把焦点交还给表格网格；
    // 若不重新聚焦就派发回车，这个回车会被网格收走 —— 在表格里按回车
    // 等于「选区下移一行」，于是选区会一路往下漂（D4→D5→D9…）。
    try { el.focus(); } catch (_) {}
    if (document.activeElement !== el) return 'no_focus';

    const ns = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    ns.call(el, cellAddr);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    return true;
  }, { i: idx, cellAddr: cell });
}

// 导航到指定单元格，成功返回 true。失败不抛错，由调用方决定如何处理。
async function navigateToCell(page, cell) {
  // 只有真实网格选区确认在目标格，才能省掉一次导航。
  const initial = await waitForCellSelection(page, cell, 250);
  if (initial === true) return true;

  for (let attempt = 0; attempt < 2; attempt++) {
    const idx = await locateNameBoxIndex(page);
    if (idx === null) {
      sendLog('error', `  未能定位名称框，无法导航到 ${cell}`);
      return false;
    }

    let r;
    try {
      r = await dispatchCellNav(page, idx, cell);
    } catch (e) {
      sendLog('warn', `  导航输入异常: ${e.message}`);
      continue;
    }

    // 聚焦失败时不能继续派发回车：焦点在网格上，回车会把选区往下顶
    if (r === 'no_focus') {
      sendLog('warn', `  名称框聚焦失败，改用真实输入`);
      break;
    }
    if (r !== true) continue;

    const verified = await waitForCellSelection(page, cell);
    if (verified === true) return true;

    if (attempt === 0) sendLog('warn', `  导航校验未通过 (目标 ${cell})，重试...`);
  }

  // 兜底：万一飞书哪天改成受控组件、合成事件失效，用真实输入再试一次。
  // 加短超时，避免窗口隐藏时长时间卡住。
  try {
    const nb = await findNameBox(page);
    if (nb) {
      await nb.click({ clickCount: 3, timeout: 3000 });
      await nb.fill(cell, { timeout: 3000 });
      await page.keyboard.press('Enter');
      const verified = await waitForCellSelection(page, cell);
      if (verified === true) return true;
    }
  } catch (_) { /* 窗口隐藏时必然超时，属预期 */ }

  const grid = await readGridActiveCell(page);
  const got = await readCurrentCell(page);
  const actual = grid.available ? (grid.address || '未知') : '表格真实选区不可读';
  sendLog('error', `  导航到 ${cell} 失败，真实选区为 ${actual}，名称框为 ${got || '未知'}`);
  return false;
}

// 读当前选中单元格的内容（从编辑栏取）
async function readCellContent(page) {
  return await page.evaluate((sel) => {
    const fb = document.querySelector(sel);
    return fb ? (fb.textContent || '').trim() : null;
  }, CONFIG.selectors.formulaBar);
}

// 读指定单元格内容（导航+读取，失败返回 null）
async function readCellAt(page, cell) {
  if (!await navigateToCell(page, cell)) return null;
  let previous = null;
  let previousValue;
  for (let attempt = 0; attempt < 5; attempt++) {
    const snapshot = await page.evaluate(({ expected, formulaBar }) => {
      try {
        const sheet = window.Spread?.spread?.getActiveSheet?.();
        const ranges = sheet?.getSelections?.();
        if (!Array.isArray(ranges) || ranges.length !== 1) return null;
        const range = ranges[0];
        const row = range.rowFrom();
        const rows = range.rowCount();
        const column = range.colFrom();
        const columns = range.colCount();
        if (![row, rows, column, columns].every(Number.isInteger) || rows !== 1 || columns !== 1) return null;

        const columnName = index => {
          let n = index + 1;
          let letters = '';
          while (n > 0) {
            const remainder = (n - 1) % 26;
            letters = String.fromCharCode(65 + remainder) + letters;
            n = Math.floor((n - 1) / 26);
          }
          return letters;
        };
        const address = `${columnName(column)}${row + 1}`;
        if (address !== expected) return null;
        const editor = document.querySelector(formulaBar);
        return editor ? (editor.textContent || '').trim() : null;
      } catch (_) {
        return null;
      }
    }, { expected: cell, formulaBar: CONFIG.selectors.formulaBar }).catch(() => null);

    if (snapshot === null) return null;
    if (previous === snapshot) return snapshot;
    previous = snapshot;
    previousValue = snapshot;
    if (attempt < 4) await sleep(120);
  }
  return previousValue;
}

// ============================================================
// 插行 / 删行
//
// 当前飞书网页快捷键：
//   选中整行    Shift + Space
//   向上插 1 行  Windows: Ctrl+Alt+=   Mac: Control+Shift+=
//   删除行      Windows: Ctrl+Alt+-   Mac: Cmd+Option+-
//
// 要紧的坑一：插入/删除「行」和「列」是同一组快捷键，作用于哪个取决于
// 当前选中的是整行还是整列。所以**必须先 Shift+Space 选中整行**，
// 否则可能误插/误删一整列。
//
// 名称框在选中整行后仍可能只显示 A16，不能据此否定整行选区。
// 使用表格自己的选区边界确认整行，再通过内容下移确认插入结果。
// ============================================================

// 飞书菜单中的 Mac 快捷键明确区分插行和删行的修饰键。
function insertRowComboCandidates() {
  return process.platform === 'darwin'
    ? [['Control', 'Shift']]
    : [['Control', 'Alt']];
}

function deleteRowComboCandidates() {
  return process.platform === 'darwin'
    ? [['Meta', 'Alt']]
    : [['Control', 'Alt']];
}

// 试出来并记住插行与删行各自的快捷键。
let workingInsertCombo = null;
let workingDeleteCombo = null;

// 把焦点从输入框里摘出来，让键盘事件进到表格网格。
//
// 导航是靠往名称框里写地址再派发回车完成的。飞书通常会在回车后把焦点
// 交还网格，但这是它的内部行为、不保证 —— 一旦焦点留在名称框里，
// 后面的 Shift+Space 就是往输入框里打了个空格，行根本没被选中，
// 接着的 Ctrl+Alt+= 自然什么也不做。
// 返回 true 表示焦点已不在输入框。
async function blurInputs(page) {
  return await page.evaluate(() => {
    const el = document.activeElement;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
      try { el.blur(); } catch (_) {}
    }
    const now = document.activeElement;
    return !(now && (now.tagName === 'INPUT' || now.tagName === 'TEXTAREA' || now.isContentEditable));
  });
}

function isWholeRowAddress(address, row) {
  return String(address || '').replace(/\$/g, '').trim() === `${row}:${row}`;
}

async function readRowSelection(page, row) {
  const address = await readCurrentCell(page);
  // 2026-12 的飞书 Canvas 表格在 Shift+Space 成功后仍显示 A16，
  // 且没有 aria-colcount。名称框只是活动格，不是完整选区。
  // 这里只读取当前表格的选区元数据，不调用内部修改接口。
  const model = await page.evaluate(() => {
    try {
      const sheet = window.Spread?.spread?.getActiveSheet?.();
      if (!sheet || typeof sheet.getSelections !== 'function' ||
          typeof sheet.getColumnCount !== 'function') return null;
      const columns = sheet.getColumnCount();
      const selections = sheet.getSelections();
      if (!Number.isInteger(columns) || columns < 1 || !Array.isArray(selections)) return null;
      const ranges = selections.map(range => ({
        row: range.rowFrom(), rows: range.rowCount(),
        column: range.colFrom(), columns: range.colCount(),
      }));
      if (ranges.some(range => Object.values(range).some(value => !Number.isInteger(value)))) return null;
      return { columns, hidden: sheet.selectionType === 3, ranges };
    } catch (_) { return null; }
  }).catch(() => null);
  if (model && Number.isInteger(model.columns) && Array.isArray(model.ranges)) {
    const range = model.ranges.length === 1 ? model.ranges[0] : null;
    const selected = !model.hidden && !!range && range.row === row - 1 && range.rows === 1 &&
      range.column === 0 && range.columns === model.columns;
    // 可用的真实选区优先；即使名称框残留 9:9，也不能覆盖“不满足整行”的结果。
    return { selected, address, source: 'sheet-model', range, columnCount: model.columns };
  }
  if (isWholeRowAddress(address, row)) return { selected: true, address };
  // 某些界面将整行选区显示为 A7:最后一列7，以列数元数据确认末列。
  const grid = await page.evaluate(() => {
    const elements = [...document.querySelectorAll('[role="grid"][aria-colcount]')];
    return elements.map(el => Number(el.getAttribute('aria-colcount'))).filter(n => Number.isInteger(n) && n > 0);
  });
  const match = String(address || '').replace(/\$/g, '').match(/^A(\d+):([A-Z]+)(\d+)$/);
  let selected = false;
  if (match && Number(match[1]) === row && Number(match[3]) === row && grid.length === 1) {
    const endColumn = [...match[2]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    selected = endColumn === grid[0];
  }
  return { selected, address };
}

// 先用整行地址选择，再回读确认。键盘没有抛错不表示整行已选中。
async function selectWholeRow(page, row) {
  if (!Number.isInteger(row) || row < 1) return false;
  for (const key of ['Shift', 'Control', 'Alt', 'Meta']) {
    try { await page.keyboard.up(key); } catch (_) {}
  }
  try { await page.keyboard.press('Escape'); } catch (_) {}

  const index = await locateNameBoxIndex(page);
  if (index !== null && await dispatchCellNav(page, index, `${row}:${row}`) === true) {
    await sleep(350);
    const selection = await readRowSelection(page, row);
    if (selection.selected) {
      await blurInputs(page);
      return await focusGrid(page);
    }
  }

  if (!await navigateToCell(page, `A${row}`)) {
    sendLog('error', `  选中第 ${row} 行失败：无法导航到 A${row}`);
    return false;
  }

  // 焦点还在名称框里的话，Shift+Space 会被输入框吃掉
  if (!await blurInputs(page)) return false;
  if (!await focusGrid(page)) {
    sendLog('error', '无法将焦点交给表格，已取消行操作');
    return false;
  }

  try {
    await page.keyboard.press('Shift+Space', { timeout: 5000 });
  } catch (e) {
    sendLog('error', `  选中第 ${row} 行失败: ${e.message}`);
    return false;
  }
  await sleep(350);
  let selection = await readRowSelection(page, row);
  if (!selection.selected) {
    // 隐藏视图可能没有接收 CDP 键盘事件，再向页面内网格派发一次。
    await page.evaluate(selector => {
      const canvas = document.querySelector(selector);
      if (!canvas || document.activeElement !== canvas) return;
      const event = { key: ' ', code: 'Space', keyCode: 32, which: 32, shiftKey: true,
        bubbles: true, cancelable: true, composed: true };
      canvas.dispatchEvent(new KeyboardEvent('keydown', event));
      canvas.dispatchEvent(new KeyboardEvent('keyup', event));
    }, CONFIG.selectors.dropCanvas);
    await sleep(350);
    selection = await readRowSelection(page, row);
  }
  if (!selection.selected) {
    const actual = selection.source === 'sheet-model'
      ? JSON.stringify(selection.range) : `名称框 ${selection.address || '未知'}（选区元数据不可用）`;
    sendLog('warn', `  整行选择未确认：目标 ${row}:${row}，实际 ${actual}，取消行操作`);
    return false;
  }
  if (selection.source === 'sheet-model') {
    sendLog('info', `  已确认第 ${row} 行完整选区（${selection.columnCount} 列，名称框 ${selection.address || '未知'}）`);
  }
  return true;
}

async function focusGrid(page) {
  return await page.evaluate((selector) => {
    const canvas = document.querySelector(selector);
    if (!canvas) return false;
    if (!canvas.hasAttribute('tabindex')) canvas.setAttribute('tabindex', '-1');
    canvas.focus();
    return document.activeElement === canvas;
  }, CONFIG.selectors.dropCanvas);
}

async function dispatchBackgroundInsert(page, row) {
  if (!await selectWholeRow(page, row)) return false;
  const mods = insertRowComboCandidates()[0];
  const dispatched = await page.evaluate(({ selector, mods }) => {
    const canvas = document.querySelector(selector);
    if (!canvas || document.activeElement !== canvas) return false;
    const event = {
      key: mods.includes('Shift') ? '+' : '=', code: 'Equal', keyCode: 187, which: 187,
      ctrlKey: mods.includes('Control'), shiftKey: mods.includes('Shift'),
      altKey: mods.includes('Alt'), metaKey: mods.includes('Meta'),
      bubbles: true, cancelable: true, composed: true,
    };
    canvas.dispatchEvent(new KeyboardEvent('keydown', event));
    canvas.dispatchEvent(new KeyboardEvent('keyup', event));
    return true;
  }, { selector: CONFIG.selectors.dropCanvas, mods });
  if (dispatched) sendLog('info', '  已向后台表格派发插行事件，正在校验');
  return dispatched;
}

async function insertRowViaMenu(page, row) {
  if (!await selectWholeRow(page, row)) return false;
  try {
    await page.keyboard.press('Shift+F10');
    const item = page.getByText(/^(?:向上插入\s*1?\s*行|在?上方插入\s*1?\s*行|Insert\s+(?:1\s+)?row\s+above)(?:\s.*)?$/i);
    await item.first().waitFor({ state: 'visible', timeout: 1500 });
    const visible = [];
    for (const candidate of await item.all()) {
      if (await candidate.isVisible()) visible.push(candidate);
    }
    if (visible.length !== 1) {
      sendLog('warn', `  插行菜单匹配 ${visible.length} 个可见项，取消菜单操作`);
      return false;
    }
    await visible[0].click({ timeout: 1500 });
    sendLog('info', `  通过表格菜单在第 ${row} 行上方插行`);
    return true;
  } catch (error) {
    sendLog('warn', `  插行菜单不可用：${String(error.message || error).split('\n')[0]}`);
    return false;
  } finally {
    try { await page.keyboard.press('Escape'); } catch (_) {}
  }
}

async function inspectRowShift(page, anchor, nextBefore) {
  let moved = null, vacated = null;
  // 飞书有时先显示新行，再异步同步单元格内容。短暂的中间状态不应直接
  // 判为失败，否则已经插入的行会留在表格中，但不会登记到本地布局。
  for (let attempt = 0; attempt < 10; attempt++) {
    moved = await readCellAt(page, `${anchor.col}${anchor.row + 1}`);
    vacated = await readCellAt(page, `${anchor.col}${anchor.row}`);
    if (moved !== null && vacated !== null && moved === anchor.value && vacated !== anchor.value) {
      return { status: 'inserted', moved, vacated };
    }
    if (attempt < 9) await sleep(500);
  }
  const status = moved === null || vacated === null
    ? 'unreadable'
    : vacated === anchor.value && moved === nextBefore ? 'unchanged' : 'uncertain';
  return { status, moved, vacated };
}

// 按下指定修饰键 + 主键。mods 形如 ['Meta','Alt']
async function pressCombo(page, key, mods) {
  const keys = mods || insertRowComboCandidates()[0];
  try {
    for (const m of keys) await page.keyboard.down(m);
    await page.keyboard.press(key, { timeout: 5000 });
  } finally {
    for (const m of [...keys].reverse()) {
      try { await page.keyboard.up(m); } catch (_) {}
    }
  }
}

// 找「下移锚点」：从第 row 行往下找第一个有内容的单元格。
// 插行会把它推到下一行，于是可以用它来确认插入真的发生了。
//
// 为什么不固定拿某一列当探针：那一列很可能本来就是空的（只有 IP 版时
// E 列全空），空值当探针时「插前空、插后空」会判成功 —— 不管有没有真插进去。
// 这正是「没插进去却以为插好了、接着写格子被占用挡下来、上传失败」的根源。
//
// 返回 { col, row, value } | null(读失败) | undefined(下方全空，无需插行)
async function findShiftAnchor(page, row, scanRows = 8) {
  for (let r = row; r < row + scanRows; r++) {
    for (const col of ['D', 'E']) {
      const v = await readCellAt(page, `${col}${r}`);
      if (v === null) return null;
      if (v !== '') return { col, row: r, value: v };
    }
  }
  return undefined;
}

// 在第 row 行之前插入一个空行（原第 row 行及以下全部下移）。
// 用「锚点内容下移了一行」来确认真的插成功了。
async function insertRowAbove(page, row) {
  const anchor = await findShiftAnchor(page, row);
  if (anchor === null) {
    sendLog('error', `  插行失败：读不到第 ${row} 行附近的内容`);
    return false;
  }
  if (anchor === undefined) {
    // 第 row 行往下全是空的，本来就不需要插行腾位置
    sendLog('info', `  第 ${row} 行以下为空，无需插行`);
    return true;
  }
  const nextBefore = await readCellAt(page, `${anchor.col}${anchor.row + 1}`);
  if (nextBefore === null) {
    sendLog('error', '插行前无法读取锚点下方的单元格');
    return false;
  }

  // 已经试出可用组合就只用它；否则逐个试，成功即记住
  const candidates = workingInsertCombo ? [workingInsertCombo] : insertRowComboCandidates();

  for (let i = 0; i < candidates.length; i++) {
    const mods = candidates[i];

    if (!await selectWholeRow(page, row)) return false;

    try {
      await pressCombo(page, 'Equal', mods);
    } catch (e) {
      sendLog('error', `  插行按键失败: ${e.message}`);
      return false;
    }
    await sleep(900);

    // 插成功的判据：锚点内容出现在它原来的下一行，且原位置不再是它
    let { status, moved, vacated } = await inspectRowShift(page, anchor, nextBefore);
    if (status === 'unreadable') {
      sendLog('error', `插行后无法读取表格，状态不确定，请核对表格（${anchor.col}${anchor.row}=${JSON.stringify(vacated)}, `
        + `${anchor.col}${anchor.row + 1}=${JSON.stringify(moved)}）`);
      return false;
    }
    const ok = status === 'inserted';

    if (ok) {
      if (!workingInsertCombo) {
        workingInsertCombo = mods;
        sendLog('info', `  插行快捷键: ${mods.join('+')}+=`);
      }
      sendLog('info', `  已在第 ${row} 行插入空行`);
      return true;
    }

    if (vacated !== anchor.value || moved !== nextBefore) {
      sendLog('error', `插行后表格内容发生变化但无法确认结果，请检查表格（${anchor.col}${anchor.row}=${JSON.stringify(vacated)}, `
        + `${anchor.col}${anchor.row + 1}=${JSON.stringify(moved)}；插前锚点=${JSON.stringify(anchor.value)}, `
        + `下方=${JSON.stringify(nextBefore)}）`);
      return false;
    }

    if (i === candidates.length - 1 && await dispatchBackgroundInsert(page, row)) {
      ({ status, moved, vacated } = await inspectRowShift(page, anchor, nextBefore));
      if (status === 'inserted') {
        sendLog('info', `  后台插行成功：第 ${row} 行`);
        return true;
      }
      if (status === 'uncertain' || status === 'unreadable') {
        sendLog('error', '后台插行后状态无法确认，跳过当前文件');
        return false;
      }
      sendLog('warn', '  后台插行未生效，尝试表格菜单');
    }

    // 仅在确认原行未变时尝试菜单，避免重复插入。菜单也必须通过同一锚点验证。
    if (i === candidates.length - 1 && await insertRowViaMenu(page, row)) {
      ({ status, moved, vacated } = await inspectRowShift(page, anchor, nextBefore));
      if (status === 'inserted') return true;
      if (status === 'uncertain' || status === 'unreadable') {
        sendLog('error', '菜单插行后状态无法确认，已跳过当前文件');
        return false;
      }
    }

    // 还有候选就换一组再试，否则报错
    if (i < candidates.length - 1) {
      sendLog('warn', `  ${mods.join('+')}+= 无效，换一组试`);
      continue;
    }
    sendLog('error', `  插行校验失败 (第${row}行): 锚点 ${anchor.col}${anchor.row}="${anchor.value}" `
      + `插后 ${anchor.col}${anchor.row}="${vacated}" ${anchor.col}${anchor.row + 1}="${moved}"`);
    return false;
  }

  return false;
}

// 删除第 row 行（整行）。
//
// 必须校验：删行和删列是同一组快捷键，修饰键用错有可能删掉一整列。
// 判据是「下一行的内容上移到了本行」。跨天清理会在还没试出组合时就调用，
// 所以这里也带候选轮试 —— 不能假定 workingCombo 已经有值。
async function deleteRow(page, row) {
  // 判据用「被删行自己的内容消失」，不用「下一行内容上移」——
  // 从下往上删时第一个删的是最后一行，它下面本来就是空的，
  // 空对空会假通过：按键没生效也判成功，还会记住一个错的组合。
  let probeCol = 'D';
  let own = await readCellAt(page, `D${row}`);
  if (own === null) return false;
  if (own === '') {
    const e = await readCellAt(page, `E${row}`);
    if (e === null) return false;
    if (e !== '') { probeCol = 'E'; own = e; }
  }

  // 整行本来就是空的，没什么可删 —— 直接当成功，避免在空行上盲按
  if (own === '') {
    sendLog('info', `  第 ${row} 行已是空行，跳过`);
    return true;
  }

  const candidates = workingDeleteCombo ? [workingDeleteCombo] : deleteRowComboCandidates();

  for (let i = 0; i < candidates.length; i++) {
    const mods = candidates[i];

    if (!await selectWholeRow(page, row)) return false;

    try {
      await pressCombo(page, 'Minus', mods);
    } catch (e) {
      sendLog('error', `  删行按键失败: ${e.message}`);
      return false;
    }
    await sleep(900);

    // 删成功：这个位置的内容变了（被下面的行顶上来，或变空）
    const nowHere = await readCellAt(page, `${probeCol}${row}`);
    if (nowHere !== own) {
      if (!workingDeleteCombo) {
        workingDeleteCombo = mods;
        sendLog('info', `  行操作快捷键: ${mods.join('+')}`);
      }
      return true;
    }

    if (i < candidates.length - 1) {
      sendLog('warn', `  ${mods.join('+')}+- 无效，换一组试`);
      continue;
    }
    sendLog('error', `  删行校验失败 (第${row}行): 内容仍为 "${nowHere}"，按键未生效`);
    return false;
  }

  return false;
}

// 从下往上删除 startRow..endRow，避免行号漂移
// 清空往期内容：把 D、E 两列从 startRow 到 endRow 整段选中，按一次 Delete。
//
// 原先是逐行删整行：每行要读探针、导航、选整行、按快捷键、再读回校验，
// 约 3 秒一行 —— 20 行一分钟，50 行两分半，中间任一行失败整个流程就停。
// 而跨天只需要内容清空，行结构留着无妨：状态档里的版式会重置，
// 新的一天仍从第 2 行重新排，下面那些空行不影响任何计算。
//
// 只碰 D、E 两列，A/B/C 列若有你维护的内容不受影响。
async function clearRangeDE(page, startRow, endRow) {
  if (endRow < startRow) return true;

  const range = `D${startRow}:E${endRow}`;
  sendLog('info', `清空往期内容: ${range}`);

  // 先找个有内容的格子当锚点，清完要回读确认它真的空了。
  // 没有锚点说明这片区域本来就是空的，不用动。
  //
  // 只在开头几行里找：每读一格都要导航一次（约 450ms），扫整段 50 行
  // 要花 45 秒，比逐行删还慢。而版式是从第 2 行往下紧排的，
  // 块之间最多隔一个空行，所以内容必然在开头附近。
  const scan = Math.min(6, endRow - startRow + 1);
  const anchor = await findShiftAnchor(page, startRow, scan);
  if (anchor === null) {
    sendLog('warn', '  读不到内容，跳过清空');
    return false;
  }
  if (anchor === undefined) {
    sendLog('info', '  该区域本来就是空的，无需清空');
    return true;
  }

  // 导航未确认成功时不能按 Delete —— 否则会删掉用户当前手选的格子
  if (!await navigateToCell(page, range)) {
    sendLog('error', `  无法选中 ${range}，跳过清空`);
    return false;
  }

  // 焦点若留在名称框里，Delete 只是在输入框里退格
  if (!await blurInputs(page)) {
    sendLog('warn', '  焦点仍在输入框内，清空可能失效');
  }

  await sleep(400);
  await page.keyboard.press('Delete');
  await sleep(900);

  // 回读锚点确认
  const after = await readCellAt(page, `${anchor.col}${anchor.row}`);
  if (after === anchor.value) {
    sendLog('error', `  清空校验失败: ${anchor.col}${anchor.row} 仍为 "${after}"`);
    return false;
  }

  sendLog('info', `  往期内容已清空（${range}）`);
  return true;
}

// 逐行删整行。保留给需要真正移除行的场合，以及整段清空失败时兜底。
async function deleteRowRange(page, startRow, endRow) {
  if (endRow < startRow) return true;

  // 先试整段清内容 —— 快得多，也不依赖插删行的快捷键
  if (await clearRangeDE(page, startRow, endRow)) return true;

  sendLog('error', '清空失败，请检查表格后重试');
  return false;
}

// ============================================================
// 单元格验证
// ============================================================
// 只读目标单元格判断上传是否落位。
// 旧实现是整页搜文件名，文件落在任何格子里都算成功，掩盖了错位上传。
async function checkCellFromPage(cell, fileName) {
  try {
    await ensureBrowser();
    const core = require('./core');
    const page = core.playwrightCtx.page;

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

    const content = await readCellAt(page, cell);
    return !!(content && content.includes(fileName));
  } catch (_) {
    return false;
  }
}

// ============================================================
// 清除单元格内容
// ============================================================
async function clearCellContent(page, cell) {
  try {
    // 导航未确认成功时不能按 Delete，否则会删掉当前选中的其它单元格
    if (!await navigateToCell(page, cell)) {
      sendLog('warn', `  clearCell: 无法导航到 ${cell}，跳过清除`);
      return false;
    }

    if (!await blurInputs(page)) return false;
    await sleep(500);
    await page.keyboard.press('Delete');
    await sleep(500);
    const content = await readCellAt(page, cell);
    if (content !== '') return false;
    sendLog('info', `  已清除 ${cell} 旧内容`);
    return true;
  } catch (e) {
    sendLog('warn', `  clearCell 异常: ${e.message}`);
    return false;
  }
}

// ============================================================
// 行位置确定（按需插行）
//
// 做法：先把文件登记进结构，再按结构算出它该在第几行。
// 如果这是一个全新的 (分组,版本) 组合，表格里就要多一行 —— 在目标位置插进去。
// 插行会把下面的内容整体下移，而我们的行号是按结构算的，所以不需要改任何记录。
// ============================================================
async function resolveCellWithInsert(page, stateObj, cls, allocation = {}) {
  if (!stateObj.layout) stateObj.layout = emptyLayout();

  // 登记前先算一次旧版式，用于判断该在哪插行
  const before = computeRows(stateObj.layout);
  const { isNewRow, key } = registerInLayout(stateObj.layout, cls);
  allocation.isNewRow = isNewRow;
  allocation.insertedRows = 0;
  const after = computeRows(stateObj.layout);

  const targetRow = after.rows.get(key);
  if (!targetRow) {
    sendLog('error', `  行号计算失败: ${key}`);
    return null;
  }

  if (!isNewRow) {
    // 老位置（同分组同版本的另一列），直接用
    return `${cls.col}${targetRow}`;
  }

  // 新行：要在表格里插进去。
  //
  // 插几行不是固定的 —— 看版式总行数涨了多少：
  //   往已有块里加一行        涨 1 行（只有内容行）
  //   新建一个块，后面还有别的块  涨 2 行（内容行 + 块间分隔空行）
  // 早先写死插 1 行，于是「新块不排在最后」时少插一行，
  // 后面那些块会整体上移一行，程序记的行号全部偏移，
  // 后续上传都会写错格子（靠不覆盖保护挡下来，表现为一直报错跳过）。
  //
  // 目标行在原有内容末尾之后时不用插 —— 那片区域本来就是空的。
  const rowsNeeded = after.lastRow - before.lastRow;
  const label = `${cls.block}/${cls.theme}${cls.variant ? '【' + cls.variant + '】' : ''}`;

  if (targetRow > before.lastRow) {
    sendLog('info', `  新增 ${label} → 第 ${targetRow} 行（表格末尾，无需插行）`);
    return `${cls.col}${targetRow}`;
  }

  sendLog('info', `  新增 ${label} → 在第 ${targetRow} 行插入 ${rowsNeeded} 行`);

  let done = 0;
  for (let i = 0; i < rowsNeeded; i++) {
    if (await insertRowAbove(page, targetRow)) { done++; allocation.insertedRows = done; continue; }

    // 插到一半失败：已插进去的必须撤掉，否则表格比结构多出几行，
    // 后面所有行号都会偏移 —— 那比跳过这个文件严重得多
    sendLog('error', `  插行失败（第 ${i + 1}/${rowsNeeded} 行），回撤已插入的 ${done} 行`);
    let rolledBack = 0;
    for (let k = 0; k < done; k++) {
      if (await deleteRow(page, targetRow)) rolledBack++;
      else break;
    }
    if (rolledBack !== done) {
      sendLog('error', `  回撤不完整（${rolledBack}/${done}）：表格可能多出空行，`
        + `行号会错位。请停止监控、核对表格后重新启动`);
    }
    rollbackRegister(stateObj.layout, cls);
    return null;
  }

  return `${cls.col}${targetRow}`;
}

// 插行失败时回滚登记，保持结构与表格一致
function rollbackRegister(layout, cls) {
  const { block, groupKey, variant } = cls;
  const blk = layout[block];
  if (!blk) return;
  const g = blk.groups[groupKey];
  if (!g) return;

  // 只在该版本还没有任何文件时才摘掉
  const v = g.variants[variant];
  if (v && !v.D && !v.E) {
    delete g.variants[variant];
    const i = g.order.indexOf(variant);
    if (i !== -1) g.order.splice(i, 1);
  }
  // 分组空了就摘掉分组
  if (!g.order.length) {
    delete blk.groups[groupKey];
    const j = blk.order.indexOf(groupKey);
    if (j !== -1) blk.order.splice(j, 1);
  }
}

// 按当前结构算出某个文件现在在哪个格子（不登记、不插行）。
// 必须这样算而不能用存下来的地址：插行会让下面所有行号下移，
// 存档里的绝对地址会过期，拿它去重传就会传错格子。
function currentCellOf(stateObj, cls) {
  if (!stateObj || !stateObj.layout) return null;
  const blk = stateObj.layout[cls.block];
  if (!blk) return null;
  const g = blk.groups[cls.groupKey];
  if (!g || !g.variants[cls.variant]) return null;
  const { rows } = computeRows(stateObj.layout);
  const row = rows.get(`${cls.block}|${cls.groupKey}|${cls.variant}`);
  return row ? `${cls.col}${row}` : null;
}

// 上传成功后把文件登记到结构里（占住 D 或 E）
function recordInLayout(layout, cls, fileName) {
  const blk = layout[cls.block];
  if (!blk) return;
  const g = blk.groups[cls.groupKey];
  if (!g) return;
  if (!g.variants[cls.variant]) g.variants[cls.variant] = { D: null, E: null };
  g.variants[cls.variant][cls.col] = fileName;
}

function cellContentMatchesLayout(layout, cls, content) {
  const expectedFile = layout?.[cls.block]?.groups?.[cls.groupKey]?.variants?.[cls.variant]?.[cls.col] || null;
  if (expectedFile) return typeof content === 'string' && content.includes(expectedFile);
  return content === '';
}

// ============================================================
// 核心上传
// ============================================================
async function setLocalFile(page, filePath, inputId = CONFIG.selectors.tempFileId) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: `#${inputId}`,
    });
    if (!nodeId) throw new Error('找不到临时文件输入框');
    await cdp.send('DOM.setFileInputFiles', { nodeId, files: [path.resolve(filePath)] });
  } finally {
    await cdp.detach();
  }
}

async function uploadOneFile(filePath, targetCell = null) {
  const allocation = {};
  let result;
  try {
    result = await uploadOneFileAttempt(filePath, targetCell, allocation);
    return result;
  } finally {
    // 投放前失败且没有移动表格行，撤销内存中的预留位置。
    // 已经投放或插行则保留位置，重试时继续使用，避免后续行号偏移。
    if (!result?.success && allocation.isNewRow && allocation.insertedRows === 0 && !allocation.dispatched) {
      rollbackRegister(allocation.state.layout, allocation.cls);
    }
  }
}

async function uploadOneFileAttempt(filePath, targetCell, allocation) {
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
  allocation.cls = cls;
  allocation.state = core.state;

  const vLabel = cls.variant ? `【${cls.variant}】` : '(无版本)';
  sendLog('uploading', `上传: ${fileName} (${cls.block}/${cls.theme}${vLabel} → ${cls.col}列)`);

  // 先确保浏览器就绪 —— 行位置的确定需要操作表格（可能要插行）
  let page = null;
  try {
    await ensureBrowser();
    page = core.playwrightCtx.page;
    let ready = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (await locateNameBoxIndex(page) !== null) { ready = true; break; }
      if (core.stopRequested) return { success: false, reason: 'stopped' };
      await sleep(500);
    }
    if (!ready) return { success: false, reason: 'table_not_ready' };
  } catch (e) {
    sendLog('error', `  浏览器不可用: ${e.message}`);
    return { success: false, reason: 'browser_unavailable' };
  }

  let cell = targetCell;
  if (!cell) {
    const resolved = await resolveCellWithInsert(page, core.state, cls, allocation);
    if (!resolved) return { success: false, reason: 'row_alloc_failed' };
    cell = resolved;
  }
  sendLog('info', `  目标: ${cell}`);

  // 重制文件会复用原分类和目标单元格，允许新上传替换旧附件。
  const existing = await readCellAt(page, cell);
  if (existing === null) {
    // 末尾预留位置尚未实际写入或插行，读失败时撤销，避免留下幽灵空行。
    sendLog('error', `  无法读取 ${cell}，已停止上传`);
    return { success: false, reason: 'cell_read_failed' };
  }
  if (!cellContentMatchesLayout(core.state?.layout, cls, existing)) {
    const expectedFile = core.state?.layout?.[cls.block]?.groups?.[cls.groupKey]?.variants?.[cls.variant]?.[cls.col] || '(空格)';
    sendLog('error', `  ${cell} 内容与本地分类记录不一致，停止上传以免覆盖其他视频（表格=${existing || '(空格)'}, `
      + `本地预期=${expectedFile}）`);
    return { success: false, reason: 'cell_layout_mismatch' };
  }
  if (existing && !existing.includes(fileName)) {
    sendLog('warn', `  ${cell} 将被新文件替换: ${existing.slice(0, 40)}`);
  }

  let dragResult = '';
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

      // 导航未确认成功就绝不投放：文件会落在用户当前手选的格子上，污染表格
      if (!await navigateToCell(page, cell)) {
        if (attempt === CONFIG.maxRetries) {
          sendLog('error', `  放弃上传 ${fileName}：无法选中 ${cell}`);
          return { success: false, reason: 'cell_nav_failed' };
        }
        continue;
      }

      if (targetCell) {
        if (!await clearCellContent(page, cell)) return { success: false, reason: 'cell_clear_failed' };
        // 清除后重新确认选区（Delete 不该移动选区，但以防万一）
        if (!await navigateToCell(page, cell)) {
          if (attempt === CONFIG.maxRetries) return { success: false, reason: 'cell_nav_failed' };
          continue;
        }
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

      await setLocalFile(page, filePath);

      // 投放可能在页面返回前成功，之后出现异常也不能撤销该行登记。
      allocation.dispatched = true;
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

      if (dragResult.startsWith('ERR')) {
        sendLog('error', `  拖拽失败: ${dragResult}`);
        if (dragResult === 'ERR:file_size_zero') {
          sendLog('error', `  文件大小为0，路径可能错误: ${filePath}`);
          return { success: false, reason: 'file_size_zero' };
        }
        if (attempt === CONFIG.maxRetries) return { success: false, reason: dragResult };
        continue;
      }

      await sleep(1500);
      await dismissOverwriteDialog();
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
      // 每次取最新句柄：中途若发生句柄刷新，旧的 page 会失效
      const pg = core.playwrightCtx.page || page;
      const prog = await pg.evaluate(() => {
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
        if (core.state && core.state.layout) recordInLayout(core.state.layout, cls, fileName);
        return { success: true, cell, cls };
      }
      const sec = tick / 2;
      if (sec === 30) sendLog('info', `  等待 ${cell}... (${sec}s)`);
      else if (sec > 30 && sec % 60 === 0) sendLog('info', `  等待 ${cell}... (${sec}s)`);
    }
  }

  sendLog('error', '  验证超时 (1800s)，可能上传未完成');
  return { success: false, reason: 'verify_timeout' };
}

module.exports = {
  classifyFile, extractAccount, stripMarkers, BLOCK_ORDER,
  emptyLayout, computeRows, registerInLayout, recordInLayout, compareVariant,
  resolveCellWithInsert, currentCellOf,
  findNameBox, readCurrentCell, readGridActiveCell, navigateToCell, readCellContent, readCellAt,
  selectWholeRow, insertRowAbove, deleteRow, deleteRowRange, clearRangeDE,
  insertRowViaMenu, inspectRowShift,
  isWholeRowAddress, readRowSelection,
  dispatchBackgroundInsert,
  comboCandidates: insertRowComboCandidates,
  insertRowComboCandidates, deleteRowComboCandidates,
  checkCellFromPage, clearCellContent,
  cellContentMatchesLayout,
  setLocalFile, uploadOneFile,
};
