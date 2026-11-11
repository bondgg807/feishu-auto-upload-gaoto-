/**
 * 构建脚本：混淆源码 + 打包 exe / patch
 *
 * 用法：
 *   node build.js           完整打包 exe
 *   node build.js --patch   仅输出 patch（app.asar + patch.json）
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const isPatch = process.argv.includes('--patch');

console.log(`=== 飞书视频自动上传 - ${isPatch ? '补丁构建' : '完整构建'} ===\n`);

// 打包前自检。Windows 和 macOS 共用这份源码、平台差异靠 process.platform 分支，
// 改一边有可能顺手碰坏另一边（数据目录就是两平台共用一个 getter）。
// 不通过就不往下走 —— 宁可现在失败，也别发出去才发现。
// 加 --skip-check 可跳过（仅用于排查自检脚本本身的问题）。
if (!process.argv.includes('--skip-check')) {
  console.log('自检...');
  try {
    execSync('node check.js', { cwd: __dirname, stdio: 'inherit' });
    console.log('');
  } catch (_) {
    console.error('\n自检未通过，已停止构建。');
    process.exit(1);
  }
}

const dataDir = path.join(__dirname, 'data');
const distDir = path.join(__dirname, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8'));

// 补丁模式：不清理 data，完整模式：清理
if (!isPatch) {
  if (fs.existsSync(dataDir)) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    console.log('清理: data/ (用户数据)');
  }
}
if (fs.existsSync(distDir)) {
  fs.rmSync(distDir, { recursive: true, force: true });
  console.log('清理: dist/ (旧构建)');
}
console.log('');

// 打包（macOS 上交叉构建 x64，兼容 Intel Mac）
console.log(`\n打包${isPatch ? ' app.asar' : ' app'}...`);
const archFlag = process.platform === 'darwin' ? '--x64' : '';
try {
  execSync(`npx electron-builder --dir ${archFlag}`, {
    cwd: __dirname,
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/' },
    timeout: isPatch ? 120000 : 600000,
  });
} catch (e) {
  // winCodeSign 报错是预期的，打包本身已完成
  const msg = e.message || '';
  if (!msg.includes('exit status 2') && !msg.includes('ETIMEDOUT')) {
    console.error('打包失败:', msg);
  }
}

// 补丁模式：提取 app.asar 到 patch/ 目录
if (isPatch) {
  const outputDir = pkg.build.directories.output || '../dist';
  // macOS 上 --x64 构建输出到 mac/，arm64 输出到 mac-arm64/
  // 注意：macOS 的 asar 在 .app 包体内部
  const platformDirs = process.platform === 'darwin' ? ['mac', 'mac-arm64'] : ['win-unpacked'];
  let asarSrc = null;
  for (const d of platformDirs) {
    const candidates = process.platform === 'darwin'
      ? [
          path.join(outputDir, d, '飞书自动上传.app', 'Contents', 'Resources', 'app.asar'),
          path.join(outputDir, d, 'Electron.app', 'Contents', 'Resources', 'app.asar'),
        ]
      : [path.join(outputDir, d, 'resources', 'app.asar')];
    for (const p of candidates) {
      if (fs.existsSync(p)) { asarSrc = p; break; }
    }
    if (asarSrc) break;
  }

  if (!fs.existsSync(asarSrc)) {
    console.error(`\n错误: 找不到 ${asarSrc}`);
    console.error('打包可能未完成，请检查上方的输出');
    process.exit(1);
  }

  const patchDir = path.join(__dirname, 'patch');
  if (fs.existsSync(patchDir)) {
    fs.rmSync(patchDir, { recursive: true, force: true });
  }
  fs.mkdirSync(patchDir, { recursive: true });

  // 复制 asar
  fs.copyFileSync(asarSrc, path.join(patchDir, 'app.asar'));
  const asarSize = fs.statSync(asarSrc).size;

  // 生成 patch.json
  const crypto = require('crypto');
  const patchInfo = {
    version: pkg.version,
    productName: pkg.build.productName,
    timestamp: new Date().toISOString(),
    asarSize,
    asarMD5: crypto.createHash('md5').update(fs.readFileSync(asarSrc)).digest('hex'),
  };
  fs.writeFileSync(path.join(patchDir, 'patch.json'), JSON.stringify(patchInfo, null, 2));

  console.log(`\n补丁已生成: patch/`);
  console.log(`  app.asar  (${(asarSize / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`  patch.json`);
  console.log(`\n→ 将 patch/ 文件夹发给用户，放到 exe 同级目录即可`);

  // 保留构建输出目录（可能包含完整打包文件），不做清理
}

console.log(`\n=== ${isPatch ? '补丁' : ''}构建完成 ===`);
