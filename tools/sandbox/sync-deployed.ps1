#Requires -Version 5.1
<#
  sync-deployed.ps1  (DBOTS-147)
  Purpose : copy the sandbox tools from this repository to the live location the派单 texts point at
            (E:\dsbot-work\tools\), verifying sha256 before and after, with a backup.
  This keeps "what the repo says" and "what the bots actually run" from drifting apart.
  Exit: 0 nothing to do / synced | 1 mismatch after copy | 2 usage

  Examples:
    powershell -NoProfile -File tools\sandbox\sync-deployed.ps1            # dry run, prints the diff
    powershell -NoProfile -File tools\sandbox\sync-deployed.ps1 -Apply
#>
[CmdletBinding()]
param(
  # resolved below from $PSScriptRoot: in a param default $MyInvocation.MyCommand.Path is null
  # when the script is started with -File, which made the default fail before it could run
  [string]$Source,
  [string]$Dest = 'E:\dsbot-work\tools',
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'

if (-not $Source) { $Source = $PSScriptRoot }
if (-not $Source) { Write-Host '[FAIL] cannot determine the source folder: pass -Source <dir of tools\sandbox>' -ForegroundColor Red; exit 2 }

$files = @('new-sandbox.ps1', 'assert-no-home-writes.ps1', 'cleanup-sandbox.ps1', 'sandbox-common.ps1', 'sandbox-home-guard.cjs',
  'selftest-sandbox.ps1', 'selftest-home-guard.cjs', 'proto-acl-guard.ps1', 'SANDBOX-USAGE.md', 'ISOLATION.md', 'CHROMIUM109.md')
# sandbox-common.ps1 is dot-sourced by the three scripts: copying the scripts without it makes
# every one of them fail on a live machine ("cannot find sandbox-common.ps1"). Rollback for a
# file that did not exist before: delete it (Copy-Item back leaves nothing to restore).

function Sha([string]$p) {
  if (-not (Test-Path -LiteralPath $p)) { return '(missing)' }
  (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.Substring(0, 12)
}

if (-not (Test-Path -LiteralPath $Dest)) {
  Write-Host "[FAIL] destination not found: $Dest" -ForegroundColor Red
  exit 2
}

Write-Host "source: $Source"
Write-Host "dest  : $Dest"
Write-Host ''
$diff = @()
$missing = @()
foreach ($f in $files) {
  $s = Join-Path $Source $f
  $d = Join-Path $Dest $f
  if (-not (Test-Path -LiteralPath $s)) {
    # the docs live on their own branch: a source file that is absent here must never be
    # copied (and must never delete the live copy) - report it and move on
    $missing += $f
    Write-Host ("  {0,-5} {1,-26} not in this checkout - left alone" -f 'SKIP', $f) -ForegroundColor DarkYellow
    continue
  }
  $hs = Sha $s
  $hd = Sha $d
  $same = ($hs -eq $hd)
  $state = if ($same) { 'same' } elseif ($hd -eq '(missing)') { 'NEW' } else { 'DIFF' }
  if (-not $same) { $diff += $f }
  Write-Host ("  {0,-5} {1,-26} repo={2} live={3}" -f $state, $f, $hs, $hd)
}

Write-Host ''
if ($missing.Count) {
  Write-Host ("[warn] not present in the source checkout, live copies untouched: {0}" -f ($missing -join ', ')) -ForegroundColor DarkYellow
}
if ($diff.Count -eq 0) {
  Write-Host '[OK] live copies already match the repo' -ForegroundColor Green
  exit 0
}

if (-not $Apply) {
  Write-Host "[dry-run] would update: $($diff -join ', ')" -ForegroundColor Cyan
  Write-Host '[dry-run] re-run with -Apply' -ForegroundColor Cyan
  exit 0
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $Dest "_backup-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
foreach ($f in $diff) {
  $d = Join-Path $Dest $f
  if (Test-Path -LiteralPath $d) { Copy-Item -LiteralPath $d -Destination $backup -Force }
  Copy-Item -LiteralPath (Join-Path $Source $f) -Destination $d -Force
}
Write-Host "[OK] updated: $($diff -join ', ')" -ForegroundColor Green
Write-Host "[OK] previous versions in: $backup" -ForegroundColor Green

$bad = 0
foreach ($f in $diff) {
  $hs = Sha (Join-Path $Source $f)
  $hd = Sha (Join-Path $Dest $f)
  if ($hs -ne $hd) { Write-Host "[FAIL] $f sha mismatch: repo=$hs live=$hd" -ForegroundColor Red; $bad++ }
}
if ($bad -eq 0) {
  Write-Host '[OK] sha256 read-back matches for every copied file' -ForegroundColor Green
  Write-Host "[rollback] Copy-Item -LiteralPath '$backup\*' -Destination '$Dest' -Force" -ForegroundColor DarkGray
  exit 0
}
exit 1
