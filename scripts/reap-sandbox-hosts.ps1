#Requires -Version 5.1
<#
  reap-sandbox-hosts.ps1  (DBOTS-155)
  Purpose : sweep the DSH hosts that tests started out of a sandbox and never stopped. A leaked
            host holds its port, holds the sandbox files open and keeps eating CPU; a leaked host
            that grabbed the mobile port 7878 also blocks the main host from opening it.

  The rule (docs/process-hygiene.md §2) - a host is reaped only when BOTH hold:
    1. its parent process is gone   (nobody owns it any more), and
    2. its port has no ESTABLISHED connection (nobody is talking to it).
  Everything else is KEPT and listed with the reason. Killing a host that a live client uses
  would break somebody's session; a TTL sweep never guesses.

  Sources   : <SandboxRoot>\_hosts.json (written by new-sandbox.ps1 / start-sandbox-host.ps1)
              plus hosts DISCOVERED by their path (a node process whose exe/cmd lives under the
              sandbox root), so hosts started before this registry existed are covered too.
  Output    : table (default), -Json, -Md.
  Exit      : 0 nothing to reap, or every reapable host was reaped and proven gone
              1 -Apply was given and at least one host could not be reaped / proven gone
              2 usage / unsafe root

  Examples
    powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1                # report only
    powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1 -Apply         # reap
    powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1 -TaskId t5eub1ne3v1 -Apply
#>
[CmdletBinding()]
param(
  [string]$Root = 'E:\dsbot-work\sandbox',
  [switch]$Apply,
  [string]$TaskId,
  [int]$MinAgeMinutes = 120,
  [switch]$NoDiscovery,
  [switch]$IncludeEnded,
  [ValidateSet('table', 'json', 'md')][string]$Format = 'table'
)

$ErrorActionPreference = 'Continue'

$commonPath = Join-Path $PSScriptRoot '..\tools\sandbox\sandbox-common.ps1'
$hostsPath = Join-Path $PSScriptRoot '..\tools\sandbox\sandbox-hosts.ps1'
foreach ($p in @($commonPath, $hostsPath)) {
  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) {
    Write-Host "[FAIL] missing helper '$p' - this script belongs beside tools\sandbox\ (DBOTS-147 toolchain)" -ForegroundColor Red
    exit 2
  }
}
. $commonPath
. $hostsPath

function Fail([string]$msg, [int]$code = 2) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit $code
}

$rootReason = $null
if (-not (Test-SandboxRoot $Root ([ref]$rootReason))) { Fail $rootReason 2 }
$Root = Norm $Root
$rootN = Norm $Root

# ---- collect -------------------------------------------------------------
$snap = Get-ProcessSnapshot

$records = New-Object System.Collections.ArrayList
foreach ($h in @(Get-SandboxHostRecords $Root)) {
  # already reaped / ended entries are history, not work: they would show up as "stale" forever
  if (-not $IncludeEnded -and ([string]$h.status) -in @('ended', 'reaped', 'gone')) { continue }
  if ($TaskId -and ([string]$h.taskId) -ine (Get-NormalizedTaskId $TaskId).id) { continue }
  [void]$records.Add([pscustomobject]@{
      taskId    = [string]$h.taskId
      pid       = [int]$h.pid
      port      = [int]$h.port
      sandbox   = [string]$h.sandbox
      parentPid = [int]$h.parentPid
      startedAt = [string]$h.startedAt
      source    = 'registry'
    })
}

# listening port -> owning pid, so a discovered host can be matched without running
# Get-NetTCPConnection once per candidate
$listenByPid = @{}
try {
  foreach ($c in @(Get-NetTCPConnection -State Listen -ErrorAction Stop)) {
    if (-not $listenByPid.ContainsKey([int]$c.OwningProcess)) { $listenByPid[[int]$c.OwningProcess] = New-Object System.Collections.ArrayList }
    [void]$listenByPid[[int]$c.OwningProcess].Add([int]$c.LocalPort)
  }
}
catch { Write-Host "[warn] port table unavailable: $($_.Exception.Message)" -ForegroundColor DarkYellow }

if (-not $NoDiscovery) {
  $known = @{}
  foreach ($r in $records) { $known[$r.pid] = $true }
  foreach ($p in $snap) {
    if ($known.ContainsKey([int]$p.pid)) { continue }
    $blob = "$($p.exe) $($p.cmd)"
    if ($blob -notmatch 'dsbot-work\\sandbox\\') { continue }
    if ($p.name -notmatch '^(node|dsh|electron.*)\.exe$') { continue }
    # only a process that actually listens is a "host"; helpers (runners, MCP servers) are not
    if (-not $listenByPid.ContainsKey([int]$p.pid)) { continue }
    $ports = @($listenByPid[[int]$p.pid])
    $port = 0
    if ($p.cmd -match '--port\s+(\d+)') { $port = [int]$matches[1] }
    if ($port -le 0) {
      # pick the likely HTTP port: the highest listening port is usually the web UI
      $port = ($ports | Sort-Object -Descending | Select-Object -First 1)
    }
    $taskGuess = ''
    if ($blob -match 'dsbot-work\\sandbox\\([A-Za-z0-9._-]+)') { $taskGuess = $matches[1] }
    if ($TaskId -and $taskGuess -and $taskGuess -ine (Get-NormalizedTaskId $TaskId).id) { continue }
    [void]$records.Add([pscustomobject]@{
        taskId    = $taskGuess
        pid       = [int]$p.pid
        port      = [int]$port
        sandbox   = "E:\dsbot-work\sandbox\$taskGuess"
        parentPid = [int]$p.ppid
        startedAt = if ($p.created) { ([datetime]$p.created).ToString('s') } else { '' }
        source    = 'discovered'
      })
  }
}

# ---- adjudicate ----------------------------------------------------------
$rows = New-Object System.Collections.ArrayList
foreach ($r in $records) {
  $v = Get-SandboxHostVerdict -Record $r -Snapshot $snap
  $ageMin = -1
  if ($r.startedAt) {
    try { $ageMin = [int]((New-TimeSpan -Start ([datetime]$r.startedAt) -End (Get-Date)).TotalMinutes) } catch { }
  }
  $verdict = if ($v.reapable) { 'reap' } else { 'keep' }
  $reason = $v.reason
  $storeStatus = $null
  if (-not $v.alive) { $verdict = 'stale'; $storeStatus = 'gone' }
  elseif ($v.reuseSuspect) {
    # a live host whose pid was reused is NOT gone - it is still running under somebody else's pid.
    # Writing 'gone' would hide a live host from later sweeps (review observation 1).
    $verdict = 'stale'
    $storeStatus = 'reused'
  }
  elseif ($MinAgeMinutes -gt 0 -and $ageMin -ge 0 -and $ageMin -lt $MinAgeMinutes) {
    $verdict = 'keep'
    $reason = "younger than -MinAgeMinutes $MinAgeMinutes (age ${ageMin}m) - an automated sweep never reaps a host this fresh"
    $storeStatus = 'kept'
  }
  [void]$rows.Add([pscustomobject]@{
      taskId      = $r.taskId
      pid         = $r.pid
      port        = $r.port
      source      = $r.source
      sandbox     = $r.sandbox
      parentPid   = $r.parentPid
      parentAlive = $v.parentAlive
      listening   = $v.listening
      established = $v.established
      ageMin      = $ageMin
      startedAt   = $r.startedAt
      verdict     = $verdict
      reason      = $reason
      storeStatus = $storeStatus
      name        = if ($v.proc) { $v.proc.name } else { '' }
    })
}

# ---- apply ---------------------------------------------------------------
$reapResults = @()
if ($Apply) {
  foreach ($row in @($rows | Where-Object { $_.verdict -eq 'reap' })) {
    Write-Host ("[reap] pid {0} port {1} task {2}: {3}" -f $row.pid, $row.port, $row.taskId, $row.reason) -ForegroundColor Yellow
    $res = Stop-SandboxHostTree -ProcessId $row.pid -Snapshot $snap
    foreach ($s in $res.stopped) { Write-Host "  stopped pid $($s.pid) $($s.name)" -ForegroundColor DarkYellow }
    foreach ($f in $res.failed) { Write-Host "  could not stop $f" -ForegroundColor DarkYellow }
    $chk = Test-HostEnded -ProcessId $row.pid -Port $row.port -TimeoutSec 15
    if ($chk.ended) {
      [void](Set-SandboxHostStatus -Root $Root -ProcessId $row.pid -Status 'reaped')
      $row.verdict = 'reaped'
      Write-Host ("  [OK] pid gone, port {0} released (read back)" -f $row.port) -ForegroundColor Green
    }
    else {
      $row.verdict = 'failed'
      Write-Host ("  [FAIL] pidGone={0} portReleased={1} - still there" -f $chk.pidGone, $chk.portReleased) -ForegroundColor Red
    }
    $reapResults += [pscustomobject]@{ pid = $row.pid; port = $row.port; ended = $chk.ended; r = $chk }
  }
  # registry entries whose process is already gone: keep the file honest
  foreach ($row in @($rows | Where-Object { $_.verdict -eq 'stale' -and $_.storeStatus })) {
    [void](Set-SandboxHostStatus -Root $Root -ProcessId $row.pid -Status $row.storeStatus)
  }
}

# ---- output --------------------------------------------------------------
$reapable = @($rows | Where-Object { $_.verdict -eq 'reap' })
$kept = @($rows | Where-Object { $_.verdict -eq 'keep' })
$stale = @($rows | Where-Object { $_.verdict -eq 'stale' })
$failed = @($rows | Where-Object { $_.verdict -eq 'failed' })

if ($Format -eq 'json') {
  $obj = [ordered]@{
    root     = $rootN
    apply    = [bool]$Apply
    registry = Get-SandboxHostRegistryPath $Root
    counts   = [ordered]@{ total = $rows.Count; reapable = $reapable.Count; kept = $kept.Count; stale = $stale.Count; failed = $failed.Count }
    hosts    = @($rows)
  }
  Write-Output ($obj | ConvertTo-Json -Depth 6)
  if ($Apply -and $failed.Count -gt 0) { exit 1 }
  exit 0
}

if ($Format -eq 'md') {
  Write-Output "# Sandbox host TTL sweep ($(Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))"
  Write-Output ''
  Write-Output "- root: ``$rootN``"
  Write-Output "- registry: ``$(Get-SandboxHostRegistryPath $Root)``"
  Write-Output "- mode: $(if ($Apply) { '**apply**' } else { 'report only (add -Apply to reap)' })"
  Write-Output ''
  Write-Output '| verdict | pid | port | task | source | parent | established | age | reason |'
  Write-Output '|---|---|---|---|---|---|---|---|---|'
  foreach ($r in $rows) {
    Write-Output ("| {0} | {1} | {2} | {3} | {4} | {5} | {6} | {7} | {8} |" -f $r.verdict, $r.pid, $r.port, $r.taskId, $r.source,
      $(if ($r.parentAlive) { "$($r.parentPid) alive" } else { "$($r.parentPid) gone" }), $r.established,
      $(if ($r.ageMin -ge 0) { "$($r.ageMin)m" } else { '?' }), $r.reason)
  }
  if ($Apply -and $failed.Count -gt 0) { exit 1 }
  exit 0
}

Write-Host ''
Write-Host "sandbox host sweep: $rootN" -ForegroundColor Cyan
Write-Host "  registry  : $(Get-SandboxHostRegistryPath $Root)"
Write-Host "  hosts     : $($rows.Count)   reapable: $($reapable.Count)   kept: $($kept.Count)   stale: $($stale.Count)"
if ($rows.Count -eq 0) {
  Write-Host '[OK] no sandbox host is known - nothing to reap' -ForegroundColor Green
  exit 0
}
Write-Host ''
Write-Host ('{0,-9} {1,-7} {2,-6} {3,-14} {4,-11} {5,-12} {6,-6} {7}' -f 'verdict', 'pid', 'port', 'task', 'source', 'parent', 'estab', 'reason')
foreach ($r in $rows) {
  $color = switch ($r.verdict) {
    'reap' { 'Yellow' }
    'reaped' { 'Green' }
    'failed' { 'Red' }
    'keep' { 'DarkGray' }
    default { 'DarkGray' }
  }
  $parent = if ($r.parentAlive) { "$($r.parentPid) alive" } else { "$($r.parentPid) gone" }
  Write-Host ('{0,-9} {1,-7} {2,-6} {3,-14} {4,-11} {5,-12} {6,-6} {7}' -f $r.verdict, $r.pid, $r.port, $r.taskId, $r.source, $parent, $r.established, $r.reason) -ForegroundColor $color
}
Write-Host ''
if ($kept.Count -gt 0) {
  Write-Host "[keep] $($kept.Count) host(s) are NOT reaped: a live parent or a live client owns them." -ForegroundColor Cyan
}
if (-not $Apply -and $reapable.Count -gt 0) {
  Write-Host "[todo] $($reapable.Count) host(s) can be reaped: add -Apply" -ForegroundColor Yellow
}
if ($Apply) {
  $ok = @($rows | Where-Object { $_.verdict -eq 'reaped' }).Count
  Write-Host "[done] reaped $ok host(s); $($failed.Count) failed; $($kept.Count) kept" -ForegroundColor $(if ($failed.Count) { 'Red' } else { 'Green' })
}
if ($Apply -and $failed.Count -gt 0) { exit 1 }
exit 0
