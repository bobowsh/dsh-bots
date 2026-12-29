#Requires -Version 5.1
<#
  cleanup-sandbox.ps1  (DBOTS-147 #5)
  Purpose : delete a test sandbox reliably. A plain Remove-Item -Recurse -Force leaves files
            behind when a process still holds one (browser / Electron profile lock, a node fixture),
            when an entry is read-only, or when a path is deeper than MAX_PATH.

  Steps   : 1. try to delete first (nothing is killed for a path that deletes fine)
            2. if something survives: stop the processes that RUN OUT OF the sandbox
               (executable inside it - never a process that merely mentions the path on its
               command line, so the DSH host or the user's shell can never be hit)
            3. retry: clear attributes, retry, then a \\?\ long-path delete
            4. report what is left and, through the Restart Manager, WHICH process still locks
               it - a foreign app (e.g. the installed LinkBots) is only named, never killed
  Exit    : 0 removed / nothing to remove | 1 residue left | 2 usage or unsafe path
            -Root may only point at E:\dsbot-work\sandbox or a directory below it, so cleanup
            can never be aimed at E:\, D:\Users\bobowsh, D:\LinkBots or a repository folder.
  Order   : the baseline is deleted ONLY after the sandbox tree is confirmed gone. Deleting it
            first would turn a failed cleanup into "this task never ran a guard at all": the
            evidence must outlive the directory (DBOTS-147 review finding).

  Examples:
    powershell -NoProfile -File cleanup-sandbox.ps1 -TaskId tgu524g5c
    powershell -NoProfile -File cleanup-sandbox.ps1 -TaskId tgu524g5c -DryRun
    powershell -NoProfile -File cleanup-sandbox.ps1 -Path E:\dsbot-work\sandbox\probe-1 -KeepBaseline
#>
[CmdletBinding()]
param(
  [string]$TaskId,
  [string]$Path,
  [string]$Root = 'E:\dsbot-work\sandbox',
  [switch]$DryRun,
  [int]$Attempts = 5,
  [switch]$KeepBaseline
)

$ErrorActionPreference = 'Continue'

# ---- shared constants / helpers (DBOTS-147) -------------------------------
. (Join-Path $PSScriptRoot 'sandbox-common.ps1')
. (Join-Path $PSScriptRoot 'sandbox-hosts.ps1')

function Fail([string]$msg, [int]$code = 2) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit $code
}

$FORBIDDEN = Get-SandboxForbiddenRoots

$rootReason = $null
if (-not (Test-SandboxRoot $Root ([ref]$rootReason))) { Fail $rootReason 2 }
$rootN = Norm $Root

$id = $null
if ($TaskId) {
  $norm = Get-NormalizedTaskId $TaskId
  if (-not $norm.id) { Fail $norm.error 2 }
  $id = $norm.id
  if ($norm.changed) { Write-Host "[norm] TaskId '$TaskId' -> '$id'" -ForegroundColor Cyan }
}

$target = if ($Path) { Norm $Path } elseif ($id) { Norm (Join-Path $rootN $id) } else { Fail 'usage: -TaskId <id> or -Path <dir>' }

foreach ($f in $FORBIDDEN) {
  $fn = Norm $f
  if ($target -ieq $fn -or $target.StartsWith($fn + '\', [StringComparison]::OrdinalIgnoreCase)) {
    Fail "refused '$target': inside forbidden root '$fn'"
  }
}
if (-not $target.StartsWith($rootN + '\', [StringComparison]::OrdinalIgnoreCase)) {
  Fail "refused '$target': not a member of sandbox root '$rootN'"
}
if ($target -ieq $rootN) { Fail "refused '$target': that is the sandbox root itself" }

Write-Host "sandbox : $target"
if (-not (Test-Path -LiteralPath $target)) {
  Write-Host '[OK] already gone (nothing to remove)' -ForegroundColor Green
  exit 0
}

# ---- helpers -------------------------------------------------------------
function Clear-Attributes([string]$p) {
  Get-ChildItem -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue |
    ForEach-Object { try { $_.Attributes = 'Normal' } catch { } }
  try { (Get-Item -LiteralPath $p -Force).Attributes = 'Normal' } catch { }
}

function Remove-Tree([string]$p) {
  Clear-Attributes $p
  try { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop; return $true }
  catch { }
  try {
    $long = '\\?\' + $p
    if (Test-Path -LiteralPath $long) { Remove-Item -LiteralPath $long -Recurse -Force -ErrorAction Stop }
  }
  catch { }
  return (-not (Test-Path -LiteralPath $p))
}

# Only ever called AFTER the sandbox tree is confirmed gone (see the order note in the header):
# a failed cleanup must keep the baseline, otherwise the next -Mode end reports exit 3
# ("no baseline") and the run looks like it never measured anything.
function Remove-Baseline {
  if ($KeepBaseline) { Write-Host '[KEEP] baseline kept (-KeepBaseline)' -ForegroundColor Cyan; return }
  if (-not $id) { return }
  $guardDir = Get-GuardBaselineDir $rootN
  if (-not (Test-Path -LiteralPath $guardDir -PathType Container)) { return }
  # -Deep keeps the big entry list in a sibling <baseline>.deep.json: remove both
  foreach ($bl in @(Get-ChildItem -LiteralPath $guardDir -Filter "$id.home-baseline.json*" -Force -File -ErrorAction SilentlyContinue)) {
    Remove-Item -LiteralPath $bl.FullName -Force -ErrorAction SilentlyContinue
    Write-Host "[OK] baseline removed: $($bl.Name)" -ForegroundColor Green
  }
}

function Get-SandboxOwnedProcesses([string]$t) {
  @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
      $exe = [string]$_.ExecutablePath
      $exe -and $_.ProcessId -ne $PID -and $exe.StartsWith($t + '\', [StringComparison]::OrdinalIgnoreCase)
    })
}

# Restart Manager: "which process holds this file" without killing anything.
if (-not ('SandboxRm' -as [type])) {
  $code = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class SandboxRm {
  [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, System.Text.StringBuilder strSessionKey);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint pSessionHandle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, IntPtr[] rgApplications, uint nServices, string[] rgsServiceNames);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);
  public static string[] WhoLocks(string file) {
    uint handle; var key = new System.Text.StringBuilder(256);
    if (RmStartSession(out handle, 0, key) != 0) return new string[0];
    try {
      if (RmRegisterResources(handle, 1, new[] { file }, 0, null, 0, null) != 0) return new string[0];
      uint needed = 0, count = 0, reasons = 0;
      int rc = RmGetList(handle, out needed, ref count, null, ref reasons);
      if (rc != 234 || needed == 0) return new string[0];
      count = needed;
      var arr = new RM_PROCESS_INFO[count];
      if (RmGetList(handle, out needed, ref count, arr, ref reasons) != 0) return new string[0];
      var list = new List<string>();
      for (int i = 0; i < count; i++) list.Add(arr[i].Process.dwProcessId + "|" + arr[i].strAppName);
      return list.ToArray();
    } finally { RmEndSession(handle); }
  }
}
'@
  try { Add-Type -TypeDefinition $code -Language CSharp -ErrorAction Stop | Out-Null } catch { Write-Host "[warn] Restart Manager helper unavailable: $($_.Exception.Message)" -ForegroundColor DarkYellow }
}

# A sandbox whose host still runs is NOT clean, whatever the directory looks like (DBOTS-155):
# the host keeps the port, the CPU and often the next run's target. Read back, do not assume.
function Test-SandboxHostsEnded([string]$TaskId) {
  if (-not $TaskId) { return $true }
  $records = @(Get-SandboxHostRecords $rootN | Where-Object {
      ([string]$_.taskId) -ieq $TaskId -and ([string]$_.status) -ne 'ended'
    })
  if ($records.Count -eq 0) { return $true }
  $bad = 0
  foreach ($r in $records) {
    $chk = Test-HostEnded -ProcessId ([int]$r.pid) -Port ([int]$r.port) -TimeoutSec 3
    if ($chk.ended) {
      Write-Host "[OK] host pid $($r.pid) port $($r.port): process gone, port released" -ForegroundColor Green
      [void](Set-SandboxHostStatus -Root $rootN -ProcessId ([int]$r.pid) -Status 'ended')
      continue
    }
    $bad++
    Write-Host ("[FAIL] host pid {0} port {1} is still running (pidGone={2} portReleased={3})" -f $r.pid, $r.port, $chk.pidGone, $chk.portReleased) -ForegroundColor Red
  }
  if ($bad -gt 0) {
    Write-Host '       the sandbox is NOT clean: stop the host first, then delete the directory' -ForegroundColor Red
    Write-Host "       powershell -NoProfile -File '$PSScriptRoot\..\..\scripts\reap-sandbox-hosts.ps1' -TaskId '$TaskId' -Apply" -ForegroundColor Yellow
    return $false
  }
  return $true
}

# ---- 1. delete first -----------------------------------------------------
Write-Host ''
Write-Host '--- 1. delete ---'
# Read back the hosts BEFORE touching the directory (DBOTS-155 review finding): deleting first
# removes the very evidence a failed cleanup would need, and reports a live host afterwards against
# a tree that is already gone. -DryRun comes first so a dry run always prints its plan
# (review observation 4: the gate used to make -DryRun exit 1 without saying what it would do).
$hostsOk = $true
if ($id) { $hostsOk = Test-SandboxHostsEnded $id }

if ($DryRun) {
  $owned = Get-SandboxOwnedProcesses $target
  Write-Host ("  [dry-run] processes whose executable lives in the sandbox: {0}" -f $(if ($owned.Count) { ($owned | ForEach-Object { "$($_.ProcessId):$($_.Name)" }) -join ', ' } else { 'none' }))
  Write-Host ("  [dry-run] sandbox hosts still running: {0}" -f $(if ($hostsOk) { 'none' } else { 'YES - a real run would stop at this point (exit 1) and delete nothing' }))
  Write-Host "  [dry-run] would run: Remove-Item -Recurse -Force '$target' (up to $Attempts attempts)"
  Write-Host ''
  Write-Host '[dry-run] nothing deleted' -ForegroundColor Cyan
  exit $(if ($hostsOk) { 0 } else { 1 })
}

if (-not $hostsOk) {
  Write-Host '[FAIL] a host of this sandbox is still running - nothing was deleted (stop it first)' -ForegroundColor Red
  exit 1
}

if (Remove-Tree $target) {
  Write-Host '[OK] removed on the first attempt (no process had to be stopped)' -ForegroundColor Green
  if (-not (Test-SandboxHostsEnded $id)) { exit 1 }
  Remove-Baseline
  exit 0
}

# ---- 2. who runs out of it, and stop those -------------------------------
Write-Host '[info] something survived the first attempt - looking for holders' -ForegroundColor Yellow
$owned = Get-SandboxOwnedProcesses $target
if ($owned.Count) {
  foreach ($o in $owned) {
    Write-Host ("  [stop] pid {0,-7} {1}  {2}" -f $o.ProcessId, $o.Name, $o.ExecutablePath) -ForegroundColor Yellow
    try { Stop-Process -Id $o.ProcessId -Force -ErrorAction Stop } catch { Write-Host "         could not stop: $($_.Exception.Message)" -ForegroundColor DarkYellow }
  }
  Start-Sleep -Milliseconds 1200
}
else {
  Write-Host '  no process runs out of the sandbox (the lock is held by a foreign app)'
}

# ---- 3. retry ------------------------------------------------------------
Write-Host ''
Write-Host '--- 2. retry ---'
for ($i = 1; $i -le $Attempts; $i++) {
  if (Remove-Tree $target) {
    Write-Host "[OK] removed on retry $i" -ForegroundColor Green
    if (-not (Test-SandboxHostsEnded $id)) { exit 1 }
    Remove-Baseline
    exit 0
  }
  Write-Host ("  attempt {0}/{1} did not finish" -f $i, $Attempts) -ForegroundColor DarkYellow
  Start-Sleep -Milliseconds (400 * $i)
}

# ---- 4. residue report ---------------------------------------------------
Write-Host ''
Write-Host '[FAIL] the sandbox directory still exists - residue:' -ForegroundColor Red
$left = @(Get-ChildItem -LiteralPath $target -Force -ErrorAction SilentlyContinue | Select-Object -First 20)
foreach ($l in $left) {
  Write-Host ("  {0} {1}" -f $(if ($l.PSIsContainer) { 'dir ' } else { 'file' }), $l.Name)
}
$count = @(Get-ChildItem -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue).Count
Write-Host "  (top-level shown above; entries left: $count)" -ForegroundColor Red

if ('SandboxRm' -as [type]) {
  $locked = @{}
  # a lock sits on a FILE deep inside the tree, never on the folder printed at top level:
  # ask about the remaining files, lock-looking names first
  $files = @(Get-ChildItem -LiteralPath $target -Recurse -Force -File -ErrorAction SilentlyContinue |
      Sort-Object -Property @{ Expression = { if ($_.Name -match 'lock|\.bin$|\.sqlite|\.ldb$|\.log$') { 0 } else { 1 } } } |
      Select-Object -First 40)
  foreach ($f in $files) {
    try {
      foreach ($w in [SandboxRm]::WhoLocks($f.FullName)) {
        $parts = $w -split '\|', 2
        $locked[$parts[0]] = "$($parts[1])  [$($f.Name)]"
      }
    }
    catch { }
  }
  if ($locked.Count) {
    Write-Host 'still locked by (named, NOT killed - close it yourself, then re-run):' -ForegroundColor Yellow
    foreach ($k in $locked.Keys) {
      $proc = Get-Process -Id ([int]$k) -ErrorAction SilentlyContinue
      $p = if ($proc) { $proc.Path } else { '(gone?)' }
      Write-Host ("  pid {0,-7} {1}  {2}" -f $k, $locked[$k], $p) -ForegroundColor Yellow
    }
  }
  else {
    Write-Host 'no lock reported by the Restart Manager - the residue is most likely attributes or MAX_PATH depth' -ForegroundColor Yellow
  }
}
Write-Host ''
Write-Host 'next steps, in order:' -ForegroundColor Yellow
Write-Host '  1. close the app named above (a browser window opened by the test, the installed' -ForegroundColor Yellow
Write-Host '     LinkBots, an Electron helper), then run this script again;' -ForegroundColor Yellow
Write-Host '  2. if nothing is named, delete the deepest reported folder by hand and re-run;' -ForegroundColor Yellow
Write-Host "  3. keep the sandbox and say so in the report - never claim a clean ending while it is there." -ForegroundColor Yellow
if ($id -and -not $KeepBaseline) {
  $keptBaseline = Get-GuardBaselinePath $rootN $id
  if (Test-Path -LiteralPath $keptBaseline -PathType Leaf) {
    Write-Host "[KEEP] baseline NOT removed: '$keptBaseline'" -ForegroundColor Yellow
    Write-Host '       (the evidence must outlive the directory; it is deleted only once the tree is gone)' -ForegroundColor Yellow
  }
  else {
    Write-Host "[info] no baseline existed for '$id' (nothing of the run could be kept)" -ForegroundColor DarkYellow
  }
}
Write-Host "command: powershell -NoProfile -File '$PSCommandPath' -TaskId '$id' -Root '$rootN'" -ForegroundColor Yellow
exit 1
