#Requires -Version 5.1
<#
  proto-acl-guard.ps1  (DBOTS-147 #1, prototype A)
  Question: can a temporary read-only ACL on the user home be the write interceptor?
  Method  : the experiment is done on a FAKE home inside the sandbox (never the real one):
            apply a deny-write ACE, try every kind of write, then remove the ACE and try again.
  Verdict : printed at the end (see ISOLATION.md for the comparison table).
  Exit    : 0 experiment completed | 1 could not run (no ACL rights)
#>
[CmdletBinding()]
param([string]$Sandbox = $env:SANDBOX_ROOT)

$ErrorActionPreference = 'Continue'
if (-not $Sandbox) { $Sandbox = 'E:\dsbot-work\sandbox\acl-proto' }
$fake = Join-Path $Sandbox 'work\fakehome-acl'
if (Test-Path -LiteralPath $fake) { Remove-Item -LiteralPath $fake -Recurse -Force }
New-Item -ItemType Directory -Path (Join-Path $fake 'sub') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $fake 'existing.txt') -Value 'x' -Encoding ASCII

$me = "$env:USERDOMAIN\$env:USERNAME"
Write-Host "fake home : $fake"
Write-Host "identity  : $me"
Write-Host ''

function Try-Write([string]$label, [scriptblock]$action) {
  try { & $action; Write-Host ("  [writable] {0}" -f $label) -ForegroundColor Yellow; return 'writable' }
  catch { Write-Host ("  [blocked ] {0}  -> {1}" -f $label, $_.Exception.GetType().Name) -ForegroundColor Green; return 'blocked' }
}

Write-Host '--- baseline (no ACE) ---'
Try-Write 'new file in fake home' { Set-Content -LiteralPath (Join-Path $fake 'a.txt') -Value 'a' -ErrorAction Stop }
Try-Write 'new dir  in fake home' { New-Item -ItemType Directory -Path (Join-Path $fake 'd1') -ErrorAction Stop | Out-Null }
Try-Write 'append to existing' { Add-Content -LiteralPath (Join-Path $fake 'existing.txt') -Value 'y' -ErrorAction Stop }
Remove-Item -LiteralPath (Join-Path $fake 'a.txt'), (Join-Path $fake 'd1') -Force -Recurse -ErrorAction SilentlyContinue

Write-Host ''
Write-Host '--- applying deny-write ACE (this inherits into every child) ---'
$before = (Get-Acl -LiteralPath $fake).Sddl
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
  $me, 'Write,CreateFiles,CreateDirectories,AppendData,Delete', 'ContainerInherit,ObjectInherit', 'None', 'Deny')
$acl = Get-Acl -LiteralPath $fake
$acl.AddAccessRule($rule) | Out-Null
try {
  Set-Acl -LiteralPath $fake -AclObject $acl -ErrorAction Stop
  Write-Host '  ACE applied' -ForegroundColor Cyan
}
catch {
  Write-Host "  [FAIL] could not set the ACL: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host '  (this alone disqualifies the approach for an unprivileged test runner)' -ForegroundColor Yellow
  exit 1
}

$rw = Try-Write 'new file in fake home' { Set-Content -LiteralPath (Join-Path $fake 'a2.txt') -Value 'a' -ErrorAction Stop }
$rd = Try-Write 'new dir  in fake home' { New-Item -ItemType Directory -Path (Join-Path $fake 'd2') -ErrorAction Stop | Out-Null }
$ra = Try-Write 'append to existing file' { Add-Content -LiteralPath (Join-Path $fake 'existing.txt') -Value 'y' -ErrorAction Stop }
$rr = Try-Write 'read existing file' { Get-Content -LiteralPath (Join-Path $fake 'existing.txt') -ErrorAction Stop | Out-Null }

Write-Host ''
Write-Host '--- removing the ACE ---'
$acl2 = Get-Acl -LiteralPath $fake
$acl2.RemoveAccessRule($rule) | Out-Null
Set-Acl -LiteralPath $fake -AclObject $acl2
$after = (Get-Acl -LiteralPath $fake).Sddl
Write-Host ("  SDDL restored: {0}" -f ($before -eq $after))
$rw2 = Try-Write 'new file after restore' { Set-Content -LiteralPath (Join-Path $fake 'a3.txt') -Value 'a' -ErrorAction Stop }

Write-Host ''
Write-Host '--- verdict ---'
$blocksAll = ($rw -eq 'blocked') -and ($rd -eq 'blocked') -and ($ra -eq 'blocked') -and ($rr -eq 'writable')
Write-Host ("  blocks writes        : {0}" -f $blocksAll) -ForegroundColor Cyan
Write-Host ("  reads still work     : {0}" -f ($rr -eq 'writable')) -ForegroundColor Cyan
Write-Host ("  restorable           : {0}" -f ($after -eq $before -and $rw2 -eq 'writable')) -ForegroundColor Cyan
Write-Host '  side effects that make it unusable on the REAL home:' -ForegroundColor Yellow
Write-Host '    - it applies to the whole tree, so every running app (LinkBots, DSH host, editor,' -ForegroundColor Yellow
Write-Host '      the terminal) loses write access for the duration of the test;' -ForegroundColor Yellow
Write-Host '    - on Windows a deny ACE on D:\Users\bobowsh also blocks the user own work, and a' -ForegroundColor Yellow
Write-Host '      crash / Ctrl-C between Set-Acl and the restore leaves the home read-only;' -ForegroundColor Yellow
Write-Host '    - it needs the right to change the ACL of the home (owner usually has it, a' -ForegroundColor Yellow
Write-Host '      non-owner test account does not);' -ForegroundColor Yellow
Write-Host '    - it cannot be scoped to "only this test process".' -ForegroundColor Yellow
Write-Host ''
Write-Host '=> rejected as the default mechanism; kept as a documented prototype.' -ForegroundColor Magenta

Remove-Item -LiteralPath $fake -Recurse -Force -ErrorAction SilentlyContinue
exit 0
