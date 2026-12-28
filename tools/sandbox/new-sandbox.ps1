#Requires -Version 5.1
<#
  new-sandbox.ps1  (DBOTS-138, hardened by DBOTS-147③)
  Purpose : create the ONE fixed test sandbox for a task, print env settings,
            and take the home-guard baseline in the same breath.
  Root    : E:\dsbot-work\sandbox\<TaskId>\      (hard-coded convention)
  Layout  : <root>\home            -> DSH_HOME
            <root>\userprofile     -> HOME, USERPROFILE
            <root>\appdata\roaming -> APPDATA
            <root>\appdata\local   -> LOCALAPPDATA
            <root>\temp            -> TEMP, TMP
            <root>\work            -> recommended cwd for test scripts
  Rules   : idempotent (existing dirs are reused, never deleted);
            every target must start with the sandbox root, and must not be
            inside D:\Users\bobowsh (or any other forbidden root), else exit 1.

  New in DBOTS-147③
  -----------------
  * The TaskId is normalized instead of refused: "t4tu9jnds (2)" becomes
    "t4tu9jnds-2". A path separator is still refused outright.
  * -Mode begin of assert-no-home-writes.ps1 runs AUTOMATICALLY here, filed
    under the normalized id (a "-rerun2" suffix is dropped), so the guard can
    never be caught without a baseline. Skip it with -NoGuard.
  * -Cleanup removes the sandbox and its baseline, retries, and names whatever
    it could not delete (the old "收尾删不干净" complaint).

  Exit    : 0 ok | 1 refused / failed (nothing usable was produced)

  Examples:
    powershell -NoProfile -File new-sandbox.ps1 tjndst89g
    powershell -NoProfile -File new-sandbox.ps1 "tjndst89g (2)"     # -> tjndst89g-2
    powershell -NoProfile -File new-sandbox.ps1 tjndst89g -NoGuard  # no baseline
    powershell -NoProfile -File new-sandbox.ps1 tjndst89g -Cleanup  # remove it
    . E:\dsbot-work\sandbox\tjndst89g\env.ps1      # apply the env (dot-source)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$TaskId,
  [string]$Root = 'E:\dsbot-work\sandbox',
  [ValidateSet('powershell', 'cmd', 'json')][string]$Format = 'powershell',
  [switch]$NoEnvFile,
  [switch]$NoGuard,
  [switch]$Cleanup
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$common = Join-Path $here 'sandbox-common.ps1'
if (-not (Test-Path -LiteralPath $common)) { Write-Host "[FAIL] missing helper: $common" -ForegroundColor Red; exit 1 }
. $common

$guardScript = Join-Path $here 'assert-no-home-writes.ps1'

# ---- forbidden destinations (never a sandbox member) ----------------------
$FORBIDDEN = @(
  'D:\Users\bobowsh',
  'C:\Users',
  'D:\LinkBots',
  'D:\LinkBot'
)

function Fail([string]$msg) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit 1
}

function Norm([string]$p) {
  return [System.IO.Path]::GetFullPath($p).TrimEnd('\')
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

# ---- task id: normalized, never a path fragment ---------------------------
try { $TaskId = Resolve-SandboxTaskId $TaskId }
catch { Fail $_.Exception.Message }

# The guard baseline is filed under this id: a rerun suffix is dropped.
$BaselineId = Get-SandboxBaselineId $TaskId

$Root = Norm $Root
$base = Join-Path $Root $TaskId

# ---- cleanup mode --------------------------------------------------------
if ($Cleanup) {
  Assert-SandboxPath $base $Root | Out-Null
  if (-not (Test-Path -LiteralPath $base) -and -not (Test-Path -LiteralPath (Join-Path $Root '_guard'))) {
    Write-Host "[none] nothing to remove for '$TaskId' ($base)" -ForegroundColor Green
    exit 0
  }
  $guardFile = Join-Path (Join-Path $Root '_guard') "$BaselineId.home-baseline.json"
  if (Test-Path -LiteralPath $base) {
    # A read-only file is the usual reason a Remove-Item -Recurse stops halfway.
    Get-ChildItem -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue |
      Where-Object { -not $_.PSIsContainer -and $_.IsReadOnly } |
      ForEach-Object { try { $_.IsReadOnly = $false } catch { } }
    for ($try = 1; $try -le 3; $try++) {
      try { Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction Stop; break }
      catch {
        if ($try -eq 3) { Write-Host "[warn] remove attempt $try failed: $($_.Exception.Message)" -ForegroundColor Yellow }
        Start-Sleep -Milliseconds 400
      }
    }
  }
  if (Test-Path -LiteralPath $guardFile) { Remove-Item -LiteralPath $guardFile -Force -ErrorAction SilentlyContinue }
  $left = @()
  if (Test-Path -LiteralPath $base) {
    $left = @(Get-ChildItem -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue)
  }
  if ($left.Count -eq 0) {
    Write-Host "[clean] removed '$base'" -ForegroundColor Green
    Write-Host "[clean] removed baseline '$guardFile' (if it existed)"
    exit 0
  }
  Write-Host "[FAIL] '$base' still has $($left.Count) entr(y/ies); first ones:" -ForegroundColor Red
  $left | Select-Object -First 10 | ForEach-Object { Write-Host "  - $($_.FullName)" -ForegroundColor Red }
  Write-Host "[hint] a program is probably still holding a file: close it, then rerun -Cleanup" -ForegroundColor Yellow
  exit 1
}

# ---- path plan -----------------------------------------------------------
$plan = [ordered]@{
  base          = $base
  home          = (Join-Path $base 'home')
  userprofile   = (Join-Path $base 'userprofile')
  appdataRoam   = (Join-Path $base 'appdata\roaming')
  appdataLocal  = (Join-Path $base 'appdata\local')
  temp          = (Join-Path $base 'temp')
  work          = (Join-Path $base 'work')
}

$checked = [ordered]@{}
foreach ($k in $plan.Keys) {
  # 'base' itself is asserted against the sandbox root; members against 'base'
  $anchor = if ($k -eq 'base') { $Root } else { $base }
  $checked[$k] = Assert-SandboxPath $plan[$k] $anchor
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

# ---- env.ps1 (dot-sourceable) -------------------------------------------
$envFile = Join-Path $checked.base 'env.ps1'
if (-not $NoEnvFile) {
  $lines = @(
    "# sandbox env for task $TaskId (generated by new-sandbox.ps1)",
    "# baseline id: $BaselineId   (a -rerunN suffix is dropped on purpose)",
    "# usage: . '$envFile'",
    "# cleanup after the run: powershell -NoProfile -File $(Join-Path $here 'new-sandbox.ps1') $TaskId -Cleanup",
    "# NOTE: this sandbox changes environment variables only. `$HOME and the Windows",
    "#       Known Folder API still return the real profile - never build a path from",
    "#       `$home / `$HOME / [Environment]::GetFolderPath() in a test script."
  )
  foreach ($k in $envPlan.Keys) {
    $lines += ('$env:{0} = ''{1}''' -f $k, $envPlan[$k])
  }
  Set-Content -LiteralPath $envFile -Value $lines -Encoding UTF8
  Write-Host "[env ] $envFile"
}

# ---- home-guard baseline, taken here so it can never be missing ----------
if ($NoGuard) {
  Write-Host "[guard] skipped (-NoGuard): run assert-no-home-writes.ps1 -Mode begin yourself before the test" -ForegroundColor Yellow
}
elseif (-not (Test-Path -LiteralPath $guardScript)) {
  Write-Host "[warn] guard script not found next to this one: $guardScript" -ForegroundColor Yellow
}
else {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $guardScript -Mode begin -TaskId $BaselineId
  if ($LASTEXITCODE -ne 0) {
    Fail "guard -Mode begin failed (exit $LASTEXITCODE): no baseline means no evidence at the end"
  }
  Write-Host "[guard] baseline filed under '$BaselineId' (rerun suffixes share it)" -ForegroundColor Green
}

# ---- output --------------------------------------------------------------
Write-Host ''
Write-Host "sandbox for task $TaskId ready: $($checked.base)" -ForegroundColor Green
Write-Host ''

switch ($Format) {
  'powershell' {
    Write-Output "# --- apply in this PowerShell process (dot-source) ---"
    foreach ($k in $envPlan.Keys) {
      Write-Output ('$env:{0} = ''{1}''' -f $k, $envPlan[$k])
    }
    Write-Output "# --- then run tests with cwd '$($checked.work)' ---"
  }
  'cmd' {
    foreach ($k in $envPlan.Keys) {
      Write-Output ('set "{0}={1}"' -f $k, $envPlan[$k])
    }
  }
  'json' {
    $obj = [ordered]@{
      taskId     = $TaskId
      baselineId = $BaselineId
      root       = $checked.base
      dirs       = $plan
      env        = $envPlan
    }
    Write-Output ($obj | ConvertTo-Json -Depth 5)
  }
}

Write-Host ''
Write-Host "[begin] already done above (baseline id '$BaselineId')"
Write-Host "[end ] run:  powershell -NoProfile -File $(Join-Path $here 'assert-no-home-writes.ps1') -Mode end -TaskId $TaskId"
Write-Host "[clean] then: powershell -NoProfile -File $(Join-Path $here 'new-sandbox.ps1') $TaskId -Cleanup"
exit 0
