#!/usr/bin/env bash
# 更新节点数据（本地调试用）：运行检测脚本并写出 data/nodes.json / data/sub.txt
set -euo pipefail
cd "$(dirname "$0")"

node scripts/check_nodes.mjs --limit "${1:-10}"
