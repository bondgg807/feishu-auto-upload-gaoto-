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

// 菜单栏闪电的轮廓，使用与程序图标相同的比例。
function pointInArrow(px, py) {
  const verts = [
    [0.18, -0.93], [-0.44, 0.06], [-0.04, 0.06],
    [-0.24, 0.93], [0.50, -0.22], [0.10, -0.22],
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
  const green = { r: 9, g: 20, b: 16 }, white = { r: 60, g: 220, b: 110 };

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
// Windows ICO 包含多种原生尺寸，避免任务栏缩放单张位图。
const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map(size => encodePNG(renderRGBA(size), size));
const header = Buffer.alloc(6 + sizes.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
sizes.forEach((size, index) => {
  const pos = 6 + index * 16;
  header[pos] = header[pos + 1] = size === 256 ? 0 : size;
  header.writeUInt16LE(1, pos + 4);
  header.writeUInt16LE(32, pos + 6);
  header.writeUInt32LE(images[index].length, pos + 8);
  header.writeUInt32LE(offset, pos + 12);
  offset += images[index].length;
});
fs.writeFileSync('icon.ico', Buffer.concat([header, ...images]));
console.log(`icon.png 已生成: ${SIZE}×${SIZE}, ${(png.length / 1024).toFixed(1)} KB`);
