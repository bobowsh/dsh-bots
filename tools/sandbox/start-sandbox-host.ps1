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

# sandbox env for the child, taken from the generated env.ps1 (one source of truth)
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

$logDir = Join-Path $base 'work'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$stdoutLog = Join-Path $logDir "host-$Port.out.log"
$stderrLog = Join-Path $logDir "host-$Port.err.log"

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.Arguments = $argString
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$psi.WorkingDirectory = $logDir
foreach ($k in $childEnv.Keys) { $psi.EnvironmentVariables[$k] = [string]$childEnv[$k] }

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
$outLines = New-Object System.Collections.ArrayList
$errLines = New-Object System.Collections.ArrayList
# async log writers keep the host from blocking on a full pipe; handlers must be attached
# BEFORE the async reads start, otherwise the first lines are lost
$evtOut = { param($s, $e) if ($e.Data) { [void]$outLines.Add($e.Data); Add-Content -LiteralPath $stdoutLog -Value $e.Data -Encoding UTF8 } }
$evtErr = { param($s, $e) if ($e.Data) { [void]$errLines.Add($e.Data); Add-Content -LiteralPath $stderrLog -Value $e.Data -Encoding UTF8 } }
$proc.add_OutputDataReceived($evtOut)
$proc.add_ErrorDataReceived($evtErr)
$null = $proc.Start()
$proc.BeginOutputReadLine()
$proc.BeginErrorReadLine()

$childPid = $proc.Id
Write-Host "[start] pid $childPid : $exe $argString" -ForegroundColor Cyan

# ---- wait for the port, prove the owner ---------------------------------
$deadline = (Get-Date).AddSeconds($WaitSec)
$up = $false
while ((Get-Date) -lt $deadline) {
  if ($proc.HasExited) { break }
  $ps = Get-PortState $Port
  if ($ps.listening -and (@($ps.listenPids) -contains $childPid)) { $up = $true; break }
  Start-Sleep -Milliseconds 500
}

if (-not $up) {
  $tail = @()
  if (Test-Path -LiteralPath $stdoutLog) { $tail += @(Get-Content -LiteralPath $stdoutLog -ErrorAction SilentlyContinue | Select-Object -Last 8) }
  if (Test-Path -LiteralPath $stderrLog) { $tail += @(Get-Content -LiteralPath $stderrLog -ErrorAction SilentlyContinue | Select-Object -Last 8) }
  Write-Host "[FAIL] the host did not listen on port $Port within $WaitSec s (exited=$($proc.HasExited))" -ForegroundColor Red
  foreach ($t in $tail) { Write-Host "   $t" -ForegroundColor DarkGray }
  try { $null = Stop-SandboxHostTree -ProcessId $childPid } catch { }
  exit 1
}

Write-Host "[up  ] pid $childPid listens on $Port (read back)" -ForegroundColor Green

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
