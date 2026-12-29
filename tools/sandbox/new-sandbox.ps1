#Requires -Version 5.1
<#
  new-sandbox.ps1  (DBOTS-138, reworked by DBOTS-147)
  Purpose : create the ONE fixed test sandbox for a task, print env settings, PROVE which
            of the "home" values really follow the sandbox, and (optionally) arm a Node-level
            write interceptor for the real user home.
  Root    : E:\dsbot-work\sandbox\<TaskId>\      (hard-coded convention)
            -Root may only point at E:\dsbot-work\sandbox or a directory below it: the drive
            root, D:\Users\bobowsh, D:\LinkBots and every repository folder are refused
            (exit 1, nothing created) - the same rule decides where cleanup may delete.
  Layout  : <root>\home            -> DSH_HOME
            <root>\userprofile     -> HOME, USERPROFILE
            <root>\appdata\roaming -> APPDATA
            <root>\appdata\local   -> LOCALAPPDATA
            <root>\temp            -> TEMP, TMP
            <root>\work            -> recommended cwd for test scripts
  Rules   : idempotent (existing dirs are reused, never deleted);
            every target must start with the sandbox root, and must not be
            inside D:\Users\bobowsh (or any other forbidden root), else exit 1.

  DBOTS-147 changes
    1. TaskId is normalized instead of rejected: separators / illegal characters become '-',
       so a second verification round can use 'tgu524g5c-rerun2' (or -Round 2) instead of
       failing with "[FAIL] invalid TaskId".
    2. After the env is applied, a CHILD process probes $HOME, $env:USERPROFILE,
       [Environment]::GetFolderPath(...) and [IO.Path]::GetTempPath(), and every value that is
       still the real user home is reported as a loud WARN: the sandbox does not redirect the
       Known Folder API, so "%USERPROFILE%/home/~" hygiene alone cannot protect the real home.
    3. A Node-level write guard (sandbox-home-guard.cjs via NODE_OPTIONS --require) is armed by
       default; node-driven tests that try to write the real home throw SANDBOX_GUARD instead of
       writing. When it is switched off the run prints "NOT PROTECTED - needs manual confirmation".
    4. The -Mode begin baseline of assert-no-home-writes.ps1 is taken automatically.
    5. The printed cleanup command is cleanup-sandbox.ps1 (close holders -> retry -> report residue).

  DBOTS-155 changes (process hygiene)
    6. -Mode end: closing read-back. For every host the registry knows for this task it proves
       the pid is gone AND the port no longer listens, marks the entry ended and exits 1 while
       anything is still there. "Stop-Process was called" is not an ending; this is.
    7. -HostPid / -HostPort: register a host started for this sandbox (pid / port / sandbox
       path / task id / start time) in <Root>\_hosts.json, so scripts\reap-sandbox-hosts.ps1
       can find it later. Before registering, the mobile port rule is enforced: port 7878
       belongs to the MAIN host only, and a start is refused while a sandbox (or any
       non-main) host holds it.

  Examples:
    powershell -NoProfile -File new-sandbox.ps1 tgu524g5c
    powershell -NoProfile -File new-sandbox.ps1 tgu524g5c -Round 2      # -> tgu524g5c-rerun2
    powershell -NoProfile -File new-sandbox.ps1 tgu524g5c -Format json
    . E:\dsbot-work\sandbox\tgu524g5c\env.ps1      # apply the env (dot-source)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$TaskId,
  [string]$Root = 'E:\dsbot-work\sandbox',
  [ValidateSet('powershell', 'cmd', 'json')][string]$Format = 'powershell',
  [switch]$NoEnvFile,
  [int]$Round = 0,
  [switch]$NoBaseline,
  [switch]$NoNodeGuard,
  [switch]$NoDeep,
  [int]$DeepTimeBudgetSec = 300,
  [string]$GuardTools,
  [ValidateSet('begin', 'end')][string]$Mode = 'begin',
  [int]$HostPid = 0,
  [int]$HostPort = 0,
  [int]$EndTimeoutSec = 5
)

$ErrorActionPreference = 'Stop'

# ---- shared constants / helpers (DBOTS-147) -------------------------------
. (Join-Path $PSScriptRoot 'sandbox-common.ps1')
. (Join-Path $PSScriptRoot 'sandbox-hosts.ps1')

# ---- forbidden destinations (never a sandbox member) ----------------------
$FORBIDDEN = Get-SandboxForbiddenRoots
# roots the Node write interceptor refuses to write (see sandbox-home-guard.cjs)
$GUARD_DENY = $FORBIDDEN -join ';'

function Fail([string]$msg) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit 1
}

function Assert-SandboxPath([string]$p, [string]$sandboxBase) {
  $full = Norm $p
  foreach ($f in $FORBIDDEN) {
    $fn = Norm $f
    if ($full -ieq $fn -or $full.StartsWith($fn + '\', [StringComparison]::OrdinalIgnoreCase)) {
      Fail "refused target '$full': inside forbidden root '$fn' (never write there)"
    }
  }
  $bn = Norm $sandboxBase
  if (-not $full.StartsWith($bn + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Fail "refused target '$full': does not start with sandbox root '$bn'"
  }
  return $full
}

# ---- task id normalization (DBOTS-147 #3) --------------------------------
# One shared helper: the folder name and the baseline name must be the same string, otherwise
# cleanup and -Mode end look for a baseline that this run never wrote.
$rawId = $TaskId
$norm = Get-NormalizedTaskId $TaskId $Round
if (-not $norm.id) { Fail $norm.error }
$id = $norm.id
if ($norm.changed) { Write-Host "[norm] TaskId '$rawId' -> '$id'" -ForegroundColor Cyan }

# ---- the only place a sandbox may live (DBOTS-147 review finding) --------
$rootReason = $null
if (-not (Test-SandboxRoot $Root ([ref]$rootReason))) { Fail $rootReason }
$Root = Norm $Root
$base = Join-Path $Root $id

# ---- -Mode end: prove the sandbox hosts are gone (DBOTS-155) -------------
if ($Mode -eq 'end') {
  $records = @(Get-SandboxHostRecords $Root | Where-Object {
      ([string]$_.taskId) -ieq $id -and ([string]$_.status) -ne 'ended'
    })
  Write-Host "[end ] sandbox '$id': $($records.Count) host record(s) to verify in $(Get-SandboxHostRegistryPath $Root)"
  if ($records.Count -eq 0) {
    Write-Host '[OK] no live sandbox host is registered for this task - nothing is left running' -ForegroundColor Green
    exit 0
  }
  $bad = 0
  foreach ($r in $records) {
    $chk = Test-HostEnded -ProcessId ([int]$r.pid) -Port ([int]$r.port) -TimeoutSec $EndTimeoutSec
    if ($chk.ended) {
      Write-Host ("  [OK] pid {0} port {1}: process gone, port released" -f $r.pid, $r.port) -ForegroundColor Green
      [void](Set-SandboxHostStatus -Root $Root -ProcessId ([int]$r.pid) -Status 'ended')
      continue
    }
    $bad++
    $still = @()
    if (-not $chk.pidGone) { $still += "process $($r.pid) is STILL ALIVE" }
    if (-not $chk.portReleased) { $still += "port $($r.port) still listens or has a connection" }
    Write-Host ("  [FAIL] pid {0} port {1}: {2}" -f $r.pid, $r.port, ($still -join '; ')) -ForegroundColor Red
  }
  if ($bad -gt 0) {
    Write-Host "[FAIL] $bad host(s) of sandbox '$id' are still running - do not report the task done" -ForegroundColor Red
    Write-Host "       stop them: powershell -NoProfile -File '$PSScriptRoot\cleanup-sandbox.ps1' -TaskId '$id' -Root '$Root'" -ForegroundColor Yellow
    Write-Host "       or:         powershell -NoProfile -File '$(Split-Path -Parent (Split-Path -Parent $PSScriptRoot))\scripts\reap-sandbox-hosts.ps1' -TaskId '$id' -Apply" -ForegroundColor Yellow
    exit 1
  }
  Write-Host "[OK] sandbox '$id' ended: every registered host is gone and its port released" -ForegroundColor Green
  exit 0
}

# ---- path plan -----------------------------------------------------------
$plan = [ordered]@{
  base         = $base
  home         = (Join-Path $base 'home')
  userprofile  = (Join-Path $base 'userprofile')
  appdataRoam  = (Join-Path $base 'appdata\roaming')
  appdataLocal = (Join-Path $base 'appdata\local')
  temp         = (Join-Path $base 'temp')
  work         = (Join-Path $base 'work')
}

$checked = [ordered]@{}
foreach ($k in $plan.Keys) {
  # 'base' itself is asserted against the sandbox root; members against 'base'
  $anchor = if ($k -eq 'base') { $Root } else { $base }
  $checked[$k] = Assert-SandboxPath $plan[$k] $anchor
}

# roots the Node write interceptor refuses to write (see sandbox-home-guard.cjs)
$guardTools = if ($GuardTools) { Norm $GuardTools } else { Norm (Split-Path -Parent $MyInvocation.MyCommand.Path) }
$guardModule = Join-Path $guardTools 'sandbox-home-guard.cjs'
$guardLog = Join-Path $checked.work 'home-writes.log'
$guardOn = (-not $NoNodeGuard) -and (Test-Path -LiteralPath $guardModule -PathType Leaf)
if ((-not $NoNodeGuard) -and (-not $guardOn)) {
  Write-Host "[WARN] Node write guard not found at '$guardModule' - the run will be UNPROTECTED" -ForegroundColor Yellow
}

# env: name -> value (all inside the sandbox)
$envPlan = [ordered]@{
  DSH_HOME     = $checked.home
  HOME         = $checked.userprofile
  USERPROFILE  = $checked.userprofile
  APPDATA      = $checked.appdataRoam
  LOCALAPPDATA = $checked.appdataLocal
  TEMP         = $checked.temp
  TMP          = $checked.temp
}

# extra hard check: <base>\home etc must never resolve onto the real home
$realHome = Norm 'D:\Users\bobowsh'
foreach ($k in $envPlan.Keys) {
  $v = $envPlan[$k]
  if ($v -ieq $realHome -or $v.StartsWith($realHome + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Fail "refused: env $k -> '$v' would write into the real user home"
  }
  if (-not $v.StartsWith((Norm $base) + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Fail "refused: env $k -> '$v' is outside sandbox '$base'"
  }
}

# ---- create (idempotent) -------------------------------------------------
if (-not (Test-Path -LiteralPath $Root)) {
  New-Item -ItemType Directory -Path $Root -Force | Out-Null
}
foreach ($k in $plan.Keys) {
  $d = $checked[$k]
  if (-not (Test-Path -LiteralPath $d)) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
    Write-Host "[new ] $d"
  }
  else {
    Write-Host "[reuse] $d"
  }
}

# ---- read back and re-assert --------------------------------------------
foreach ($k in $plan.Keys) {
  $d = $checked[$k]
  if (-not (Test-Path -LiteralPath $d -PathType Container)) {
    Fail "post-check failed: '$d' is not a directory after creation"
  }
  $anchor = if ($k -eq 'base') { $Root } else { $base }
  Assert-SandboxPath $d $anchor | Out-Null
}

# ---- apply the env to THIS process (children inherit it) -----------------
foreach ($k in $envPlan.Keys) { Set-Item -Path "env:$k" -Value $envPlan[$k] }
$env:SANDBOX_ROOT = $checked.base
$env:SANDBOX_GUARD_LOG = $guardLog
$env:SANDBOX_GUARD_MODE = 'block'
if ($guardOn) {
  $env:SANDBOX_GUARD_DENY = $GUARD_DENY
  $nodeOptions = "--require `"$($guardModule.Replace('\', '/'))`""
  if ($env:NODE_OPTIONS) { $nodeOptions = "$($env:NODE_OPTIONS) $nodeOptions" }
  $env:NODE_OPTIONS = $nodeOptions
}
else {
  Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
}

# ---- sandbox host registration + mobile port rule (DBOTS-155) -----------
$registeredHost = $null
if ($HostPid -gt 0 -or $HostPort -gt 0) {
  if ($HostPid -le 0 -or $HostPort -le 0) { Fail '-HostPid and -HostPort must be given together (the pid and the port that host listens on)' }
  $snap = @()
  try { $snap = Get-ProcessSnapshot } catch { $snap = @() }
  $rule = Test-MobilePortRule -SandboxPort $HostPort -Snapshot $snap
  if (-not $rule.ok) { Fail $rule.message }
  Write-Host "[port] $($rule.message)" -ForegroundColor Green
  if (-not (Test-PidAlive $HostPid)) { Fail "refused: pid $HostPid is not running - nothing to register" }
  $hstate = Get-PortState $HostPort
  if (-not $hstate.listening) { Fail "refused: port $HostPort is not listening - is pid $HostPid really the host?" }
  if (-not (@($hstate.listenPids) -contains $HostPid)) {
    Fail "refused: port $HostPort listens on pid $(@($hstate.listenPids) -join ',') but not on $HostPid"
  }
  $regPath = Register-SandboxHost -TaskId $id -ProcessId $HostPid -Port $HostPort -SandboxPath $checked.base -Root $Root
  $registeredHost = [pscustomobject]@{ pid = $HostPid; port = $HostPort; registry = $regPath }
  Write-Host "[host ] registered pid $HostPid on port $HostPort (sandbox '$id') - reap it with scripts\reap-sandbox-hosts.ps1" -ForegroundColor Green
}

# ---- probe the real values in a CHILD process (DBOTS-147 #1) -------------
# [IO.Path]::GetTempPath() is cached per process and the Known Folder API ignores
# environment variables, so the only honest probe is a freshly started process.
$probeFile = Join-Path $checked.work 'sandbox-probe.ps1'
$probeBody = @'
$r = [ordered]@{
  env_USERPROFILE = $env:USERPROFILE
  auto_HOME       = $HOME
  env_DSH_HOME    = $env:DSH_HOME
  folder_UserProfile    = [Environment]::GetFolderPath('UserProfile')
  folder_ApplicationData = [Environment]::GetFolderPath('ApplicationData')
  folder_LocalApplicationData = [Environment]::GetFolderPath('LocalApplicationData')
  io_GetTempPath  = [IO.Path]::GetTempPath()
  env_TEMP        = $env:TEMP
  node_options    = $env:NODE_OPTIONS
  pid             = $PID
}
$r | ConvertTo-Json -Compress
'@
Set-Content -LiteralPath $probeFile -Value $probeBody -Encoding ASCII
$probeOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $probeFile 2>&1 | Out-String
[void](Remove-Item -LiteralPath $probeFile -Force -ErrorAction SilentlyContinue)
$probe = $null
try { $probe = $probeOut.Trim() | ConvertFrom-Json } catch { }

$rows = @()
$mismatch = 0
if ($probe) {
  $checks = @(
    @{ name = 'USERPROFILE (env)';          value = $probe.env_USERPROFILE;             want = $checked.userprofile; kind = 'exact' },
    @{ name = '$HOME (auto variable)';      value = $probe.auto_HOME;                   want = $checked.userprofile; kind = 'exact' },
    @{ name = 'DSH_HOME (env)';             value = $probe.env_DSH_HOME;                want = $checked.home;        kind = 'exact' },
    @{ name = "GetFolderPath('UserProfile')";          value = $probe.folder_UserProfile;          want = $checked.userprofile; kind = 'exact' },
    @{ name = "GetFolderPath('ApplicationData')";      value = $probe.folder_ApplicationData;      want = $checked.appdataRoam; kind = 'inside' },
    @{ name = "GetFolderPath('LocalApplicationData')"; value = $probe.folder_LocalApplicationData; want = $checked.appdataLocal; kind = 'inside' },
    @{ name = 'GetTempPath()';              value = $probe.io_GetTempPath;              want = $checked.temp;        kind = 'inside' },
    @{ name = 'TEMP (env)';                 value = $probe.env_TEMP;                    want = $checked.temp;        kind = 'inside' }
  )
  $baseN = Norm $checked.base
  foreach ($c in $checks) {
    $v = [string]$c.value
    $ok = $false
    if ($v) {
      try {
        $vn = Norm $v
        $wn = Norm $c.want
        if ($c.kind -eq 'exact') { $ok = $vn -ieq $wn }
        else { $ok = ($vn -ieq $wn) -or $vn.StartsWith($wn + '\', [StringComparison]::OrdinalIgnoreCase) -or $vn.StartsWith($baseN + '\', [StringComparison]::OrdinalIgnoreCase) }
      }
      catch { $ok = $false }
    }
    if (-not $ok) { $mismatch++ }
    $rows += [pscustomobject]@{ item = $c.name; value = $v; ok = $ok; want = $c.want }
  }
}
else {
  Write-Host "[WARN] probe process produced no parsable output - isolation NOT verified" -ForegroundColor Yellow
}

Write-Host ''
Write-Host '--- isolation probe (values seen by a newly started process) ---' -ForegroundColor Cyan
if ($rows.Count) {
  foreach ($r in $rows) {
    $mark = if ($r.ok) { 'OK     ' } else { 'MISMATCH' }
    $color = if ($r.ok) { 'Green' } else { 'Red' }
    Write-Host ("  [{0}] {1,-38} = {2}" -f $mark, $r.item, $r.value) -ForegroundColor $color
  }
  Write-Host ''
  if ($mismatch -gt 0) {
    Write-Host ("[WARN] {0} of {1} probed values are NOT inside the sandbox." -f $mismatch, $rows.Count) -ForegroundColor Red
    Write-Host '       The Known Folder API ignores USERPROFILE/HOME: code that builds a path from' -ForegroundColor Red
    Write-Host "       [Environment]::GetFolderPath(), `$HOME or `'~`' writes the REAL user home" -ForegroundColor Red
    Write-Host "       ($realHome) even inside this sandbox." -ForegroundColor Red
  }
  else {
    Write-Host '[OK] every probed value points inside the sandbox' -ForegroundColor Green
  }
}

if ($guardOn) {
  Write-Host ''
  Write-Host "[guard] Node write interception ARMED: fs writes under $GUARD_DENY throw SANDBOX_GUARD" -ForegroundColor Green
  Write-Host "        (loads via NODE_OPTIONS=$($env:NODE_OPTIONS))" -ForegroundColor DarkGray
  Write-Host "        audit/denied writes are logged to: $guardLog" -ForegroundColor DarkGray
  Write-Host '        limits: only node processes; PowerShell/.NET/Electron child processes are NOT guarded' -ForegroundColor DarkGray
}
else {
  Write-Host ''
  Write-Host '[UNPROTECTED] this run has NO write interception for the real user home.' -ForegroundColor Red
  Write-Host '              A test may write the real home and only the after-the-fact snapshot could see it.' -ForegroundColor Red
  Write-Host '              NOT PROTECTED - needs manual confirmation before the run.' -ForegroundColor Red
}

# ---- env.ps1 (dot-sourceable) -------------------------------------------
$envFile = Join-Path $checked.base 'env.ps1'
if (-not $NoEnvFile) {
  $lines = @(
    "# sandbox env for task $id (generated by new-sandbox.ps1, DBOTS-138 / DBOTS-147)",
    "# usage: . '$envFile'",
    "# cleanup after the run: powershell -NoProfile -File '$guardTools\cleanup-sandbox.ps1' -TaskId '$id' -Root '$Root'"
  )
  foreach ($k in $envPlan.Keys) {
    $lines += ('$env:{0} = ''{1}''' -f $k, $envPlan[$k])
  }
  $lines += ('$env:SANDBOX_ROOT = ''{0}''' -f $checked.base)
  $lines += ('$env:SANDBOX_GUARD_LOG = ''{0}''' -f $guardLog)
  $lines += ('$env:SANDBOX_GUARD_MODE = ''block''')
  if ($guardOn) {
    $lines += ('$env:SANDBOX_GUARD_DENY = ''{0}''' -f $GUARD_DENY)
    $lines += ('$env:NODE_OPTIONS = ''{0}''' -f ($env:NODE_OPTIONS -replace "'", "''"))
  }
  Set-Content -LiteralPath $envFile -Value $lines -Encoding UTF8
  Write-Host "[env ] $envFile"
}

# ---- automatic begin baseline (DBOTS-147 #3) -----------------------------
$guardScript = Join-Path $guardTools 'assert-no-home-writes.ps1'
$baselineDir = Get-GuardBaselineDir $Root
$baselineFile = Get-GuardBaselinePath $Root $id
$baselineCode = $null
$deepArgs = if (-not $NoDeep) { @('-Deep', '-DeepTimeBudgetSec', "$DeepTimeBudgetSec") } else { @() }
if (-not $NoBaseline) {
  if (Test-Path -LiteralPath $guardScript -PathType Leaf) {
    Write-Host ''
    # -BaselineDir carries THIS -Root, so the baseline lands beside the sandbox it belongs to
    # and cleanup-sandbox.ps1 (same helper) can find it again.
    $baseOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $guardScript -Mode begin -TaskId $id -BaselineDir $baselineDir @deepArgs 2>&1
    $baselineCode = $LASTEXITCODE
    if ($baselineCode -eq 0) {
      Write-Host "[base ] begin baseline saved for '$id' (exit 0)" -ForegroundColor Green
      Write-Host "        $baselineFile" -ForegroundColor DarkGray
    }
    else {
      Write-Host "[base ] begin baseline FAILED (exit $baselineCode) - -Mode end will have nothing to compare" -ForegroundColor Yellow
      Write-Host ("        captured {0} line(s) from the guard" -f @($baseOut).Count) -ForegroundColor Yellow
      foreach ($line in @($baseOut | Select-Object -Last 6)) { Write-Host "        $line" -ForegroundColor Yellow }
    }
  }
  else {
    Write-Host "[base ] guard script not found at '$guardScript' - no baseline taken" -ForegroundColor Yellow
  }
}

# ---- output --------------------------------------------------------------
Write-Host ''
Write-Host "sandbox for task $id ready: $($checked.base)" -ForegroundColor Green
Write-Host ''

switch ($Format) {
  'powershell' {
    Write-Output "# --- apply in this PowerShell process (dot-source) ---"
    Write-Output ". '$envFile'"
    Write-Output "# --- sandbox paths (never rebuild them from `$home / ~ / `$env:USERPROFILE) ---"
    Write-Output "`$Sandbox = '$($checked.base)'"
    Write-Output "`$SandboxHome = '$($checked.home)'"
    foreach ($k in $envPlan.Keys) {
      Write-Output ('$env:{0} = ''{1}''' -f $k, $envPlan[$k])
    }
    Write-Output "# --- then run tests with cwd '$($checked.work)' ---"
  }
  'cmd' {
    foreach ($k in $envPlan.Keys) {
      Write-Output ('set "{0}={1}"' -f $k, $envPlan[$k])
    }
    if ($guardOn) { Write-Output ('set "NODE_OPTIONS={0}"' -f $env:NODE_OPTIONS) }
  }
  'json' {
    $obj = [ordered]@{
      taskId       = $id
      taskIdRaw    = $rawId
      root         = $checked.base
      dirs         = $plan
      env          = $envPlan
      guard        = [ordered]@{ armed = [bool]$guardOn; module = $guardModule; deny = $GUARD_DENY; log = $guardLog }
      probe        = @($rows)
      probeMismatch = $mismatch
      baselineExit = $baselineCode
      baselineDir  = $baselineDir
      baselineFile = $baselineFile
    }
    Write-Output ($obj | ConvertTo-Json -Depth 6)
  }
}

Write-Host ''
$deepSwitch = if (-not $NoDeep) { " -Deep -DeepTimeBudgetSec $DeepTimeBudgetSec" } else { '' }
$baselineArg = " -BaselineDir '$baselineDir'"
if ($baselineCode -eq 0) {
  Write-Host "[end ] run:  powershell -NoProfile -File '$guardScript' -Mode end -TaskId $id$deepSwitch$baselineArg"
}
else {
  Write-Host "[end ] run:  powershell -NoProfile -File '$guardScript' -Mode begin -TaskId $id$deepSwitch$baselineArg   (baseline missing)"
  Write-Host "[end ] then: powershell -NoProfile -File '$guardScript' -Mode end   -TaskId $id$deepSwitch$baselineArg"
}
if ($registeredHost) {
  Write-Host "[end ] host: powershell -NoProfile -File '$PSCommandPath' -TaskId $id -Root '$Root' -Mode end"
}
Write-Host "[clean] then: powershell -NoProfile -File '$guardTools\cleanup-sandbox.ps1' -TaskId $id -Root '$Root'"
exit 0
