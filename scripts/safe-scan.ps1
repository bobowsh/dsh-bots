#Requires -Version 5.1
<#
  safe-scan.ps1  (DBOTS-155)
  Purpose : the ONLY allowed way to walk a large directory tree on this machine.

  Why a wrapper at all: a bare "Get-ChildItem -Recurse" on a drive root or a temp folder can sit
  for minutes, keep a powershell process alive in the background and burn CPU long after the
  caller gave up. Twice now a "quick look" left a shell spinning. The wrapper makes the cost
  explicit and bounded:

    -Scope <dir>          REQUIRED. A drive root (C:\, E:\) is refused: no full-disk walks.
    -TimeoutSeconds <n>   default 120. When it runs out the scan stops itself and says TRUNCATED.
    -MaxItems <n>         default 200000 entries. When it is reached: TRUNCATED.
    -Filter <pattern>     file filter (default *).
    -Depth <n>            optional limit, 0 = unlimited (still bounded by the two limits above).

  It always ends: bounded by time, bounded by item count, and it never runs in the background -
  the caller waits for the exit code.
    exit 0 complete        3 truncated (timeout or -MaxItems)        2 usage / refused scope

  Output: table (default) or -Json. With -Json the object carries truncated / truncationReason /
  elapsedSec / deniedDirs, so a caller can tell "clean" from "gave up early".

  Examples
    powershell -NoProfile -File scripts\safe-scan.ps1 -Scope E:\dsbot-work\sandbox
    powershell -NoProfile -File scripts\safe-scan.ps1 -Scope E:\tmp-verify -TimeoutSeconds 30 -Json
    powershell -NoProfile -File scripts\safe-scan.ps1 -Scope D:\Users\bobowsh -MaxItems 50000
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Scope,
  [int]$TimeoutSeconds = 120,
  [int]$MaxItems = 200000,
  [string]$Filter = '*',
  [int]$Depth = 0,
  [ValidateSet('table', 'json')][string]$Format = 'table',
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'

function Fail([string]$msg, [int]$code = 2) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit $code
}

if ($TimeoutSeconds -le 0) { Fail '-TimeoutSeconds must be > 0' }
if ($MaxItems -le 0) { Fail '-MaxItems must be > 0' }

# ---- refuse what this wrapper exists to prevent --------------------------
$full = $null
try { $full = [System.IO.Path]::GetFullPath($Scope).TrimEnd('\') } catch { Fail "invalid -Scope '$Scope'" }
if ($full -match '^[A-Za-z]:$') {
  Fail "refused -Scope '$full': a drive root is a full-disk walk. Pass the directory you actually need, or use -MaxItems/-TimeoutSeconds with a narrower scope."
}
if ($full -match '^[A-Za-z]:\\$') {
  Fail "refused -Scope '$full': a drive root is a full-disk walk."
}
if (-not (Test-Path -LiteralPath $full -PathType Container)) {
  Fail "-Scope '$full' is not a directory"
}

# ---- bounded walk --------------------------------------------------------
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$dirCount = 0
$fileCount = 0
$denied = New-Object System.Collections.ArrayList
$totalBytes = 0
$top = New-Object System.Collections.ArrayList
$truncated = $false
$truncationReason = ''
$queue = New-Object System.Collections.Queue
$queue.Enqueue([pscustomobject]@{ path = $full; depth = 0 })
$maxBytes = 0

while ($queue.Count -gt 0) {
  if ($sw.Elapsed.TotalSeconds -ge $TimeoutSeconds) { $truncated = $true; $truncationReason = 'timeout'; break }
  if ($fileCount -ge $MaxItems) { $truncated = $true; $truncationReason = 'max-items'; break }

  $item = $queue.Dequeue()
  $dirCount++
  $dir = $item.path
  $depth = [int]$item.depth

  $subDirs = @()
  try { $subDirs = @([System.IO.Directory]::EnumerateDirectories($dir)) }
  catch { [void]$denied.Add($dir) }

  $subFiles = @()
  try { $subFiles = @([System.IO.Directory]::EnumerateFiles($dir, $Filter)) }
  catch { if (-not @($denied).Contains($dir)) { [void]$denied.Add($dir) } }

  foreach ($f in $subFiles) {
    # bounded top-50 only: a 200k-entry walk must not build a 200k-object list in memory
    # (DBOTS-155 review finding - the whole tree used to be materialised)
    if ($fileCount -ge $MaxItems) { $truncated = $true; $truncationReason = 'max-items'; break }
    $len = -1
    try { $len = (New-Object System.IO.FileInfo($f)).Length } catch { }
    if ($len -gt 0) { $totalBytes += $len }
    if ($top.Count -lt 50) {
      [void]$top.Add([pscustomobject]@{ path = $f; length = $len })
    }
    else {
      $minIdx = 0
      for ($i = 1; $i -lt $top.Count; $i++) { if ($top[$i].length -lt $top[$minIdx].length) { $minIdx = $i } }
      if ($len -gt $top[$minIdx].length) { $top[$minIdx] = [pscustomobject]@{ path = $f; length = $len } }
    }
    $fileCount++
  }
  if ($truncated) { break }

  if ($Depth -le 0 -or ($depth + 1) -lt $Depth) {
    foreach ($d in $subDirs) { $queue.Enqueue([pscustomobject]@{ path = $d; depth = $depth + 1 }) }
  }
}

$sw.Stop()

$result = [ordered]@{
  scope            = $full
  startedAt        = (Get-Date).AddSeconds(-$sw.Elapsed.TotalSeconds).ToString('s')
  elapsedSec       = [math]::Round($sw.Elapsed.TotalSeconds, 2)
  timeoutSeconds   = $TimeoutSeconds
  maxItems         = $MaxItems
  filter           = $Filter
  depth            = $Depth
  dirs             = $dirCount
  files            = $fileCount
  totalBytes       = $totalBytes
  truncated        = $truncated
  truncationReason = $truncationReason
  deniedDirs       = @($denied)
  exitCode         = if ($truncated) { 3 } else { 0 }
}

# `topFiles` is a SAMPLE (50 largest); the real totals stay in dirs/files/totalBytes - do not
# overwrite `files` with it, or a reader would take 50 for the whole tree (DBOTS-155 review finding)
if ($Format -eq 'json') {
  $result.topFiles = @($top | Sort-Object -Property length -Descending | ForEach-Object { [ordered]@{ path = $_.path; length = $_.length } })
  $result.topFilesNote = '50 largest files only; dirs/files/totalBytes are the full result'
  $text = $result | ConvertTo-Json -Depth 5
  if ($OutFile) { [System.IO.File]::WriteAllText($OutFile, $text, (New-Object System.Text.UTF8Encoding($false))) }
  Write-Output $text
  exit $result.exitCode
}

Write-Host ''
Write-Host "safe scan: $full" -ForegroundColor Cyan
Write-Host ("  dirs {0}   files {1}   bytes {2:N0}   elapsed {3}s   limits: {4}s / {5} items" -f $dirCount, $fileCount, $totalBytes, $result.elapsedSec, $TimeoutSeconds, $MaxItems)
if (@($denied).Count -gt 0) {
  Write-Host ("  denied (not counted as empty): {0} dir(s), first: {1}" -f @($denied).Count, @($denied)[0]) -ForegroundColor DarkYellow
}
Write-Host ''
  $largest = @($top | Where-Object { $_.length -gt 0 } | Sort-Object -Property length -Descending | Select-Object -First 10)
if ($largest.Count -gt 0) {
  Write-Host '  largest files' -ForegroundColor Cyan
  foreach ($f in $largest) { Write-Host ("   {0,12:N0}  {1}" -f $f.length, $f.path) }
  Write-Host ''
}
if ($truncated) {
  Write-Host "TRUNCATED ($truncationReason) - 已截断: stopped by the $TimeoutSeconds s / $MaxItems item limit, this is NOT the whole tree" -ForegroundColor Yellow
  Write-Host "  narrow -Scope, raise -TimeoutSeconds/-MaxItems, or use -Depth to bound the walk" -ForegroundColor Yellow
  exit 3
}
Write-Host 'COMPLETE - the whole tree below -Scope was walked within the limits' -ForegroundColor Green
# table format writes no file, so it must not print an "[out ]" line (review observation 3)
if ($OutFile) {
  Write-Host "[warn] -OutFile is ignored for the table format; nothing was written to '$OutFile' (use -Json)" -ForegroundColor DarkYellow
}
exit 0
