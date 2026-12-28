#Requires -Version 5.1
<#
  assert-no-home-writes.ps1  (DBOTS-138)
  Purpose : prove a test run did NOT write into the real user home.
            Read-only against the home directory: it never repairs, never deletes.
  Snapshot: - three sensitive files (size + mtime + sha256 first 8 chars)
            - the list of top-level names of the home directory
            - optional: size/mtime/sha256 of every top-level file (-HashTopLevel)
  Modes   : begin  -> take the baseline and save it as JSON
            end    -> take a new snapshot, diff against the baseline,
                      print every difference, exit 1 when anything changed
            once   -> print a snapshot only (no file written), exit 0
  Exit    : 0 clean | 1 difference found | 2 usage / IO problem

  Examples:
    powershell -NoProfile -File assert-no-home-writes.ps1 -Mode begin -TaskId tjndst89g
    powershell -NoProfile -File assert-no-home-writes.ps1 -Mode end   -TaskId tjndst89g
#>
[CmdletBinding()]
param(
  [ValidateSet('begin', 'end', 'once')][string]$Mode = 'once',
  [string]$TaskId,
  [string]$Baseline,
  [string]$HomeRoot = 'D:\Users\bobowsh',
  [string[]]$SensitiveFiles = @('.env', '.credentials.yaml', '.anonymous-user-id'),
  [string[]]$IgnoreNames = @(),
  [switch]$HashTopLevel
)

$ErrorActionPreference = 'Stop'

function Fail([string]$msg, [int]$code = 2) {
  Write-Host "[FAIL] $msg" -ForegroundColor Red
  exit $code
}

function Norm([string]$p) {
  return [System.IO.Path]::GetFullPath($p).TrimEnd('\')
}

function Get-Sha8([string]$path) {
  try {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash.Substring(0, 8)
  }
  catch {
    return 'ERR'
  }
}

function Get-HomeSnapshot([string]$root, [string[]]$sens, [switch]$hashTop) {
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

  return [pscustomobject]@{
    schema      = 'dsh-sandbox-home-guard/1'
    homeRoot    = $rootN
    takenAtUtc  = (Get-Date).ToUniversalTime().ToString('o')
    hashTopLevel = [bool]$hashTop
    sensitive   = @($sensList)
    topLevel    = @($top)
  }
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

# ---- baseline path -------------------------------------------------------
$homeN = Norm $HomeRoot
if ($Baseline) { $Baseline = Norm $Baseline }
else {
  $guardDir = 'E:\dsbot-work\sandbox\_guard'
  $name = if ($TaskId) { "$TaskId.home-baseline.json" } else { 'home-baseline.json' }
  $Baseline = Norm (Join-Path $guardDir $name)
}
if ($Baseline -ieq $homeN -or $Baseline.StartsWith($homeN + '\', [StringComparison]::OrdinalIgnoreCase)) {
  Fail "refused baseline path '$Baseline': inside the home directory"
}

switch ($Mode) {
  'once' {
    $snap = Get-HomeSnapshot $homeN $SensitiveFiles -hashTop:$HashTopLevel
    Show-Snapshot $snap
    Write-Host '[OK] snapshot taken (read-only, nothing written)'
    exit 0
  }

  'begin' {
    $snap = Get-HomeSnapshot $homeN $SensitiveFiles -hashTop:$HashTopLevel
    $dir = Split-Path -Parent $Baseline
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    ($snap | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $Baseline -Encoding UTF8
    Show-Snapshot $snap
    Write-Host "[OK] baseline saved: $Baseline"
    exit 0
  }

  'end' {
    if (-not (Test-Path -LiteralPath $Baseline -PathType Leaf)) {
      Fail "baseline not found: '$Baseline' (run -Mode begin before the test)"
    }
    $before = (Get-Content -LiteralPath $Baseline -Raw -Encoding UTF8) | ConvertFrom-Json
    $after = Get-HomeSnapshot $homeN $SensitiveFiles -hashTop:$HashTopLevel
    $diffs = Compare-Snapshots $before $after
    Show-Snapshot $after
    Write-Host ''
    if ($diffs.Count -eq 0) {
      Write-Host "[OK] no change in $homeN since baseline ($($before.takenAtUtc))" -ForegroundColor Green
      Write-Host "[OK] baseline: $Baseline"
      exit 0
    }
    Write-Host "[FAIL] home directory changed since baseline ($($before.takenAtUtc)): $($diffs.Count) difference(s)" -ForegroundColor Red
    foreach ($d in $diffs) { Write-Host "  - $d" -ForegroundColor Red }
    Write-Host "[FAIL] a test wrote into the user home - stop and fix the test" -ForegroundColor Red
    exit 1
  }
}
