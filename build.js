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
const JavaScriptObfuscator = require('javascript-obfuscator');

const isPatch = process.argv.includes('--patch');

console.log(`=== 飞书视频自动上传 - ${isPatch ? '补丁构建' : '完整构建'} ===\n`);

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

// 混淆 preload.js
const filesToObfuscate = ['preload.js'];

for (const file of filesToObfuscate) {
  const srcPath = path.join(__dirname, file);
  const bakPath = path.join(__dirname, file + '.bak');

  if (!fs.existsSync(bakPath)) {
    fs.copyFileSync(srcPath, bakPath);
    console.log(`备份: ${file} → ${file}.bak`);
  }

  const code = fs.readFileSync(srcPath, 'utf-8');
  const result = JavaScriptObfuscator.obfuscate(code, {
    compact: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.5,
    deadCodeInjection: true,
    deadCodeInjectionThreshold: 0.3,
    stringArray: false,
    renameGlobals: false,
    target: 'node',
  });

  fs.writeFileSync(srcPath, result.getObfuscatedCode());
  console.log(`混淆: ${file} (${(code.length / 1024).toFixed(1)}KB → ${(result.getObfuscatedCode().length / 1024).toFixed(1)}KB)`);
}

// 打包
console.log(`\n打包${isPatch ? ' app.asar' : ' exe'}...`);
try {
  execSync('npx electron-builder --dir', {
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

// 恢复 preload.js 原文件
for (const file of filesToObfuscate) {
  const srcPath = path.join(__dirname, file);
  const bakPath = path.join(__dirname, file + '.bak');
  if (fs.existsSync(bakPath)) {
    fs.copyFileSync(bakPath, srcPath);
    fs.unlinkSync(bakPath);
    console.log(`恢复: ${file}`);
  }
}

// 补丁模式：提取 app.asar 到 patch/ 目录
if (isPatch) {
  const outputDir = pkg.build.directories.output || '../dist';
  // macOS 上可能是 mac 或 mac-arm64
  const platformDirs = process.platform === 'darwin' ? ['mac-arm64', 'mac'] : ['win-unpacked'];
  let asarSrc = null;
  for (const d of platformDirs) {
    const p = path.join(outputDir, d, 'resources', 'app.asar');
    if (fs.existsSync(p)) { asarSrc = p; break; }
  }
  if (!asarSrc) asarSrc = path.join(outputDir, platformDirs[0], 'resources', 'app.asar');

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

  // 清理临时构建目录
  const fullOutputDir = path.resolve(outputDir);
  if (fs.existsSync(fullOutputDir)) {
    fs.rmSync(fullOutputDir, { recursive: true, force: true });
    console.log(`清理: ${outputDir}/`);
  }
}

console.log(`\n=== ${isPatch ? '补丁' : ''}构建完成 ===`);
