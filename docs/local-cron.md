# 本地定时检测并更新订阅

GitHub Actions 的服务器在海外，测出的“可用节点”在国内网络下可能完全连不上（线路被墙、SS 被阻断等），所以日常更新改为在本机检测并推送。

## 工作方式

- `scripts/local-update.ps1` 在本机运行 `scripts/check_nodes.mjs`
- 只使用本机网络实测通过的节点写入 `data/` 并 `git push` 到 GitHub
- 手机订阅地址不变：
  `https://gh-proxy.com/https://raw.githubusercontent.com/zhang-wenxue/vpn-nodes/main/data/sub-base64.txt`
- `data/pinned.txt` 保存置顶节点（如被源站删除的旧可用节点），每次都会重新检测，失败自动剔除
- 运行日志在 `logs/local-update-YYYYMMDD.log`

## 注册 Windows 计划任务（每 30 分钟）

以当前用户打开 PowerShell 或 CMD，执行：

```powershell
schtasks /Create /TN "vpn-nodes-local-update" /SC MINUTE /MO 30 /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"D:\dsh web\vpn-nodes-app\scripts\local-update.ps1\"" /F
```

手动立即测试一次：

```powershell
Start-ScheduledTask -TaskName "vpn-nodes-local-update"
```

或双击/运行：

```text
D:\dsh web\vpn-nodes-app\scripts\run-local-update.cmd
```

查看任务状态：

```powershell
Get-ScheduledTask -TaskName "vpn-nodes-local-update" | Get-ScheduledTaskInfo
```

删除任务：

```powershell
schtasks /Delete /TN "vpn-nodes-local-update" /F
```

## 说明

- 本机需要保持开机、联网，并已配置可免密 `git push` 的 GitHub 凭据（当前仓库已配置）。
- 单次运行约 3–4 分钟，30 分钟间隔足够。
- GitHub Actions 自动更新已移除，避免海外检测结果覆盖本机验证的节点。
- 电脑关机期间订阅保持上一次可用结果，开机后下一轮自动更新。
