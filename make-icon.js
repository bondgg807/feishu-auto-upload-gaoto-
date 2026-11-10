/**
 * 生成应用图标 icon.png（1024×1024）— 纯 Node，不依赖 Electron
 *
 * 为什么不用 generate-icon.js：那个脚本用 electron 的 nativeImage，
 * 必须在 Electron 环境里跑；CI 里直接 node 跑更省事。
 * macOS 打包要求图标至少 512×512，原来的 256×256 会让 electron-builder 报错。
 *
 * 用法：node make-icon.js
 */
'use strict';
const fs = require('fs');
const zlib = require('zlib');

const SIZE = 1024;

// 箭头多边形（和 main.js 的 makeIcon 保持一致）
function pointInArrow(px, py) {
  const verts = [
    [0.00, -0.72], [-0.54, 0.08], [-0.20, 0.08], [-0.20, 0.48],
    [0.20, 0.48], [0.20, 0.08], [0.54, 0.08],
  ];
  let inside = false;
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const [xi, yi] = verts[i], [xj, yj] = verts[j];
    if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function renderRGBA(size) {
  const buf = Buffer.alloc(size * size * 4, 0);
  const cx = (size - 1) / 2, cy = (size - 1) / 2;
  const R = size / 2 - size * 0.02;
  const innerR = R - size * 0.012;
  const green = { r: 34, g: 197, b: 94 }, white = { r: 255, g: 255, b: 255 };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - cx) / R, dy = (y - cy) / R;
      const d = Math.sqrt(dx * dx + dy * dy);
      let r = 0, g = 0, b = 0, a = 0;
      if (d <= 1) {
        const c = pointInArrow(dx, dy) ? white : green;
        r = c.r; g = c.g; b = c.b;
        a = d <= innerR / R ? 255
          : Math.round(255 * (1 - (d - innerR / R) / (1 - innerR / R)));
      }
      const i = (y * size + x) * 4;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
    }
  }
  return buf;
}

// ---- 最小 PNG 编码器 ----
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = c ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePNG(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;    // bit depth
  ihdr[9] = 6;    // color type RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  // 每行前面加一个 filter 字节（0 = None）
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const png = encodePNG(renderRGBA(SIZE), SIZE);
fs.writeFileSync('icon.png', png);
console.log(`icon.png 已生成: ${SIZE}×${SIZE}, ${(png.length / 1024).toFixed(1)} KB`);
