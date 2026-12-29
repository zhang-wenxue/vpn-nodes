# 本地定时检测 + GitHub 备用预筛

GitHub Actions 的服务器在海外，测出的“可用节点”在国内网络下可能完全连不上，所以**正式订阅只由本机验证结果更新**。GitHub Actions 负责抓源、安全处理、分片预筛并维护候选队列，不覆盖订阅；它每 2 小时独立运行，与本机是否在线无关。

## 工作方式

### 本机开机时（每 2 小时，无终端窗口）

- Windows 计划任务 `vpn-nodes-local-update` 调用 `scripts/run-local-update.vbs`，由 `wscript.exe` 以隐藏窗口启动 `scripts/local-update.ps1`
- 本机运行 `scripts/check_nodes.mjs`：
  1. 抓取 90+ 个免费节点源（超大源单源最多均匀采样 5000 条），解析后做安全检测/自动修复/去重
  2. 合并 `data/remote-candidates.json`（GitHub 预筛候选，可选）
  3. **已验证据 + `data/pinned.txt` 置顶节点直接进入最终测试**：不参加筛选、不参加轮选、不做 TCP 淘汰
  4. 其余候选按“未测/最久未测优先”跨轮次轮选（默认每轮最多 4000 条，历史记录在 `cache/scan-state.json`），逐步覆盖全量候选
  5. sing-box 单进程 + Clash API 批量代理测试，稳定性复测 3 轮至少通过 2 轮
  6. 测速后输出 Top 20 到 `data/nodes.json` / `nodes.js` / `sub.txt` / `sub-base64.txt`
  7. 更新 `data/source-stats.json`（源贡献统计）和 `data/heartbeat.json`（本机在线心跳），然后 git commit/push
- 运行日志：`logs/local-update-YYYYMMDD.log`
- 手机订阅地址不变：
  `https://gh-proxy.com/https://raw.githubusercontent.com/zhang-wenxue/vpn-nodes/main/data/sub-base64.txt`

### 云端预筛（GitHub Actions，与本机并行）

- workflow：`.github/workflows/update-remote-candidates.yml`
- 每 2 小时（UTC `17 */2 * * *`，即北京时间 08:17、10:17、12:17…）自动运行，也可以在 GitHub Actions 页面手动点 **Run workflow**
- **不再检查本机心跳**：无论电脑是否开机都会启动 8 个 matrix 分片并行抓源/安全处理/去重/TCP+代理预筛
- 合并后只写入 `data/remote-candidates.json` 和 `data/remote-stats.json`，**不会覆盖正式订阅**
- 本机下轮运行时读取候选队列，仍需本机重新验证后才会进入正式订阅
- 如果 GitHub 自带 `schedule` 延迟或漏触发，可用外部定时器调用 `workflow_dispatch`（需要 Actions 写权限的 PAT）
- 安全处理在分片内完成：解析后自动移除 `allowInsecure` / `skip-cert-verify` 等关闭 TLS 校验的参数并重新验证；无法安全修复的节点剔除并在分片统计 `security` 中记录数量与原因

## 计划任务注册（隐藏窗口，每 2 小时）

在本机 PowerShell 执行：

```powershell
$root = "D:\dsh web\vpn-nodes-app"
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ('//B //Nologo "{0}"' -f (Join-Path $root "scripts\run-local-update.vbs"))
$t1 = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Hours 2)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
Register-ScheduledTask -TaskName "vpn-nodes-local-update" -Action $action -Trigger $t1,$t2 -Settings $settings -Force
```

手动立即测试一次（仍是无窗口运行）：

```powershell
Start-ScheduledTask -TaskName "vpn-nodes-local-update"
```

查看最近运行结果：

```powershell
Get-ScheduledTask -TaskName "vpn-nodes-local-update" | Get-ScheduledTaskInfo
Get-Content (Get-ChildItem "D:\dsh web\vpn-nodes-app\logs\local-update-*.log" | Sort-Object LastWriteTime -Descending | Select-Object -First 1) -Tail 30
```

删除任务：

```powershell
Unregister-ScheduledTask -TaskName "vpn-nodes-local-update" -Confirm:$false
```

## GitHub 定时触发兜底（Windows 计划任务，每 2 小时）

GitHub 自带 `schedule` 可能延迟或漏触发。本机额外注册计划任务 `vpn-nodes-remote-trigger`，每 2 小时隐藏调用 `scripts/trigger-remote.ps1`，通过 GitHub API 触发 `workflow_dispatch`（如果已有运行中的任务会自动跳过；使用本机已配置的 git 凭据，不需要单独保存 token）。

```powershell
$root = "D:\dsh web\vpn-nodes-app"
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ('//B //Nologo "{0}"' -f (Join-Path $root "scripts\run-trigger-remote.vbs"))
$t1 = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(3) -RepetitionInterval (New-TimeSpan -Hours 2)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
Register-ScheduledTask -TaskName "vpn-nodes-remote-trigger" -Action $action -Trigger $t1,$t2 -Settings $settings -Force
```

日志：`logs/trigger-remote-YYYYMMDD.log`。

## 说明

- 本机需要配置可免密 `git push` 的 GitHub 凭据（当前仓库已配置）。
- 默认每 2 小时运行一次，单轮有 600 秒时间预算，到点后剩余候选留到下一轮。
- 电脑关机期间订阅保持上一次本机验证结果；开机后任务会补跑并更新。
- 云端分片与本地任务互不阻塞：云端始终独立运行，本地始终负责正式订阅的最终验证。
- 已验证据保存在 `cache/verified.json`（本机缓存，不上传），扫描进度在 `cache/scan-state.json`。
- 请不要把 `cache/` 删除；删了只会导致已测记录和已验证据重新积累。
