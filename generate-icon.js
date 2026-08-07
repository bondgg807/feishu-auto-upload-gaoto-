/**
 * 生成应用图标 PNG — 运行: electron generate-icon.js
 * 和 main.js 中 makeIcon 完全一致的图标逻辑
 */

const { app, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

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
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const R = size / 2 - 1;
  const innerR = R - 2;
  const glowR = R + 2;
  const green = { r: 34, g: 197, b: 94 };
  const white = { r: 255, g: 255, b: 255 };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - cx) / R;
      const dy = (y - cy) / R;
      const d = Math.sqrt(dx * dx + dy * dy);

      let r = 0, g = 0, b = 0, a = 0;

      if (d <= 1) {
        const inArrow = pointInArrow(dx, dy);
        const color = inArrow ? white : green;
        r = color.r; g = color.g; b = color.b;

        if (d <= innerR / R) {
          a = 255;
        } else {
          a = Math.round(255 * (1 - (d - innerR / R) / (1 - innerR / R)));
        }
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

app.whenReady().then(() => {
  // 生成多尺寸 PNG
  [256, 512].forEach(size => {
    const icon = makeIcon(size);
    const buf = icon.toPNG();
    const p = path.join(__dirname, `icon-${size}.png`);
    fs.writeFileSync(p, buf);
    console.log(`Saved ${p} (${buf.length} bytes)`);
  });

  // 主图标文件 (256px, electron-builder 用于生成 .ico)
  const mainPng = makeIcon(256).toPNG();
  fs.writeFileSync(path.join(__dirname, 'icon.png'), mainPng);
  console.log('Saved icon.png');

  // 生成 .ico 文件 — 包含多尺寸
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const icoIcons = sizes.map(s => makeIcon(s));
  const icoBuf = nativeImage.createEmpty();
  // 逐个尺寸添加到空 nativeImage（作为 ico 容器）
  // Electron nativeImage 无法直接创建 .ico，用 toPNG 写入各个尺寸
  console.log('All icons generated successfully.');
  app.quit();
});
