#Requires -Version 5.1
<#
  assert-no-home-writes.ps1  (DBOTS-138; -Deep + coverage report by issue #204 / DBOTS-147)
  Purpose : prove a test run did NOT write into the real user home.
            Read-only against the home directory: it never repairs, never deletes.
  Snapshot schema 'dsh-sandbox-home-guard/2':
            - three sensitive files (size + mtime + sha256 first 8 chars)
            - the list of top-level names of the home directory
            - optional: size/mtime/sha256 of every top-level file (-HashTopLevel)
            - with -Deep: EVERY subdirectory and file below the home root, recorded as
              "type|relative path|size|mtime ticks" (size + mtime only, no hashing)
  Deep    : -Deep               walk the whole tree (junction / symlink NOT followed)
            -DeepExclude        replaces the default high-churn exclude list
            -DeepInclude        names or relative paths scanned even if excluded
            -DeepTimeBudgetSec  wall clock budget for the walk (default 60s). Over budget
                                is never silent: the unwalked subtrees are printed and end
                                mode exits 2 instead of claiming "clean".
  Modes   : begin  -> take the baseline and save it as JSON
            end    -> take a new snapshot, diff against the baseline,
                      print every difference, exit 1 when anything changed
            once   -> print a snapshot only (no file written), exit 0
  Exit    : 0 clean | 1 difference found | 2 usage / IO problem / deep scan incomplete
             3 no baseline for this run (nothing to compare against - the evidence chain is
               broken; the output says exactly which command takes the baseline)
  Output  : every run ends with an "UNCOVERED SCOPE" block. Copy it into the test report:
            it is the honest statement of what this run did NOT look at.

  Examples:
    powershell -NoProfile -File assert-no-home-writes.ps1 -Mode begin -TaskId tjndst89g
    powershell -NoProfile -File assert-no-home-writes.ps1 -Mode end   -TaskId tjndst89g
    powershell -NoProfile -File assert-no-home-writes.ps1 -Mode begin -TaskId x -Deep -DeepTimeBudgetSec 20
    powershell -NoProfile -File assert-no-home-writes.ps1 -Mode end   -TaskId x -Deep -DeepInclude .dsh
#>
[CmdletBinding()]
param(
  [ValidateSet('begin', 'end', 'once')][string]$Mode = 'once',
  [string]$TaskId,
  [string]$Baseline,
  # where -TaskId baselines live: <sandbox root>\_guard by default; new-sandbox.ps1 passes
  # the -Root it was given so a non-default sandbox root still finds and cleans its baselines
  [string]$BaselineDir = 'E:\dsbot-work\sandbox\_guard',
  [string]$HomeRoot = 'D:\Users\bobowsh',
  [string[]]$SensitiveFiles = @('.env', '.credentials.yaml', '.anonymous-user-id'),
  [string[]]$IgnoreNames = @(),
  [switch]$HashTopLevel,
  # ---- deep mode (issue #204) ----
  [switch]$Deep,
  [string[]]$DeepExclude,
  [string[]]$DeepInclude = @(),
  [int]$DeepTimeBudgetSec = 60
)

$ErrorActionPreference = 'Stop'

# ---- shared constants / helpers (DBOTS-147) -------------------------------
# Norm, TaskId normalization and the baseline folder come from one file, so this script and
# new-sandbox.ps1 / cleanup-sandbox.ps1 can never disagree about where a baseline lives.
. (Join-Path $PSScriptRoot 'sandbox-common.ps1')

# ---- defaults for -Deep --------------------------------------------------
# Measured on D:\Users\bobowsh: .rustup 217,200 files / .dsh 196,549 files, and an
# unconditional full walk does not finish within 120 s. Every default below is high
# churn from something other than the test, or is rebuildable, or belongs to the OS.
# One list, matched by name at any depth (dots and wildcards are allowed): -DeepExclude
# replaces it completely, -DeepInclude forces a name or relative path back in.
$DEFAULT_DEEP_EXCLUDE = @(
  '.cache', '.rustup', '.dsh', 'AppData', 'cache', 'npm-cache', '.npm', 'node_modules',
  'NTUSER.DAT', 'NTUSER.DAT*', 'ntuser.ini',
  # measured on D:\Users\bobowsh (DBOTS-147): without these the walk of the real home
  # cannot finish in 300 s, it only reached .nuget before the budget ran out
  '.nuget', '.cargo', '.bun', '.unsloth', '.lmstudio', '.pnpm', '.pnpm-cache', '.vscode', '.git',
  '.codebase-cli', '.pi', '.pi-lens', '.codegraph', '.qoder', '.qoderwork', '.qoderworkcn',
  '.dsh*'
)

$DEEP_EXCLUDE_REASONS = [ordered]@{
  '.cache'       = 'browser / package / tool caches rewritten constantly by unrelated processes'
  '.rustup'      = 'rust toolchain cache, measured 217,200 files; rewritten by toolchain installs'
  '.dsh'         = 'DSH runtime home + storage, measured 196,549 files; written by every DSH session'
  'AppData'      = 'Windows per-user app caches, logs and updater state; written by unrelated apps'
  'cache'        = 'generic cache directory (matched at any depth): high churn, not test output'
  'npm-cache'    = 'npm package cache: high churn, rebuildable at any time'
  '.npm'         = 'npm user logs / config / cache: high churn'
  'node_modules' = 'installed dependencies (matched at any depth): huge, rewritten by every install'
  'NTUSER.DAT'   = 'Windows registry hive of the loaded profile: continuously flushed by the OS'
  'NTUSER.DAT*'  = 'Windows registry hive of the loaded profile: continuously flushed by the OS'
  'ntuser.ini'   = 'written by Windows at logon/logoff, not by tests'
  '.nuget'       = 'NuGet package cache (~7,300 files, 457 MB): restored by builds, not by tests'
  '.cargo'       = 'cargo registry / build cache: high churn during any rust build'
  '.bun'         = 'bun package + install cache (26,212 files measured): rewritten by installs'
  '.unsloth'     = 'python/torch model cache (21,313 files measured): never written by a test'
  '.lmstudio'    = 'LM Studio model cache (1.5 GB): read-only for tests'
  '.pnpm'        = 'pnpm store metadata: high churn'
  '.pnpm-cache'  = 'pnpm package cache: high churn'
  '.vscode'      = 'editor extension + workspace storage: written by the editor, not by tests'
  '.git'         = 'repository metadata (matched at any depth): index refreshes on every git call'
  '.codebase-cli' = 'code index cache of the editor agents (58,680 files measured): rebuilt on demand'
  '.pi'          = 'agent session / index cache (50,510 files measured): high churn'
  '.pi-lens'     = 'agent lens cache (11,107 files measured): high churn'
  '.codegraph'   = 'code graph cache: rebuilt on demand'
  '.qoder'       = 'Qoder editor cache (8,195 files measured): high churn'
  '.qoderwork'   = 'Qoder workspace cache: high churn'
  '.qoderworkcn' = 'Qoder workspace cache: high churn'
  '.dsh*'        = 'every DSH home copy (.dsh-editor / .dsh.bak / .dsh222 ...), written by their own instances'
}

$MAX_DIFF_LINES = 200      # print at most this many difference lines (total is always counted)
$MAX_PENDING_PRINT = 10    # print at most this many unwalked subtrees
# NTFS defers/duplicates directory timestamp writes by ~1 ms right after an entry is
# created, so a byte-exact directory mtime comparison reports phantom changes.
# Files are always compared exactly; for directories any real add/remove is already
# proven by the entry set, so the timestamp gets a small tolerance instead.
$DIR_MTIME_TOLERANCE_SEC = 2

function Fail([string]$msg, [int]$code = 2) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit $code
}

function Get-Sha8([string]$path) {
  try {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash.Substring(0, 8)
  }
  catch {
    return 'ERR'
  }
}

# ---- deep walk -----------------------------------------------------------
# Entry line format: "<T>|<relative path>|<size>|<mtime ticks>"
#   T = F (file) or D (directory); size is empty for directories.
#   '|' cannot appear in a Windows file name, so splitting is unambiguous.
#   Ticks (Int64) are used instead of a formatted timestamp: formatting 200k
#   dates costs more than the whole walk.
function Format-Ticks([string]$t) {
  if ([string]::IsNullOrEmpty($t)) { return '' }
  try { return ([datetime]::new([long]$t, [System.DateTimeKind]::Utc)).ToString('o') }
  catch { return $t }
}

function Get-DeepScan([string]$rootN, [string[]]$exclude, [string[]]$include, [int]$budgetSec) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $entries = New-Object 'System.Collections.Generic.List[string]'
  $denied = New-Object 'System.Collections.Generic.List[string]'
  $pending = New-Object 'System.Collections.Generic.List[string]'

  # one exclusion list, matched by name at any depth. Exact names go into a
  # case-insensitive HashSet (one lookup, no wildcard engine); only real
  # wildcards ('*', '?') keep the slower -like path.
  $exact = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $wild = New-Object 'System.Collections.Generic.List[string]'
  $excludeOut = New-Object 'System.Collections.Generic.List[string]'
  foreach ($p in @($exclude)) {
    if ([string]::IsNullOrWhiteSpace($p)) { continue }
    $excludeOut.Add($p)
    if ($p.IndexOfAny([char[]]@('*', '?')) -ge 0) { $wild.Add($p) } else { [void]$exact.Add($p) }
  }

  $incNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $incPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $includeOut = New-Object 'System.Collections.Generic.List[string]'
  foreach ($i in @($include)) {
    if ([string]::IsNullOrWhiteSpace($i)) { continue }
    $t = $i.Replace('/', '\').Trim()
    $includeOut.Add($t)
    if ($t.Contains('\')) { [void]$incPaths.Add($t.TrimEnd('\')) } else { [void]$incNames.Add($t) }
  }

  $stats = [ordered]@{
    enabled          = $true
    budgetSec        = $budgetSec
    elapsedMs        = 0
    dirs             = 0
    files            = 0
    excludedDirs     = 0
    excludedFiles    = 0
    exclude          = $excludeOut
    include          = $includeOut
    reparseSkipped   = 0
    accessDenied     = 0
    deniedPaths      = $denied
    ioErrors         = 0
    truncated        = $false
    pendingCount     = 0
    pendingSubtrees  = $pending
  }

  $faReparse = [System.IO.FileAttributes]::ReparsePoint
  $stack = New-Object System.Collections.Stack
  $stack.Push('')            # relative path; '' is the home root itself
  $truncated = $false

  while ($stack.Count -gt 0) {
    if ($sw.Elapsed.TotalSeconds -gt $budgetSec) { $truncated = $true; break }
    $curRel = [string]$stack.Pop()
    $curFull = if ($curRel) { $rootN + '\' + $curRel } else { $rootN }
    $label = if ($curRel) { $curRel } else { '<home root>' }

    $children = $null
    try {
      $children = (New-Object System.IO.DirectoryInfo($curFull)).GetFileSystemInfos()
    }
    catch [System.UnauthorizedAccessException] {
      $stats.accessDenied++
      $denied.Add($label)
      continue
    }
    catch {
      $stats.ioErrors++
      $denied.Add($label + ' (' + $_.Exception.GetType().Name + ')')
      continue
    }

    $budgetHit = $false
    foreach ($e in $children) {
      if ($sw.Elapsed.TotalSeconds -gt $budgetSec) { $budgetHit = $true; break }
      $name = $e.Name
      $rel = if ($curRel) { $curRel + '\' + $name } else { $name }

      # never follow junctions / symlinks: the linked tree would be walked twice
      # (or endlessly), and a linked-in target is not "inside the home".
      if (($e.Attributes -band $faReparse) -ne 0) {
        $stats.reparseSkipped++
        continue
      }

      $excluded = $exact.Contains($name)
      if (-not $excluded) {
        foreach ($w in $wild) { if ($name -like $w) { $excluded = $true; break } }
      }

      if ($e -is [System.IO.DirectoryInfo]) {
        if ($excluded -and -not ($incNames.Contains($name) -or $incPaths.Contains($rel))) {
          $stats.excludedDirs++
          continue
        }
        $stats.dirs++
        $entries.Add('D|' + $rel + '||' + $e.LastWriteTimeUtc.Ticks)
        $stack.Push($rel)
      }
      else {
        if ($excluded -and -not $incNames.Contains($name)) {
          $stats.excludedFiles++
          continue
        }
        $stats.files++
        $entries.Add('F|' + $rel + '|' + $e.Length + '|' + $e.LastWriteTimeUtc.Ticks)
      }
    }

    if ($budgetHit) {
      $truncated = $true
      $pending.Add($label + ' (partially walked)')
      break
    }
  }

  $stats.truncated = $truncated
  if ($truncated) {
    foreach ($it in $stack) {
      $r = [string]$it
      $pending.Add($(if ($r) { $r } else { '<home root>' }))
    }
    $stats.pendingCount = $pending.Count
    if ($pending.Count -gt 50) {
      $extra = $pending.Count - 50
      while ($pending.Count -gt 50) { $pending.RemoveAt(50) }
      $pending.Add('... and ' + $extra + ' more pending subtree(s)')
      $stats.pendingCount = $pending.Count
    }
  }

  $stats.elapsedMs = [long]$sw.Elapsed.TotalMilliseconds
  return [pscustomobject]@{ entries = $entries.ToArray(); stats = $stats }
}

# relative path (lower case) -> raw entry line; parsing is deferred to the diff
function Convert-DeepEntries([string[]]$lines) {
  $map = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::Ordinal)
  foreach ($ln in @($lines)) {
    if ([string]::IsNullOrEmpty($ln)) { continue }
    $i = $ln.IndexOf('|')
    $j = $ln.IndexOf('|', $i + 1)
    if ($i -lt 0 -or $j -lt 0) { continue }
    $rel = $ln.Substring($i + 1, $j - $i - 1)
    $map[$rel.ToLowerInvariant()] = $ln
  }
  return $map
}

function Compare-DeepScans($beforeDeep, $afterDeep, [switch]$suppressRemovals) {
  $diffs = New-Object 'System.Collections.Generic.List[string]'
  $b = Convert-DeepEntries $beforeDeep.entries
  $a = Convert-DeepEntries $afterDeep.entries
  $keys = New-Object 'System.Collections.Generic.List[string]'
  foreach ($k in $b.Keys) { $keys.Add($k) }
  foreach ($k in $a.Keys) { if (-not $b.ContainsKey($k)) { $keys.Add($k) } }
  $keys.Sort([System.StringComparer]::Ordinal)

  $tolTicks = [long]($DIR_MTIME_TOLERANCE_SEC * 10000000)
  foreach ($k in $keys) {
    $bl = $null
    $al = $null
    if ($b.ContainsKey($k)) { $bl = $b[$k] }
    if ($a.ContainsKey($k)) { $al = $a[$k] }

    if (-not $bl) {
      $x = $al.Split('|')
      $diffs.Add('deep ''' + $x[1] + ''': ADDED (type=' + $x[0] + ' size=' + $x[2] + ' mtime=' + (Format-Ticks $x[3]) + ')')
      continue
    }
    $y = $bl.Split('|')
    if (-not $al) {
      # a truncated walk cannot prove a file is gone, only that it was not reached
      if (-not $suppressRemovals) {
        $diffs.Add('deep ''' + $y[1] + ''': REMOVED (was type=' + $y[0] + ' size=' + $y[2] + ')')
      }
      continue
    }
    $x = $al.Split('|')
    if ($y[0] -ne $x[0]) {
      $diffs.Add('deep ''' + $y[1] + ''': type ' + $y[0] + ' -> ' + $x[0])
      continue
    }
    if ($y[0] -eq 'F' -and $y[2] -ne $x[2]) {
      $diffs.Add('deep ''' + $y[1] + ''': size ' + $y[2] + ' -> ' + $x[2])
    }
    if ($y[0] -eq 'D') {
      $d = [math]::Abs([long]$x[3] - [long]$y[3])
      if ($d -gt $tolTicks) {
        $diffs.Add('deep ''' + $y[1] + ''': mtime ' + (Format-Ticks $y[3]) + ' -> ' + (Format-Ticks $x[3]))
      }
    }
    elseif ($y[3] -ne $x[3]) {
      $diffs.Add('deep ''' + $y[1] + ''': mtime ' + (Format-Ticks $y[3]) + ' -> ' + (Format-Ticks $x[3]))
    }
  }
  return , $diffs
}

# ---- top-level / sensitive snapshot --------------------------------------
function Get-HomeSnapshot([string]$root, [string[]]$sens, [switch]$hashTop, [switch]$deep) {
  if (-not (Test-Path -LiteralPath $root -PathType Container)) {
    Fail "home root not found: '$root'"
  }
  $rootN = Norm $root

  $sensList = @()
  foreach ($n in $sens) {
    $p = Join-Path $rootN $n
    if (Test-Path -LiteralPath $p -PathType Leaf) {
      $f = Get-Item -LiteralPath $p -Force
      $sensList += [pscustomobject]@{
        name     = $n
        exists   = $true
        size     = [long]$f.Length
        mtimeUtc = $f.LastWriteTimeUtc.ToString('o')
        sha256_8 = (Get-Sha8 $p)
      }
    }
    else {
      $sensList += [pscustomobject]@{
        name     = $n
        exists   = $false
        size     = $null
        mtimeUtc = $null
        sha256_8 = $null
      }
    }
  }

  $top = @()
  foreach ($e in (Get-ChildItem -LiteralPath $rootN -Force -ErrorAction SilentlyContinue | Sort-Object Name)) {
    if ($IgnoreNames -contains $e.Name) { continue }
    $entry = [ordered]@{
      name = $e.Name
      type = if ($e.PSIsContainer) { 'D' } else { 'F' }
    }
    if ($hashTop -and -not $e.PSIsContainer) {
      $entry.size     = [long]$e.Length
      $entry.mtimeUtc = $e.LastWriteTimeUtc.ToString('o')
      $entry.sha256_8 = (Get-Sha8 $e.FullName)
    }
    $top += [pscustomobject]$entry
  }

  $snap = [ordered]@{
    schema       = 'dsh-sandbox-home-guard/2'
    homeRoot     = $rootN
    takenAtUtc   = (Get-Date).ToUniversalTime().ToString('o')
    hashTopLevel = [bool]$hashTop
    sensitive    = @($sensList)
    topLevel     = @($top)
    deep         = $null
  }

  if ($deep) {
    $scan = Get-DeepScan $rootN $script:_deepExclude $DeepInclude $DeepTimeBudgetSec
    $snap.deep = [ordered]@{
      enabled  = $true
      entries  = $scan.entries
      stats    = $scan.stats
    }
  }
  return [pscustomobject]$snap
}

function Compare-Snapshots($before, $after) {
  $diffs = New-Object System.Collections.Generic.List[string]

  if ($before.homeRoot -ne $after.homeRoot) {
    $diffs.Add("homeRoot: '$($before.homeRoot)' -> '$($after.homeRoot)'")
  }

  # sensitive files
  $bByName = @{}
  foreach ($s in $before.sensitive) { $bByName[$s.name] = $s }
  $aByName = @{}
  foreach ($s in $after.sensitive) { $aByName[$s.name] = $s }
  foreach ($n in (($bByName.Keys + $aByName.Keys) | Sort-Object -Unique)) {
    $b = $bByName[$n]; $a = $aByName[$n]
    if ((-not $b) -or (-not $b.exists)) {
      if ($a -and $a.exists) { $diffs.Add("sensitive '$n': appeared (size=$($a.size) mtime=$($a.mtimeUtc) sha256_8=$($a.sha256_8))") }
      continue
    }
    if ((-not $a) -or (-not $a.exists)) { $diffs.Add("sensitive '$n': disappeared (was size=$($b.size) sha256_8=$($b.sha256_8))"); continue }
    if ($b.size -ne $a.size)             { $diffs.Add("sensitive '$n': size $($b.size) -> $($a.size)") }
    if ($b.mtimeUtc -ne $a.mtimeUtc)     { $diffs.Add("sensitive '$n': mtime $($b.mtimeUtc) -> $($a.mtimeUtc)") }
    if ($b.sha256_8 -ne $a.sha256_8)     { $diffs.Add("sensitive '$n': sha256_8 $($b.sha256_8) -> $($a.sha256_8)") }
  }

  # top level names / types
  $bTop = @{}
  foreach ($t in $before.topLevel) { $bTop[$t.name] = $t }
  $aTop = @{}
  foreach ($t in $after.topLevel) { $aTop[$t.name] = $t }
  foreach ($n in (($bTop.Keys + $aTop.Keys) | Sort-Object -Unique)) {
    $b = $bTop[$n]; $a = $aTop[$n]
    if (-not $b) { $diffs.Add("top-level '$n': ADDED (type=$($a.type))"); continue }
    if (-not $a) { $diffs.Add("top-level '$n': REMOVED (was type=$($b.type))"); continue }
    if ($b.type -ne $a.type) { $diffs.Add("top-level '$n': type $($b.type) -> $($a.type)"); continue }
    if ($before.hashTopLevel -and $after.hashTopLevel -and $a.type -eq 'F') {
      if ($b.size -ne $a.size)         { $diffs.Add("top-level '$n': size $($b.size) -> $($a.size)") }
      if ($b.mtimeUtc -ne $a.mtimeUtc) { $diffs.Add("top-level '$n': mtime $($b.mtimeUtc) -> $($a.mtimeUtc)") }
      if ($b.sha256_8 -ne $a.sha256_8) { $diffs.Add("top-level '$n': sha256_8 $($b.sha256_8) -> $($a.sha256_8)") }
    }
  }
  return , $diffs
}

function Show-Snapshot($snap) {
  Write-Host "home root      : $($snap.homeRoot)"
  Write-Host "taken at (UTC) : $($snap.takenAtUtc)"
  Write-Host "schema         : $($snap.schema)"
  Write-Host "top-level items: $($snap.topLevel.Count)"
  Write-Host 'sensitive files:'
  foreach ($s in $snap.sensitive) {
    if ($s.exists) {
      Write-Host ("  {0,-20} size={1,-8} mtime={2} sha256_8={3}" -f $s.name, $s.size, $s.mtimeUtc, $s.sha256_8)
    }
    else {
      Write-Host ("  {0,-20} MISSING" -f $s.name) -ForegroundColor Yellow
    }
  }
}

# ---- honest coverage statement (copy this into the test report) ----------
function Show-Coverage($snap) {
  Write-Host ''
  Write-Host '================ 本次未覆盖范围 / UNCOVERED SCOPE OF THIS RUN ================' -ForegroundColor Cyan
  $d = $snap.deep
  if (-not $d -or -not $d.enabled) {
    Write-Host 'deep scan      : OFF (only top-level names + sensitive files were compared)'
    Write-Host 'NOT COVERED    : every subdirectory and file below the home root - a deep write'
    Write-Host '                 (e.g. home\.dsh\deep\a\b\c.txt) is invisible in this mode.'
    Write-Host '                 Re-run with -Deep to cover it.'
    Write-Host '==========================================================================' -ForegroundColor Cyan
    return
  }
  $s = $d.stats
  Write-Host ("deep scan root : {0}" -f $snap.homeRoot)
  Write-Host ("deep coverage  : {0} directories, {1} files compared (size + mtime, NOT hashed)" -f $s.dirs, $s.files)
  Write-Host ("mtime rule     : files exact; directories tolerated +/-{0}s (NTFS defers directory timestamp flush; entry add/remove is caught by the entry set)" -f $DIR_MTIME_TOLERANCE_SEC)
  Write-Host ("time budget    : {0}s, used {1}ms" -f $s.budgetSec, $s.elapsedMs)
  Write-Host 'NOT COVERED - excluded names (matched at any depth, directories and files):'
  if (@($s.exclude).Count -eq 0) { Write-Host '  (none)' }
  foreach ($n in @($s.exclude)) {
    $why = $DEEP_EXCLUDE_REASONS[$n]
    if (-not $why) { $why = 'user supplied -DeepExclude entry' }
    Write-Host ("  - {0,-12} : {1}" -f $n, $why)
  }
  Write-Host ("  ({0} directories and {1} files were skipped by this list)" -f $s.excludedDirs, $s.excludedFiles)
  if (@($s.include).Count -gt 0) {
    Write-Host ("forced include : {0}" -f (@($s.include) -join ', '))
  }
  Write-Host ("NOT COVERED - reparse points (junction / symlink, never followed): {0}" -f $s.reparseSkipped)
  Write-Host ("NOT COVERED - access-denied / unreadable directories: {0}" -f $s.accessDenied)
  foreach ($p in @($s.deniedPaths | Select-Object -First $MAX_PENDING_PRINT)) {
    Write-Host ("    denied: {0}" -f $p)
  }
  if (@($s.deniedPaths).Count -gt $MAX_PENDING_PRINT) {
    Write-Host ("    ... and {0} more" -f (@($s.deniedPaths).Count - $MAX_PENDING_PRINT))
  }
  if ($s.ioErrors -gt 0) {
    Write-Host ("NOT COVERED - unreadable due to IO errors: {0}" -f $s.ioErrors)
  }
  if ($s.truncated) {
    Write-Host ("NOT COVERED - BUDGET EXHAUSTED after {0}ms: {1} subtree(s) were NOT walked:" -f $s.elapsedMs, $s.pendingCount) -ForegroundColor Red
    foreach ($p in @($s.pendingSubtrees | Select-Object -First $MAX_PENDING_PRINT)) {
      Write-Host ("    not walked: {0}" -f $p) -ForegroundColor Red
    }
    if ($s.pendingCount -gt $MAX_PENDING_PRINT) {
      Write-Host ("    ... and {0} more (see pendingSubtrees in the snapshot JSON)" -f ($s.pendingCount - $MAX_PENDING_PRINT)) -ForegroundColor Red
    }
    Write-Host '  => this run CANNOT prove the home is clean; raise -DeepTimeBudgetSec or add -DeepExclude.' -ForegroundColor Red
  }
  else {
    Write-Host 'budget         : not reached - the whole tree above was walked'
  }
  Write-Host '==========================================================================' -ForegroundColor Cyan
}

# ---- no baseline: say what to run instead of a bare exit (DBOTS-147) -----
# DBOTS-147 ③ asked for exactly this: "-Mode end 找不到基线 -> 给可操作报错，而不是裸 exit 2".
# Exit 3 keeps it apart from a usage error (2), so a report can never mistake "the guard did
# not run" for "the guard ran and found something wrong".
function Show-MissingBaseline([string]$baselinePath, [string]$id, [string]$baselineDir) {
  $newScript = Join-Path $PSScriptRoot 'new-sandbox.ps1'
  $deepSwitch = if ($Deep) { " -Deep -DeepTimeBudgetSec $DeepTimeBudgetSec" } else { '' }
  $endSwitch = " -Mode end -TaskId $id$deepSwitch"
  if ($BaselineDir) { $endSwitch += " -BaselineDir '$baselineDir'" }
  $beginSwitch = " -Mode begin -TaskId $(if ($id) { $id } else { '<任务ID>' })$deepSwitch"
  if ($BaselineDir) { $beginSwitch += " -BaselineDir '$baselineDir'" }
  $idArg = if ($id) { $id } else { '<任务ID>' }

  Write-Host ''
  Write-Host '============== no baseline: this run has NO evidence ==============' -ForegroundColor Red
  Write-Host ("expected baseline : {0}" -f $baselinePath)
  Write-Host ("task id           : {0}" -f $(if ($id) { $id } else { '(none given - the generic home-baseline.json was expected)' }))
  Write-Host ("baseline folder   : {0}" -f $baselineDir)
  Write-Host ''
  Write-Host 'take the baseline first (either command, BEFORE the test), then run -Mode end again:' -ForegroundColor Yellow
  Write-Host ("  (1) powershell -NoProfile -File '{0}' {1}   # create the sandbox + baseline" -f $newScript, $idArg)
  Write-Host ("  (2) powershell -NoProfile -File '{0}' {1}   # baseline only (sandbox exists)" -f $PSCommandPath, $beginSwitch.TrimStart())

  $existing = @()
  if (Test-Path -LiteralPath $baselineDir -PathType Container) {
    $existing = @(Get-ChildItem -LiteralPath $baselineDir -Filter '*.home-baseline.json*' -Force -File -ErrorAction SilentlyContinue |
        Sort-Object -Property LastWriteTimeUtc -Descending)
  }
  Write-Host ''
  if ($existing.Count -eq 0) {
    Write-Host 'existing baselines in that folder: none (the folder is empty or does not exist)' -ForegroundColor Yellow
  }
  else {
    Write-Host ("existing baselines in that folder (newest {0} of {1}):" -f ([math]::Min(5, $existing.Count)), $existing.Count)
    foreach ($e in ($existing | Select-Object -First 5)) {
      Write-Host ("  {0}  {1}" -f $e.LastWriteTimeUtc.ToString('yyyy-MM-dd HH:mm:ss'), $e.Name)
    }
    Write-Host '  (times are UTC)'
  }
  if ($id) {
    $mine = @($existing | Where-Object { $_.Name -like "$id*.home-baseline.json*" })
    if ($mine.Count -eq 0) {
      Write-Host ("  => 任务 '{0}' 从没跑过 -Mode begin：没有以它开头的基线（<id>-rerunN 各自一份，不共享；用 -Round 跑的那轮请按 <id>-rerunN 收尾）" -f $id) -ForegroundColor Yellow
    }
    else {
      Write-Host ("  => a baseline for '{0}' does exist ({1}); -TaskId/BaselineDir differ from this run" -f $id, $mine[0].Name) -ForegroundColor Yellow
    }
  }
  Write-Host '==================================================================' -ForegroundColor Red
  Write-Host "report line: 守卫未生效（exit 3，无基线）-> 本次不能判为无写入" -ForegroundColor Yellow
}

# ---- baseline path -------------------------------------------------------
$homeN = Norm $HomeRoot
$BaselineDir = Norm $BaselineDir
$id = $null
if ($TaskId) {
  $norm = Get-NormalizedTaskId $TaskId
  if (-not $norm.id) { Fail $norm.error }
  $id = $norm.id
  if ($norm.changed) { Write-Host "[norm] TaskId '$TaskId' -> '$id'" -ForegroundColor Cyan }
}
if ($Baseline) { $Baseline = Norm $Baseline }
else {
  $baselineName = if ($id) { "$id.home-baseline.json" } else { 'home-baseline.json' }
  $Baseline = Norm (Join-Path $BaselineDir $baselineName)
}
if ($Baseline -ieq $homeN -or $Baseline.StartsWith($homeN + '\', [StringComparison]::OrdinalIgnoreCase)) {
  Fail "refused baseline path '$Baseline': inside the home directory"
}

# effective deep exclude list (-DeepExclude replaces the defaults completely)
$script:_deepExclude = if ($PSBoundParameters.ContainsKey('DeepExclude')) { @($DeepExclude) } else { $DEFAULT_DEEP_EXCLUDE }

switch ($Mode) {
  'once' {
    $snap = Get-HomeSnapshot $homeN $SensitiveFiles -hashTop:$HashTopLevel -deep:$Deep
    Show-Snapshot $snap
    Show-Coverage $snap
    Write-Host '[OK] snapshot taken (read-only, nothing written)'
    exit 0
  }

  'begin' {
    $snap = Get-HomeSnapshot $homeN $SensitiveFiles -hashTop:$HashTopLevel -deep:$Deep
    $dir = Split-Path -Parent $Baseline
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    ($snap | ConvertTo-Json -Depth 8) | Set-Content -LiteralPath $Baseline -Encoding UTF8
    Show-Snapshot $snap
    Show-Coverage $snap
    if ($Deep -and $snap.deep.stats.truncated) {
      Fail "baseline deep scan exceeded the $DeepTimeBudgetSec s budget - the baseline itself is incomplete, raise -DeepTimeBudgetSec"
    }
    Write-Host "[OK] baseline saved: $Baseline"
    exit 0
  }

  'end' {
    if (-not (Test-Path -LiteralPath $Baseline -PathType Leaf)) {
      Show-MissingBaseline $Baseline $id (Split-Path -Parent $Baseline)
      Fail 'the run has no evidence to compare against (exit 3)' 3
    }
    $before = (Get-Content -LiteralPath $Baseline -Raw -Encoding UTF8) | ConvertFrom-Json

    # schema gate: /1 baselines only carry top-level names, so they cannot answer a deep question
    $beforeSchema = [string]$before.schema
    if ($beforeSchema -ne 'dsh-sandbox-home-guard/2') {
      if ($Deep) {
        Fail ("baseline schema '{0}' is too old for a deep comparison: 基线版本过旧，请重拍 -> powershell -NoProfile -File assert-no-home-writes.ps1 -Mode begin -TaskId {1} -Deep -BaselineDir '{2}'" -f $beforeSchema, $id, $BaselineDir)
      }
      Write-Host ("[WARN] baseline schema '{0}' is the old top-level-only format; comparing top-level + sensitive files only" -f $beforeSchema) -ForegroundColor Yellow
    }

    if ($Deep) {
      $bd = $before.deep
      if (-not $bd -or -not $bd.enabled) {
        Fail ("the baseline has no deep scan: 基线版本过旧，请重拍 -> -Mode begin -TaskId {0} -Deep -BaselineDir '{1}' (existing baseline: {2})" -f $id, $BaselineDir, $Baseline)
      }
      $beforeEx = @($bd.stats.exclude | Sort-Object)
      $afterEx = @($script:_deepExclude | Sort-Object)
      if (($beforeEx -join ',') -ne ($afterEx -join ',')) {
        Write-Host ("[WARN] -DeepExclude differs from the baseline ({0} vs {1}); differences inside a newly covered or newly excluded area are not comparable" -f (($beforeEx -join ','), ($afterEx -join ','))) -ForegroundColor Yellow
      }
    }
    elseif ($before.deep -and $before.deep.enabled) {
      Write-Host '[WARN] the baseline contains a deep scan but -Deep was not passed: comparing top-level + sensitive files only' -ForegroundColor Yellow
    }

    $after = Get-HomeSnapshot $homeN $SensitiveFiles -hashTop:$HashTopLevel -deep:$Deep
    $diffs = Compare-Snapshots $before $after
    if ($Deep) {
      $partial = ($after.deep.stats.truncated -or $before.deep.stats.truncated)
      foreach ($d in (Compare-DeepScans $before.deep $after.deep -suppressRemovals:$partial)) { $diffs.Add($d) }
    }

    Show-Snapshot $after
    Show-Coverage $after
    Write-Host ''

    if ($diffs.Count -eq 0) {
      if ($Deep -and $partial) {
        Write-Host ("[FAIL] deep scan did not finish (budget {0}s): the uncovered part of the tree cannot be judged clean" -f $DeepTimeBudgetSec) -ForegroundColor Red
        exit 2
      }
      Write-Host "[OK] no change in $homeN since baseline ($($before.takenAtUtc))" -ForegroundColor Green
      Write-Host "[OK] baseline: $Baseline"
      exit 0
    }

    Write-Host "[FAIL] home directory changed since baseline ($($before.takenAtUtc)): $($diffs.Count) difference(s)" -ForegroundColor Red
    if ($Deep -and $partial) {
      Write-Host ("[WARN] the deep scan was incomplete (budget {0}s): 'removed' entries are suppressed, this list is partial" -f $DeepTimeBudgetSec) -ForegroundColor Yellow
    }
    $shown = 0
    foreach ($d in $diffs) {
      if ($shown -ge $MAX_DIFF_LINES) { Write-Host ("  ... and {0} more difference(s)" -f ($diffs.Count - $MAX_DIFF_LINES)) -ForegroundColor Red; break }
      Write-Host "  - $d" -ForegroundColor Red
      $shown++
    }
    Write-Host "[FAIL] a test wrote into the user home - stop and fix the test" -ForegroundColor Red
    exit 1
  }
}
