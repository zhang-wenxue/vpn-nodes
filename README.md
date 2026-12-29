# VPN Nodes (near-mainland, tested)

一个轻量的“免费节点聚合 + 本地/云端实测筛选 + 一键复制”页面。

- 前端：静态页面（`index.html`），读取 `data/nodes.js` / `data/nodes.json`
- 后端/检测：Node 脚本（`scripts/check_nodes.mjs`）+ `sing-box` 真实代理连通测试
- 目标：优先挑选离大陆近（HK/MO/TW/JP/KR/SG…）且**实际可连**的节点，输出 Top 20

> 免责声明：节点来自公开免费源，时效短、可用性不保证；结果仅代表检测时可达。请遵守当地法律法规与网络使用政策。

## 手机上直接打开（离线）

1. 把整个 `vpn-nodes-app/` 文件夹拷到手机（保持目录结构）。
2. 用手机文件管理器打开 `vpn-nodes-app/index.html`。
3. 点页面顶部 **“一键复制全部”**（默认 20 条），到 v2rayNG / NekoBox 里“从剪贴板导入”。

说明：手机 `file://` 打开时浏览器会拦截 fetch，本页面会自动读取同目录的 `data/nodes.js`（所以离线可用）。

## 本地刷新节点（Windows，推荐）

1. 下载 sing-box（官方 Release）：<https://github.com/SagerNet/sing-box/releases>  
   下载 `sing-box-*-windows-amd64.zip`，解压得到 `sing-box.exe`。
2. 把 `sing-box.exe` 放到：`vpn-nodes-app/sing-box.exe`（脚本会自动识别）。
3. 双击运行 `run-check.cmd`（或在 PowerShell 里运行）：

```powershell
cd "D:\dsh web\vpn-nodes-app"
node scripts/check_nodes.mjs --limit 20
```

运行后会更新：`data/nodes.json`、`data/nodes.js`、`data/sub.txt`、`data/sub-base64.txt`。

只做 TCP 探测（不验证代理可用性，不推荐）：

```powershell
$env:SKIP_SING_BOX="1"
node scripts/check_nodes.mjs --limit 20
```

## 自动更新（本机 + GitHub Actions 并行）

- **本机：** Windows 计划任务每 2 小时以**隐藏窗口**运行本地检测，只有本机实测稳定的节点才会更新正式订阅 `data/sub-base64.txt`。
- **GitHub Actions：** `update-remote-candidates` 由仓库外的 Cloudflare Worker 定时器每 2 小时（北京时间 08:17、10:17、12:17…）通过 API `workflow_dispatch` 触发，启动 8 个 matrix 分片并行抓源/安全处理/去重/TCP+代理预筛，**与本机是否在线无关**；合并后只更新候选队列 `data/remote-candidates.json`，不覆盖正式订阅。本机下轮会读取候选队列并重新做最终验证。
- **安全处理：** 抓源解析后先做安全检测，自动移除关闭 TLS 证书校验的参数（`allowInsecure` / `skip-cert-verify` 等）把节点修复为安全配置；无法安全修复的弱加密或非法地址会剔除并记录原因。
- 已验证据和置顶节点（`data/pinned.txt`）直接进入最终测试，不参与候选筛选/轮选。
- 源贡献统计：`data/source-stats.json`；本机缓存：`cache/`（不提交）。
- 配置细节见 `docs/local-cron.md`。

### 启用 Pages（可选）

- 仓库 → **Settings** → **Pages**
- **Source** 选 `Deploy from a branch`
- **Branch** 选 `main` / `/ (root)` → Save
- 等待部署完成后，手机打开 Pages 地址（类似 `https://<用户名>.github.io/<仓库名>/`）

> 注意：Actions 的 cron 可能有排队延迟；免费节点也可能在某次刷新时全部失效（页面会显示“暂无可用节点”）。这时等下次自动刷新，或手动点 Run workflow。

## 数据输出格式

`data/nodes.json` / `data/nodes.js`：

```json
{
  "ok": true,
  "updatedAt": "2026-01-01T00:00:00Z",
  "stats": { "sources": 14, "parsed": 0, "deduped": 0, "tcpReachable": 0, "usable": 0, "out": 10 },
  "nodes": [
    {
      "name": "HK ...",
      "region": "HK",
      "proto": "vless",
      "latencyMs": 320,
      "mbps": 3.2,
      "verified": true,
      "raw": "vless://..."
    }
  ]
}
```

## 文件说明

- `index.html`：前端页面（离线可开，支持一键复制全部）
- `scripts/check_nodes.mjs`：抓取/清洗/批量测通/稳定性复测/测速/排序脚本
- `scripts/local-update.ps1` / `run-local-update.vbs`：本机每 2 小时隐藏窗口更新
- `../vpn-nodes-scheduler/`：仓库外的 Cloudflare Worker 定时调度器（每 2 小时通过 API 触发 GitHub matrix 预筛，部署见该目录 `README.md`）
- `scripts/merge_remote_candidates.mjs`：合并 GitHub 分片候选队列
- 安全处理统计记录在 `data/nodes.json` / `data/remote-stats.json` 的 `security` 字段中
- `data/nodes.json`：机器可读结果
- `data/nodes.js`：给本地 `file://` 页面读取的结果
- `data/sub.txt`：纯节点链接（换行分隔）
- `data/pinned.txt`：置顶节点（历史可用、防止源删除）
- `data/source-stats.json`：源贡献统计
- `data/heartbeat.json`：本机在线心跳
- `.github/workflows/update-remote-candidates.yml`：本机关机时的 GitHub 分片预筛
