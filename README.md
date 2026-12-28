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

## 部署到 GitHub + Actions + Pages（手机自动看最新数据）

这样 GitHub Actions 会每 30 分钟自动实测并更新仓库里的 `data/`，手机打开 Pages 网页即可看到最新结果（不需要再手动跑 cmd）。

### 1. 准备仓库（只推 vpn-nodes-app 这个目录）

在 `vpn-nodes-app` 目录里初始化仓库并推送到 GitHub（示例）：

```powershell
cd "D:\dsh web\vpn-nodes-app"
git init
git add .
git commit -m "init vpn nodes app"
git branch -M main
git remote add origin https://github.com/<你的用户名>/<你的仓库名>.git
git push -u origin main
```

### 2. 启用 Actions

- 打开 GitHub 仓库 → **Actions** → 允许 workflows 运行。
- 打开 `update-nodes` workflow，点 **Run workflow** 手动跑一次（首次验证）。
- workflow 文件在：`.github/workflows/update-nodes.yml`（每 30 分钟自动跑，也可手动触发）。

### 3. 启用 Pages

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
- `scripts/check_nodes.mjs`：抓取/清洗/测通/测速/排序脚本
- `data/nodes.json`：机器可读结果
- `data/nodes.js`：给本地 `file://` 页面读取的结果
- `data/sub.txt`：纯节点链接（换行分隔）
- `.github/workflows/update-nodes.yml`：GitHub Actions 定时刷新
