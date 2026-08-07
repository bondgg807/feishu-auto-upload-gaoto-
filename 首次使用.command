#!/bin/bash

# 去掉 macOS 未签名应用隔离标记
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
xattr -cr "$APP_DIR/飞书自动上传.app"

echo "✓ 完成！现在可以直接双击打开「飞书自动上传.app」了"
read -p "按回车键关闭..."
