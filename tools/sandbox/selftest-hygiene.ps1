#Requires -Version 5.1
<#
  selftest-hygiene.ps1  (DBOTS-155)
  Self-test for the process-hygiene toolchain: it builds its own fixtures INSIDE the sandbox root,
  runs the scripts and checks their EXIT CODES. Nothing outside E:\dsbot-work\sandbox\_selftest
  is written, and nothing is killed (no -Apply without -Fixture / -DryRun).

  What it proves
    proc-health  : a clean table exits 0, an over-threshold table exits 1, and -Apply with a
                   fixture is refused (2) so a test can never kill real processes
    safe-scan    : a normal scope exits 0, -MaxItems 1 truncates with 3, a drive root is refused (2)
    reap         : report mode exits 0 (it must not touch anything without -Apply)

  Usage: powershell -NoProfile -File tools\sandbox\selftest-hygiene.ps1
  Exit : 0 every case passed | 1 at least one failed | 2 usage
#>
[CmdletBinding()]
param(
  [string]$Root = 'E:\dsbot-work\sandbox'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'sandbox-common.ps1')

$rootReason = $null
if (-not (Test-SandboxRoot $Root ([ref]$rootReason))) {
  Write-Host "[FAIL] $rootReason" -ForegroundColor Red
  exit 2
}
$Root = Norm $Root
$work = Join-Path $Root '_selftest'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$procHealth = Join-Path $repoRoot 'scripts\proc-health.ps1'
$safeScan = Join-Path $repoRoot 'scripts\safe-scan.ps1'
$reap = Join-Path $repoRoot 'scripts\reap-sandbox-hosts.ps1'
foreach ($p in @($procHealth, $safeScan, $reap)) {
  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) {
    Write-Host "[FAIL] missing '$p' - this selftest belongs to the DBOTS-155 toolchain" -ForegroundColor Red
    exit 2
  }
}
if (-not (Test-Path -LiteralPath $work)) { New-Item -ItemType Directory -Path $work -Force | Out-Null }

# ---- fixtures ------------------------------------------------------------
# local time, no timezone suffix: the scripts parse these exactly like Win32_Process CreationDate
function Iso([int]$MinutesAgo) { (Get-Date).AddMinutes(-$MinutesAgo).ToString('s') }

function New-HostRow([int]$ProcessId, [int]$Port, [int]$MinutesAgo, [int]$ParentId = 1) {
  [pscustomobject]@{
    pid = $ProcessId; ppid = $ParentId; name = 'node.exe'; cpuSec = 120
    cmd = "`"C:\Program Files\nodejs\node.exe`" D:\LinkBots\app\runtime\dsh-runtime\node_modules\@deepseek-ai\dsh\lib\bin.js --profile linkbot --port $Port --no-open"
    created = (Iso $MinutesAgo)
  }
}

function New-Chain([int]$BaseId, [int]$MinutesAgo, [string]$Kind) {
  $pkg = if ($Kind -eq 'memory') { '@modelcontextprotocol/server-memory' } else { '@playwright/mcp' }
  $server = if ($Kind -eq 'memory') { 'C:\npx\node_modules\@modelcontextprotocol\server-memory\dist\index.js' } else { 'C:\npx\node_modules\@playwright\mcp\cli.js' }
  @(
    [pscustomobject]@{ pid = $BaseId; ppid = 1; name = 'node.exe'; cmd = "node npx -y $pkg"; created = (Iso $MinutesAgo); cpuSec = 4 }
    [pscustomobject]@{ pid = $BaseId + 1; ppid = $BaseId; name = 'cmd.exe'; cmd = "cmd.exe /c npx.CMD -y $pkg"; created = (Iso $MinutesAgo); cpuSec = 0.3 }
    [pscustomobject]@{ pid = $BaseId + 2; ppid = $BaseId + 1; name = 'node.exe'; cmd = "node $server"; created = (Iso $MinutesAgo); cpuSec = 9 }
  )
}

$launcher = [pscustomobject]@{ pid = 1; ppid = 0; name = 'explorer.exe'; cmd = 'C:\Windows\explorer.exe'; created = (Iso 2000); cpuSec = 10 }

$ok = @($launcher)
$ok += New-HostRow 5001 8525 600
$ok += New-Chain 5100 10 'memory'
$ok += New-Chain 5200 20 'playwright'
$ok += New-HostRow 5300 8641 30 5001

$bad = @($launcher)
$bad += New-HostRow 6001 8525 600
for ($i = 0; $i -lt 61; $i++) { $bad += New-Chain (7000 + $i * 10) (30 + $i) 'memory' }
for ($i = 0; $i -lt 21; $i++) { $bad += New-Chain (9000 + $i * 10) (200 + $i) 'playwright' }
$bad += New-HostRow 6500 8650 400 999999
$bad += [pscustomobject]@{ pid = 6600; ppid = 1; name = 'powershell.exe'; cmd = 'powershell -NoProfile -Command "while(1){}"'; created = (Iso 120); cpuSec = 900 }

$okFile = Join-Path $work 'fixture-ok.json'
$badFile = Join-Path $work 'fixture-bad.json'
$enc = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($okFile, ([pscustomobject]@{ processes = $ok } | ConvertTo-Json -Depth 4), $enc)
[System.IO.File]::WriteAllText($badFile, ([pscustomobject]@{ processes = $bad } | ConvertTo-Json -Depth 4), $enc)

# ---- runner --------------------------------------------------------------
$results = New-Object System.Collections.ArrayList
function Check([string]$Name, [int]$Want, [scriptblock]$Run, [string]$LogName) {
  $log = Join-Path $work $LogName
  $null = & $Run *> $log
  $code = $LASTEXITCODE
  $pass = ($code -eq $Want)
  [void]$results.Add([pscustomobject]@{ name = $Name; want = $Want; got = $code; pass = $pass; log = $log })
  $mark = if ($pass) { 'PASS' } else { 'FAIL' }
  $color = if ($pass) { 'Green' } else { 'Red' }
  Write-Host ("[{0}] {1,-52} exit {2} (want {3})" -f $mark, $Name, $code, $Want) -ForegroundColor $color
  return $code
}

Write-Host ''
Write-Host "process-hygiene selftest  (work dir: $work)" -ForegroundColor Cyan
Write-Host ''

# 1-3 proc-health judgement
Check 'proc-health: clean fixture -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $procHealth -Fixture $okFile } 'health-ok.log' | Out-Null
Check 'proc-health: over-threshold fixture -> 1' 1 { powershell -NoProfile -ExecutionPolicy Bypass -File $procHealth -Fixture $badFile } 'health-bad.log' | Out-Null
Check 'proc-health: -Apply with -Fixture refused -> 2' 2 { powershell -NoProfile -ExecutionPolicy Bypass -File $procHealth -Fixture $badFile -Apply } 'health-apply-refused.log' | Out-Null

# 4-6 safe-scan bounds
Check 'safe-scan: bounded scope -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $safeScan -Scope $work } 'scan-ok.log' | Out-Null
Check 'safe-scan: -MaxItems 1 truncates -> 3' 3 { powershell -NoProfile -ExecutionPolicy Bypass -File $safeScan -Scope $work -MaxItems 1 } 'scan-truncated.log' | Out-Null
Check 'safe-scan: drive root refused -> 2' 2 { powershell -NoProfile -ExecutionPolicy Bypass -File $safeScan -Scope 'E:\' } 'scan-root-refused.log' | Out-Null

# 7 reaper report must not act
Check 'reap-sandbox-hosts: report only -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $reap } 'reap-report.log' | Out-Null

# ---- summary -------------------------------------------------------------
$failed = @($results | Where-Object { -not $_.pass })
Write-Host ''
if ($failed.Count -eq 0) {
  Write-Host ("[OK] {0}/{0} cases passed. Logs: {1}" -f $results.Count, $work) -ForegroundColor Green
  exit 0
}
Write-Host ("[FAIL] {0} of {1} cases failed:" -f $failed.Count, $results.Count) -ForegroundColor Red
foreach ($f in $failed) { Write-Host ("  {0}: exit {1}, want {2} - see {3}" -f $f.name, $f.got, $f.want, $f.log) -ForegroundColor Red }
exit 1
