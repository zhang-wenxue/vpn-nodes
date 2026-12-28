#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Optional: export SING_BOX="$PWD/sing-box"
node scripts/check_nodes.mjs --limit 20

echo
echo "Done. Updated: data/nodes.json, data/nodes.js, data/sub.txt, data/sub-base64.txt"
