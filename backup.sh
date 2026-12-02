#!/usr/bin/env bash
# D1 数据库备份脚本
# 用法：bash backup.sh
# 产出：backups/miniarcade-YYYYMMDD-HHMMSS.sql
# 建议：每周手动跑一次，或加进系统计划任务

set -e
cd "$(dirname "$0")"

STAMP=$(date +%Y%m%d-%H%M%S)
OUT_DIR="backups"
OUT_FILE="$OUT_DIR/miniarcade-$STAMP.sql"

mkdir -p "$OUT_DIR"

echo "正在导出线上数据库…"
npx wrangler d1 export miniarcade-db --remote --output="$OUT_FILE"

if [ -f "$OUT_FILE" ]; then
  SIZE=$(du -h "$OUT_FILE" | cut -f1)
  echo "备份完成：$OUT_FILE ($SIZE)"
  echo ""
  echo "最近 5 个备份："
  ls -1t "$OUT_DIR"/*.sql 2>/dev/null | head -5
else
  echo "备份失败：未生成文件"
  exit 1
fi
