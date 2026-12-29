#Requires -Version 5.1
<#
  start-sandbox-host.ps1  (DBOTS-155)
  Purpose : start a DSH host INSIDE a sandbox, register it, and refuse all the ways this used
            to leak. A leaked host keeps its port, keeps the sandbox locked and keeps burning
            CPU after the test said "done"; the next attempt then fails because the port - or
            the mobile port 7878 - is still taken.

  What it guarantees
    1. The sandbox exists (run new-sandbox.ps1 first) and the host runs with the sandbox env.
    2. The port is free before the start; a host that does not come up in -WaitSec is killed.
    3. Port 7878 (mobile) is refused outright: it belongs to the MAIN host. If 7878 is already
       held by a sandbox host / non-main host, the start is refused with the owner named -
       reap that host first (scripts\reap-sandbox-hosts.ps1).
    4. The host is registered (pid / port / sandbox / task / start time) in <Root>\_hosts.json.
    5. Nothing is left behind on failure: the child tree is stopped and reported.

  Ending it
    powershell -NoProfile -File new-sandbox.ps1 -TaskId <id> -Mode end     # proves pid+port gone
    powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1 -Apply      # TTL sweep

  Examples
    powershell -NoProfile -File start-sandbox-host.ps1 t5eub1ne3v1 -Port 8650
    powershell -NoProfile -File start-sandbox-host.ps1 t5eub1ne3v1 -Port 8650 -Kill   # stop it
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$TaskId,
  [Parameter(Mandatory = $true)][int]$Port,
  [string]$Root = 'E:\dsbot-work\sandbox',
  [string]$Profile = 'linkbot',
  [string]$DshBin = 'D:\LinkBots\app\runtime\dsh-runtime\node_modules\@deepseek-ai\dsh\lib\bin.js',
  [string]$NodeExe = 'D:\LinkBots\app\runtime\primary-runtime\dependencies\node\bin\node.exe',
  [string]$Command,
  [string]$Arguments,
  [int]$WaitSec = 90,
  [switch]$Kill,
  [switch]$NoRegister
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'sandbox-common.ps1')
. (Join-Path $PSScriptRoot 'sandbox-hosts.ps1')

function Fail([string]$msg) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit 1
}

$rootReason = $null
if (-not (Test-SandboxRoot $Root ([ref]$rootReason))) { Fail $rootReason }
$Root = Norm $Root
$norm = Get-NormalizedTaskId $TaskId
if (-not $norm.id) { Fail $norm.error }
$id = $norm.id
$base = Join-Path $Root $id

if ($Port -eq (Get-SandboxMobilePort)) {
  Fail "refused: port $Port is the MAIN host's mobile port (7878). A sandbox host must use its own port."
}

# ---- -Kill: stop the registered host of this task (with read-back) --------
if ($Kill) {
  $records = @(Get-SandboxHostRecords $Root | Where-Object { ([string]$_.taskId) -ieq $id -and ([int]$_.port) -eq $Port })
  if ($records.Count -eq 0) {
    $ps = Get-PortState $Port
    if (-not $ps.listening) {
      Write-Host "[OK] nothing to kill: no record for '$id' on port $Port and the port is free" -ForegroundColor Green
      exit 0
    }
    Fail "port $Port listens (pid $(@($ps.listenPids) -join ',')) but no registry record names it - use scripts\reap-sandbox-hosts.ps1 -Apply"
  }
  $r = $records[0]
  # Never kill on a registry row alone (review finding A): the pid may have been reused, or the row
  # may point at a process this sandbox never started. Prove identity first; refuse loudly otherwise.
  $snapshot = @(Get-ProcessSnapshot)
  $proc = $snapshot | Where-Object { $_.pid -eq [int]$r.pid } | Select-Object -First 1
  if ($proc) {
    if ($r.startedAt -and $proc.created) {
      $drift = [math]::Abs((([datetime]$proc.created) - ([datetime]$r.startedAt)).TotalSeconds)
      if ($drift -gt 2) {
        Fail ("refused: pid {0} now belongs to a different process (created {1}, registered {2}) - not killing it; mark the row stale instead" -f
          $r.pid, ([datetime]$proc.created).ToString('s'), ([datetime]$r.startedAt).ToString('s'))
      }
    }
    if ($r.command -and $proc.cmd) {
      $recorded = ([string]$r.command -split '\s+' | Where-Object { $_ -match '\.(exe|js|cjs|mjs)$' } | Select-Object -First 1)
      if ($recorded -and ($proc.cmd -notmatch [regex]::Escape($recorded))) {
        Fail ("refused: pid {0} command line does not match the registry row ({1}) - not killing it" -f $r.pid, $recorded)
      }
    }
  }
  Write-Host "[kill] pid $($r.pid) port $($r.port) task $id"
  $res = Stop-SandboxHostTree -ProcessId ([int]$r.pid)
  foreach ($s in $res.stopped) { Write-Host "  stopped pid $($s.pid) $($s.name)" -ForegroundColor Yellow }
  foreach ($f in $res.failed) { Write-Host "  could not stop $f" -ForegroundColor DarkYellow }
  $chk = Test-HostEnded -ProcessId ([int]$r.pid) -Port ([int]$r.port) -TimeoutSec 15
  if (-not $chk.ended) {
    Fail ("read-back failed: pidGone={0} portReleased={1} - the host is still there, do not report done" -f $chk.pidGone, $chk.portReleased)
  }
  [void](Set-SandboxHostStatus -Root $Root -ProcessId ([int]$r.pid) -Status 'ended')
  Write-Host "[OK] pid $($r.pid) gone and port $($r.port) released (read back)" -ForegroundColor Green
  exit 0
}

# ---- preconditions -------------------------------------------------------
if (-not (Test-Path -LiteralPath $base -PathType Container)) {
  Fail "sandbox '$base' does not exist - run new-sandbox.ps1 '$id' first"
}
$envFile = Join-Path $base 'env.ps1'
if (-not (Test-Path -LiteralPath $envFile -PathType Leaf)) {
  Fail "sandbox '$base' has no env.ps1 - re-run new-sandbox.ps1 '$id'"
}

$portState = Get-PortState $Port
if ($portState.listening) {
  Fail "refused: port $Port already listens (pid $(@($portState.listenPids) -join ',')) - pick another port or reap the old host"
}

$live = @(Get-SandboxHostRecords $Root | Where-Object {
    ([string]$_.taskId) -ieq $id -and ([string]$_.status) -ne 'ended' -and (Test-PidAlive ([int]$_.pid))
  })
if ($live.Count -gt 0) {
  Fail ("refused: sandbox '{0}' already has {1} live host(s) (pid {2}) - stop it first: start-sandbox-host.ps1 {0} -Port {3} -Kill" -f
    $id, $live.Count, (@($live | ForEach-Object { $_.pid }) -join ','), ([int]$live[0].port))
}

$snap = @()
try { $snap = Get-ProcessSnapshot } catch { $snap = @() }
$rule = Test-MobilePortRule -SandboxPort $Port -Snapshot $snap
if (-not $rule.ok) { Fail $rule.message }
Write-Host "[port] $($rule.message)" -ForegroundColor Green

# ---- build the child -----------------------------------------------------
# PS 5.1 runs on .NET Framework: ProcessStartInfo.ArgumentList does not exist there, so the
# command line is built as one quoted string (Quote-Arg).
function Quote-Arg([string]$a) {
  if ($a -match '[\s"]') { return '"' + ($a -replace '"', '\"') + '"' }
  return $a
}

$exe = ''
$argList = @()
$argString = ''
if ($Command) {
  $exe = $Command
  if ($Arguments) { $argString = $Arguments }
}
else {
  if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) { Fail "node.exe not found: $NodeExe (pass -NodeExe)" }
  if (-not (Test-Path -LiteralPath $DshBin -PathType Leaf)) { Fail "dsh bin not found: $DshBin (pass -DshBin)" }
  $exe = $NodeExe
  $argList = @($DshBin, '--profile', $Profile, '--port', "$Port", '--no-open')
  $argString = ($argList | ForEach-Object { Quote-Arg $_ }) -join ' '
}

# sandbox env for the child, taken from the generated env.ps1 (one source of truth).
# It is applied to THIS process because the launch path below goes through cmd (ShellExecute ->
# cmd -> start /b), which passes the environment down; a process started through ShellExecute
# cannot take an environment block from us directly.
$childEnv = @{}
foreach ($line in Get-Content -LiteralPath $envFile -Encoding UTF8) {
  if ($line -match "^\`$env:([A-Za-z_][A-Za-z0-9_]*) = '(.*)'$") {
    $childEnv[$matches[1]] = $matches[2] -replace "''", "'"
  }
}
if (-not $childEnv.ContainsKey('DSH_HOME')) { Fail "env.ps1 has no DSH_HOME - refusing to start a host that could use the real home" }
if (-not $childEnv['DSH_HOME'].StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)) {
  Fail "refused: env.ps1 DSH_HOME '$($childEnv['DSH_HOME'])' is not inside '$base'"
}
foreach ($k in $childEnv.Keys) { Set-Item -Path "env:$k" -Value ([string]$childEnv[$k]) }

$logDir = Join-Path $base 'work'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$stdoutLog = Join-Path $logDir "host-$Port.out.log"
$stderrLog = Join-Path $logDir "host-$Port.err.log"

# ---- start the host so that NOTHING of this process is inherited ----------
# DBOTS-155 review finding #1: writing the log to a file is not enough. With
# Start-Process -RedirectStandardOutput the host still inherited THIS script's stdout handle, so a
# caller that ran `powershell -File start-sandbox-host.ps1 *> log` never got its redirect closed and
# waited for the host to die (measured: no return after 20 s, empty log). So:
#   * ShellExecute (WScript.Shell.Run) creates the process and inherits nothing from us;
#   - cmd opens the log files and `start /b` makes cmd exit at once - the host's parent is gone
#     (that is the TTL rule "parent gone") and the log keeps growing inside the host itself;
#   - the host pid is resolved from the listening port, with the identity checks below.
if (Test-Path -LiteralPath $stdoutLog) { Remove-Item -LiteralPath $stdoutLog -Force -ErrorAction SilentlyContinue }
if (Test-Path -LiteralPath $stderrLog) { Remove-Item -LiteralPath $stderrLog -Force -ErrorAction SilentlyContinue }

# Identity of the host we are about to own (review finding A: matching only the exe FILE NAME let a
# stranger that happened to hold the port be registered as our host - and -Kill would then stop
# somebody else's tree). Three independent signals must agree:
#   1. the listener was created AFTER this launch (a pre-existing stranger cannot pass),
#   2. its executable path is ours (full path, or at least the same file name as a last resort),
#   3. its command line mentions the port, and it is not a process we know to be protected.
$launchAt = (Get-Date).AddSeconds(-2)
$exeFull = $exe
if ($exeFull -notmatch '[\\/]') {
  $resolved = Get-Command $exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($resolved -and $resolved.Source) { $exeFull = $resolved.Source }
}
$exeName = [System.IO.Path]::GetFileName($exeFull)
$portToken = [string]$Port
# The one signal a stranger cannot fake by accident: we know the EXACT argument string we launched,
# and the host's command line is that string verbatim. Comparing it (whitespace-normalised) rejects
# any other process that merely happens to listen on the port (review finding A).
$expectedCmd = ($argString -replace '\s+', ' ').Trim().ToLowerInvariant()

function Test-HostIdentity($row) {
  if (-not $row) { return 'not found' }
  if ($row.created -and ([datetime]$row.created) -lt $launchAt) {
    return "created before this launch ($(([datetime]$row.created).ToString('s'))) - a stranger holds port $Port"
  }
  $blob = "$($row.exe) $($row.cmd)"
  $pathOk = $blob -like "*$exeFull*"
  $nameOk = $row.name -ieq $exeName
  if (-not ($pathOk -or $nameOk)) { return "executable is not the one we started ($($row.name) / $($row.exe))" }
  $actualCmd = (([string]$row.cmd) -replace '\s+', ' ').Trim().ToLowerInvariant()
  # Win32_Process.CommandLine starts with argv[0] (the exe), so our arguments are its TAIL
  if ($expectedCmd -and -not ($actualCmd -eq $expectedCmd -or $actualCmd.EndsWith(' ' + $expectedCmd))) {
    $shown = if ($actualCmd.Length -gt 100) { $actualCmd.Substring(0, 100) + '...' } else { $actualCmd }
    return "command line is not the one we launched ('$shown') - refusing to claim it"
  }
  if ($row.name -ieq 'LinkBots.exe') { return 'LinkBots.exe is never a sandbox host' }
  return $null
}

$inner = 'cmd.exe /d /c start "dsh-sandbox-host" /b ' + (Quote-Arg $exe) + ' ' + $argString +
  ' >> ' + (Quote-Arg $stdoutLog) + ' 2>> ' + (Quote-Arg $stderrLog)
$shell = New-Object -ComObject WScript.Shell
try { $null = $shell.Run($inner, 0, $false) }
catch { Fail "could not start the host: $($_.Exception.Message)" }
finally { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell) }

Write-Host "[start] $exe $argString  (log: $stdoutLog)" -ForegroundColor Cyan

# ---- wait for the port, prove the owner ---------------------------------
$deadline = (Get-Date).AddSeconds($WaitSec)
$up = $false
$childPid = 0
$lastReason = 'the port never listened'
while ((Get-Date) -lt $deadline) {
  $ps = Get-PortState $Port
  if ($ps.listening -and @($ps.listenPids).Count -gt 0) {
    $snapshot = @(Get-ProcessSnapshot)
    $owners = New-Object System.Collections.ArrayList
    foreach ($ownerPid in @($ps.listenPids)) {
      $row = $snapshot | Where-Object { $_.pid -eq [int]$ownerPid } | Select-Object -First 1
      if ($row) { [void]$owners.Add($row) }
    }
    $owners = $owners.ToArray()
    if ($owners.Count -eq 1) {
      $why = Test-HostIdentity $owners[0]
      if (-not $why) {
        $childPid = [int]$owners[0].pid
        $up = $true
        break
      }
      $lastReason = $why
    }
    else {
      $lastReason = "$(@($ps.listenPids).Count) processes listen on port $Port - ambiguous, refusing to guess"
    }
  }
  Start-Sleep -Milliseconds 500
}

if (-not $up) {
  $tail = @()
  if (Test-Path -LiteralPath $stdoutLog) { $tail += @(Get-Content -LiteralPath $stdoutLog -ErrorAction SilentlyContinue | Select-Object -Last 8) }
  if (Test-Path -LiteralPath $stderrLog) { $tail += @(Get-Content -LiteralPath $stderrLog -ErrorAction SilentlyContinue | Select-Object -Last 8) }
  Write-Host "[FAIL] could not prove that OUR host owns port $Port within $WaitSec s: $lastReason" -ForegroundColor Red
  foreach ($t in $tail) { Write-Host "   $t" -ForegroundColor DarkGray }
  # Clean up only a listener that passes the SAME identity test - never a stranger (review finding A).
  $ps = Get-PortState $Port
  if ($ps.listening) {
    $snapshot = @(Get-ProcessSnapshot)
    foreach ($cand in @($ps.listenPids)) {
      $row = $snapshot | Where-Object { $_.pid -eq [int]$cand } | Select-Object -First 1
      if ($row -and -not (Test-HostIdentity $row)) {
        Write-Host "  [stop] cleaning up our own failed host pid $($row.pid)" -ForegroundColor Yellow
        try { $null = Stop-SandboxHostTree -ProcessId ([int]$row.pid) } catch { }
      }
    }
  }
  Write-Host "  nothing was registered; if the port was taken by a stranger, pick another port" -ForegroundColor Yellow
  exit 1
}

Write-Host "[up  ] pid $childPid listens on $Port (read back from the socket, identity checked)" -ForegroundColor Green
# ---- register ------------------------------------------------------------
if (-not $NoRegister) {
  $regPath = Register-SandboxHost -TaskId $id -ProcessId $childPid -Port $Port -SandboxPath $base -Root $Root -Command ("$exe $argString")
  Write-Host "[reg ] $regPath" -ForegroundColor DarkGray
}
Write-Host ''
Write-Host "started: pid $childPid  port $Port  task $id" -ForegroundColor Green
Write-Host "end it : powershell -NoProfile -File '$(Join-Path $PSScriptRoot 'new-sandbox.ps1')' -TaskId $id -Root '$Root' -Mode end"
Write-Host "or     : powershell -NoProfile -File '$PSCommandPath' -TaskId $id -Port $Port -Kill"
exit 0
