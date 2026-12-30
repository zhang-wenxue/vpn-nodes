$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$logDir = Join-Path $root "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ("local-update-{0:yyyyMMdd}.log" -f (Get-Date))

function Log([string]$msg) {
  $line = "[{0:yyyy-MM-dd HH:mm:ss}] {1}" -f (Get-Date), $msg
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  Write-Host $line
}

function Invoke-GitRetry([string[]]$gitArgs, [int]$attempts = 4) {
  for ($i = 1; $i -le $attempts; $i++) {
    & git @gitArgs
    if ($LASTEXITCODE -eq 0) { return $true }
    Log ("git {0} failed (attempt {1}/{2})" -f ($gitArgs -join " "), $i, $attempts)
    if ($i -lt $attempts) { Start-Sleep -Seconds (5 * $i) }
  }
  return $false
}

try {
  $env:INPUT_DIR = "data"
  $env:MAX_CANDIDATES = "4000"
  $env:MAX_LINKS_PER_SOURCE = "5000"
  $env:TCP_CONCURRENCY = "128"
  $env:TCP_TIMEOUT_MS = "1500"
  $env:PROXY_TEST_CONCURRENCY = "48"
  $env:PROXY_TEST_TIMEOUT_MS = "5000"
  $env:SLOWEST_ALLOWED_MS = "6000"
  $env:STABILITY_PASSES = "3"
  $env:STABILITY_MIN_PASSES = "2"
  $env:TIME_BUDGET_SECONDS = "600"
  $env:RECHECK_HOURS = "12"
  $env:BATCH_SIZE = "400"
  $env:SPEED_BYTES = "262144"
  $env:ENABLE_SPEED = "1"

  Log "start local node check"
  # Best effort pull so local run can consume remote candidate queue.
  if (-not (Invoke-GitRetry -gitArgs @("pull", "--rebase", "--autostash", "origin", "main") -attempts 2)) {
    if ((Test-Path ".git/rebase-merge") -or (Test-Path ".git/rebase-apply")) {
      & git rebase --abort
    }
    Log "initial pull failed; continue with local state"
  }

  $output = & node "scripts/check_nodes.mjs" --limit 20 2>&1
  $code = $LASTEXITCODE
  foreach ($line in $output) {
    Add-Content -LiteralPath $logFile -Value ([string]$line) -Encoding UTF8
  }
  if ($code -ne 0) {
    throw "check_nodes.mjs exited with $code"
  }
  Log "node check finished"

  # Quality guard: never overwrite the published subscription with an empty or degraded result.
  $minStableNodes = 3
  $stableCount = @(Get-Content -LiteralPath "data/sub.txt" -ErrorAction SilentlyContinue | Where-Object { $_.Trim() }).Count
  $okSources = 0
  $totalSources = 0
  $statsOk = $true
  if (Test-Path "data/source-stats.json") {
    try {
      $stats = Get-Content -LiteralPath "data/source-stats.json" -Raw -Encoding UTF8 | ConvertFrom-Json
      $props = @($stats.sources.PSObject.Properties)
      $totalSources = $props.Count
      $okSources = @($props | Where-Object { $_.Value.lastLinks -gt 0 }).Count
    } catch {
      Log ("quality guard: failed to read source stats: " + $_.Exception.Message)
      $statsOk = $false
    }
  } else {
    $statsOk = $false
  }
  $guardReasons = @()
  if (-not $statsOk) { $guardReasons += "source stats unavailable" }
  if ($totalSources -gt 0 -and $okSources -lt 1) { $guardReasons += "no source succeeded ($okSources/$totalSources)" }
  if ($stableCount -lt $minStableNodes) { $guardReasons += "stable nodes $stableCount < $minStableNodes" }
  if ($guardReasons.Count -gt 0) {
    & git checkout -- data/nodes.json data/nodes.js data/sub.txt data/sub-base64.txt data/pinned.txt data/source-stats.json data/heartbeat.json
    Log ("quality guard: skip publish (" + ($guardReasons -join "; ") + "); restored previous data")
    exit 0
  }

  & git add -- data/nodes.json data/nodes.js data/sub.txt data/sub-base64.txt data/pinned.txt data/source-stats.json data/heartbeat.json
  if ($LASTEXITCODE -ne 0) { throw "git add failed" }
  & git diff --cached --quiet
  if ($LASTEXITCODE -eq 0) {
    Log "no data changes"
    exit 0
  }

  & git commit -m ("chore: update node data (local {0})" -f (Get-Date -Format "yyyy-MM-dd HH:mm"))
  if ($LASTEXITCODE -ne 0) { throw "git commit failed" }

  # Push directly first; pull/rebase only when push is rejected.
  if (-not (Invoke-GitRetry -gitArgs @("push", "origin", "main") -attempts 2)) {
    Log "push failed (network or remote ahead); trying pull --rebase"
    if (-not (Invoke-GitRetry -gitArgs @("pull", "--rebase", "origin", "main") -attempts 3)) {
      if ((Test-Path ".git/rebase-merge") -or (Test-Path ".git/rebase-apply")) {
        & git rebase --abort
      }
      throw "git pull --rebase failed; local commit kept for next run"
    }
    if (-not (Invoke-GitRetry -gitArgs @("push", "origin", "main") -attempts 4)) {
      throw "git push failed; local commit kept for next run"
    }
  }
  Log "pushed update"
} catch {
  Log ("ERROR: " + $_.Exception.Message)
  exit 1
}
