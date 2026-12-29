#Requires -Version 5.1
<#
  selftest-hygiene.ps1  (DBOTS-155)
  Self-test for the process-hygiene toolchain. It builds its own fixtures INSIDE the sandbox root,
  runs the scripts and checks their EXIT CODES (and, for a host, its log and pid). Nothing outside
  E:\dsbot-work\sandbox\_selftest is written. The only processes it starts are its own fake hosts,
  and it stops them again before it returns.

  What it proves
    proc-health  : a clean table exits 0, an over-threshold table exits 1, -Apply with a fixture is
                   refused (2), and a failing collector makes the result exit 4 (not 0)
    safe-scan    : a normal scope exits 0, -MaxItems 1 truncates with 3, a drive root is refused (2)
    reap         : report mode exits 0 (it must not touch anything without -Apply)
    host TTL     : start-sandbox-host registers a host; the host's LOG KEEPS GROWING after the
                   starting script exited (that is the piped-stdout bug this caught in review);
                   -Mode end exits 1 while the host lives, -Kill + -Mode end exit 0;
                   port 7878 is refused; cleanup-sandbox refuses to delete while a host is up

  Usage: powershell -NoProfile -File tools\sandbox\selftest-hygiene.ps1
  Exit : 0 every case passed | 1 at least one failed | 2 usage / missing tool
#>
[CmdletBinding()]
param(
  [string]$Root = 'E:\dsbot-work\sandbox'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'sandbox-common.ps1')
. (Join-Path $PSScriptRoot 'sandbox-hosts.ps1')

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
$newSandbox = Join-Path $PSScriptRoot 'new-sandbox.ps1'
$startHost = Join-Path $PSScriptRoot 'start-sandbox-host.ps1'
$cleanupSandbox = Join-Path $PSScriptRoot 'cleanup-sandbox.ps1'
$fakeHost = Join-Path $PSScriptRoot 'selftest-fake-host.cjs'
foreach ($p in @($procHealth, $safeScan, $reap, $newSandbox, $startHost, $cleanupSandbox, $fakeHost)) {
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
  Write-Host ("[{0}] {1,-56} exit {2} (want {3})" -f $mark, $Name, $code, $Want) -ForegroundColor $color
  return $code
}
function Assert([string]$Name, [bool]$Condition, [string]$Detail = '') {
  [void]$results.Add([pscustomobject]@{ name = $Name; want = 'true'; got = "$Condition"; pass = $Condition; log = $Detail })
  $mark = if ($Condition) { 'PASS' } else { 'FAIL' }
  $color = if ($Condition) { 'Green' } else { 'Red' }
  Write-Host ("[{0}] {1,-56} {2}" -f $mark, $Name, $Detail) -ForegroundColor $color
}

function Get-FreePort([int]$From = 8800, [int]$To = 8899) {
  foreach ($p in $From..$To) {
    if (-not (Get-PortState $p).listening) { return $p }
  }
  throw "no free port in $From..$To"
}

Write-Host ''
Write-Host "process-hygiene selftest  (work dir: $work)" -ForegroundColor Cyan
Write-Host ''

# ---- 1-3 proc-health judgement ------------------------------------------
Check 'proc-health: clean fixture -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $procHealth -Fixture $okFile } 'health-ok.log' | Out-Null
Check 'proc-health: over-threshold fixture -> 1' 1 { powershell -NoProfile -ExecutionPolicy Bypass -File $procHealth -Fixture $badFile } 'health-bad.log' | Out-Null
Check 'proc-health: -Apply with -Fixture refused -> 2' 2 { powershell -NoProfile -ExecutionPolicy Bypass -File $procHealth -Fixture $badFile -Apply } 'health-apply-refused.log' | Out-Null

# 4: a failing collector must not read as healthy (exit 4, never 0)
Check 'proc-health: failed collector -> 4 (incomplete)' 4 {
  powershell -NoProfile -ExecutionPolicy Bypass -File $procHealth -Fixture $okFile -InjectCollectorError 'tcp table'
} 'health-collector-error.log' | Out-Null

# ---- 5-7 safe-scan bounds ------------------------------------------------
Check 'safe-scan: bounded scope -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $safeScan -Scope $work } 'scan-ok.log' | Out-Null
Check 'safe-scan: -MaxItems 1 truncates -> 3' 3 { powershell -NoProfile -ExecutionPolicy Bypass -File $safeScan -Scope $work -MaxItems 1 } 'scan-truncated.log' | Out-Null
Check 'safe-scan: drive root refused -> 2' 2 { powershell -NoProfile -ExecutionPolicy Bypass -File $safeScan -Scope 'E:\' } 'scan-root-refused.log' | Out-Null

# ---- 8 reaper report must not act ---------------------------------------
Check 'reap-sandbox-hosts: report only -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $reap } 'reap-report.log' | Out-Null

# ---- 9-13 sandbox host lifecycle ---------------------------------------
$hostTask = 'selftest-hygiene-host'
$port = Get-FreePort
$logOut = $null
$null = & powershell -NoProfile -ExecutionPolicy Bypass -File $newSandbox $hostTask -NoBaseline -NoDeep -NoNodeGuard *> (Join-Path $work 'host-new-sandbox.log')
Assert 'new-sandbox: bare sandbox created' (Test-Path -LiteralPath (Join-Path $Root $hostTask)) "root=$Root\$hostTask"

$hostArgs = "`"$fakeHost`" $port selftest 2"
$null = & powershell -NoProfile -ExecutionPolicy Bypass -File $startHost $hostTask -Port $port -Command 'node' -Arguments $hostArgs *> (Join-Path $work 'host-start.log')
$startCode = $LASTEXITCODE
Assert 'start-sandbox-host: host started (exit 0)' ($startCode -eq 0) "exit=$startCode, port=$port"

$rec = @(Get-SandboxHostRecords $Root | Where-Object { ([string]$_.taskId) -ieq $hostTask })
Assert 'registry: host recorded with pid/port/sandbox/startedAt' (($rec.Count -eq 1) -and ([int]$rec[0].port -eq $port) -and ([string]$rec[0].sandbox) -and ([string]$rec[0].startedAt)) $(if ($rec.Count) { "pid=$($rec[0].pid) port=$($rec[0].port) startedAt=$($rec[0].startedAt)" } else { 'no record' })
$hostPid = if ($rec.Count) { [int]$rec[0].pid } else { 0 }
$logOut = Join-Path $Root "$hostTask\work\host-$port.out.log"

# the captured bug: the host's log must keep growing AFTER the starting script exited
Start-Sleep -Seconds 6
$size1 = if (Test-Path -LiteralPath $logOut) { (Get-Item -LiteralPath $logOut).Length } else { 0 }
Start-Sleep -Seconds 8
$size2 = if (Test-Path -LiteralPath $logOut) { (Get-Item -LiteralPath $logOut).Length } else { 0 }
$stillAlive = [bool](Get-Process -Id $hostPid -ErrorAction SilentlyContinue)
Assert 'host: log grows after the starter exited (no dead pipe)' ($size2 -gt $size1 -and $stillAlive) "log $size1 -> $size2 bytes, alive=$stillAlive"

Check 'new-sandbox -Mode end while the host lives -> 1' 1 { powershell -NoProfile -ExecutionPolicy Bypass -File $newSandbox $hostTask -Mode end } 'host-mode-end-alive.log' | Out-Null
Check 'start-sandbox-host -Kill -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $startHost $hostTask -Port $port -Kill } 'host-kill.log' | Out-Null
Check 'new-sandbox -Mode end after the kill -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $newSandbox $hostTask -Mode end } 'host-mode-end-dead.log' | Out-Null

# port 7878 is the main host's mobile entry: a sandbox host may never take it
Check 'start-sandbox-host: port 7878 refused -> 1' 1 { powershell -NoProfile -ExecutionPolicy Bypass -File $startHost $hostTask -Port 7878 -Command 'node' -Arguments '-e 0' } 'host-7878-refused.log' | Out-Null

Check 'cleanup-sandbox: sandbox removed -> 0' 0 { powershell -NoProfile -ExecutionPolicy Bypass -File $cleanupSandbox -TaskId $hostTask -Root $Root } 'host-cleanup.log' | Out-Null
Assert 'cleanup-sandbox: directory gone' (-not (Test-Path -LiteralPath (Join-Path $Root $hostTask))) (Join-Path $Root $hostTask)

# ---- summary -------------------------------------------------------------
$failed = @($results | Where-Object { -not $_.pass })
Write-Host ''
if ($failed.Count -eq 0) {
  Write-Host ("[OK] {0}/{0} cases passed. Logs: {1}" -f $results.Count, $work) -ForegroundColor Green
  exit 0
}
Write-Host ("[FAIL] {0} of {1} cases failed:" -f $failed.Count, $results.Count) -ForegroundColor Red
foreach ($f in $failed) { Write-Host ("  {0}: got {1}, want {2} - see {3}" -f $f.name, $f.got, $f.want, $f.log) -ForegroundColor Red }
exit 1
