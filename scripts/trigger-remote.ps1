$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$logDir = Join-Path $root "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ("trigger-remote-{0:yyyyMMdd}.log" -f (Get-Date))

function Log([string]$msg) {
  $line = "[{0:yyyy-MM-dd HH:mm:ss}] {1}" -f (Get-Date), $msg
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  Write-Host $line
}

try {
  $token = $env:GITHUB_TOKEN
  if (-not $token) {
    $env:GIT_TERMINAL_PROMPT = "0"
    $cred = "protocol=https`nhost=github.com`n`n" | & git credential fill 2>$null
    $token = ($cred | Where-Object { $_ -like 'password=*' } | Select-Object -First 1) -replace '^password=', ''
  }
  if (-not $token) {
    Log "ERROR: no GitHub token available for workflow_dispatch"
    exit 1
  }

  $headers = @{
    Authorization = "Bearer $token"
    Accept = "application/vnd.github+json"
    "User-Agent" = "vpn-nodes-trigger"
  }
  $base = "https://api.github.com/repos/zhang-wenxue/vpn-nodes/actions/workflows/update-remote-candidates.yml"

  try {
    $runs = Invoke-RestMethod -Uri "$base/runs?per_page=5" -Headers $headers
    $active = $runs.workflow_runs | Where-Object { $_.status -in @("queued", "in_progress", "waiting", "requested", "pending") }
    if ($active) {
      $a = $active | Select-Object -First 1
      Log ("workflow already active: run #{0} status={1}; skip dispatch" -f $a.run_number, $a.status)
      exit 0
    }
  } catch {
    Log ("check active runs failed (continue): " + $_.Exception.Message)
  }

  $body = '{"ref":"main"}'
  Invoke-RestMethod -Method Post -Uri "$base/dispatches" -Headers $headers -ContentType "application/json" -Body $body | Out-Null
  Log "dispatched workflow update-remote-candidates (ref=main)"
} catch {
  Log ("ERROR: " + $_.Exception.Message)
  exit 1
}
