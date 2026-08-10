#!/bin/bash

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_PATH="$APP_DIR/飞书自动上传.app"

echo "正在修复「飞书自动上传.app」..."
echo ""

# 1. 去掉 macOS 下载隔离标记
echo "  → 移除隔离标记..."
xattr -cr "$APP_PATH" 2>/dev/null

# 2. 临时签名（ad-hoc signing），苹果要求所有 app 必须有签名
echo "  → 添加临时签名..."
codesign --force --deep -s - "$APP_PATH" 2>/dev/null

echo ""
echo "✓ 完成！现在可以直接双击打开「飞书自动上传.app」了"
echo ""
read -p "按回车键关闭..."
