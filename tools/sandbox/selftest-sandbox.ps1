#Requires -Version 5.1
<#
  selftest-sandbox.ps1  (DBOTS-138, extended by DBOTS-147③)
  Repeatable self-test for new-sandbox.ps1 + assert-no-home-writes.ps1.
  SAFE: it never writes into the real user home. The "bad test writes into the
  home" case is simulated with a fake home directory inside the task sandbox.
  Usage: powershell -NoProfile -File selftest-sandbox.ps1 [-TaskId selftest-tjndst89g]
  Exit: 0 all checks passed, 1 a check failed.
#>
[CmdletBinding()]
param([string]$TaskId = 'selftest-tjndst89g')

$ErrorActionPreference = 'Continue'
$tools = Split-Path -Parent $MyInvocation.MyCommand.Path
$newSb = Join-Path $tools 'new-sandbox.ps1'
$guard = Join-Path $tools 'assert-no-home-writes.ps1'
$root = 'E:\dsbot-work\sandbox'
$sb = Join-Path $root $TaskId

$fail = 0
function Check([string]$name, [int]$actual, [int]$expected) {
  if ($actual -eq $expected) { Write-Host "[PASS] $name (exit $actual)" -ForegroundColor Green }
  else { Write-Host "[FAIL] ${name}: exit $actual, expected $expected" -ForegroundColor Red; $script:fail++ }
}
function Check-True([string]$name, [bool]$ok, [string]$detail = '') {
  if ($ok) { Write-Host "[PASS] $name" -ForegroundColor Green }
  else { Write-Host "[FAIL] $name $detail" -ForegroundColor Red; $script:fail++ }
}
function Clean([string]$id) {
  $p = Join-Path $root $id
  if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue }
  $b = Join-Path $root "_guard\$id.home-baseline.json"
  if (Test-Path -LiteralPath $b) { Remove-Item -LiteralPath $b -Force -ErrorAction SilentlyContinue }
}

# extra ids this selftest creates, all removed at the end
$extraIds = @("$TaskId-2", "$TaskId-rerun2", "$TaskId-nobase")
foreach ($id in (@($TaskId) + $extraIds)) { Clean $id }

Write-Host "=== 0. clean start ==="
Write-Host "sandbox exists before: $(Test-Path -LiteralPath $sb)"

Write-Host "`n=== 1. create (fresh) + baseline taken automatically ==="
& $newSb -TaskId $TaskId -Format powershell | Out-Host
Check 'new-sandbox.ps1 (fresh)' $LASTEXITCODE 0
foreach ($d in 'home', 'userprofile', 'appdata\roaming', 'appdata\local', 'temp', 'work', 'env.ps1') {
  $ok = Test-Path -LiteralPath (Join-Path $sb $d)
  Write-Host "  $(if ($ok) { '[PASS]' } else { '[FAIL]' }) exists: $d"
  if (-not $ok) { $fail++ }
}
$baselineFile = Join-Path $root "_guard\$TaskId.home-baseline.json"
Check-True 'baseline exists without calling -Mode begin' (Test-Path -LiteralPath $baselineFile) $baselineFile
$envText = Get-Content -LiteralPath (Join-Path $sb 'env.ps1') -Raw
Check-True 'env.ps1 warns about $HOME / Known Folder' ($envText -match 'Known Folder') ''

Write-Host "`n=== 2. idempotent rerun ==="
$out = & $newSb -TaskId $TaskId -NoEnvFile 2>&1
Check 'new-sandbox.ps1 (rerun)' $LASTEXITCODE 0
$newLines = @($out | Where-Object { "$_" -match '^\[new \]' })
if ($newLines.Count -eq 0) { Write-Host '[PASS] rerun created nothing ([reuse] only)' -ForegroundColor Green }
else { Write-Host "[FAIL] rerun created: $($newLines -join '; ')" -ForegroundColor Red; $fail++ }

Write-Host "`n=== 3. TaskId is normalized instead of refused ==="
& $newSb -TaskId "$TaskId (2)" -Format json | Out-Host
Check 'accepts "id (2)"' $LASTEXITCODE 0
Check-True 'normalized to "<id>-2"' (Test-Path -LiteralPath (Join-Path $root "$TaskId-2")) ''
Check-True 'its baseline is filed under the normalized id' (Test-Path -LiteralPath (Join-Path $root "_guard\$TaskId-2.home-baseline.json")) ''

Write-Host "`n=== 4. a -rerunN suffix shares one baseline ==="
& $newSb -TaskId "$TaskId-rerun2" | Select-Object -Last 3 | Out-Host
Check 'new-sandbox.ps1 (id-rerun2)' $LASTEXITCODE 0
Check-True 'suffix run reuses the base id baseline' (Test-Path -LiteralPath $baselineFile) ''
& $guard -Mode end -TaskId "$TaskId-rerun2" | Select-Object -Last 2 | Out-Host
Check 'guard end with the suffix id finds the baseline' $LASTEXITCODE 0

Write-Host "`n=== 5. forbidden targets must be refused ==="
& $newSb -TaskId 'guard-probe' -Root 'D:\Users\bobowsh' | Out-Host
Check 'refuse Root=D:\Users\bobowsh' $LASTEXITCODE 1
Check 'nothing created in home' ([int](Test-Path -LiteralPath 'D:\Users\bobowsh\guard-probe')) 0
& $newSb -TaskId '..\bobowsh' | Out-Host
Check 'refuse TaskId=..\bobowsh' $LASTEXITCODE 1
& $newSb -TaskId 'guard-probe' -Root 'D:\LinkBots\data\tmp' | Out-Host
Check 'refuse Root=D:\LinkBots' $LASTEXITCODE 1
Check 'nothing created in LinkBots' ([int](Test-Path -LiteralPath 'D:\LinkBots\data\tmp\guard-probe')) 0

Write-Host "`n=== 6. guard: fake home, clean -> corrupted -> clean ==="
$fake = Join-Path $sb 'work\fakehome'
New-Item -ItemType Directory -Path $fake -Force | Out-Null
Set-Content -LiteralPath (Join-Path $fake '.env') -Value 'A=1' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $fake '.credentials.yaml') -Value 'token: abc' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $fake '.anonymous-user-id') -Value 'id-123' -Encoding ASCII
New-Item -ItemType Directory -Path (Join-Path $fake '.dsh') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $fake 'Documents') -Force | Out-Null
$bl = Join-Path $sb 'work\fake-baseline.json'

& $guard -Mode begin -HomeRoot $fake -Baseline $bl | Out-Null
Check 'guard begin (fake home)' $LASTEXITCODE 0
& $guard -Mode end -HomeRoot $fake -Baseline $bl | Out-Null
Check 'guard end, no change' $LASTEXITCODE 0

Set-Content -LiteralPath (Join-Path $fake '.env') -Value 'A=2; LEAK=1' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $fake 'stray-write.txt') -Value 'oops' -Encoding ASCII
Remove-Item -LiteralPath (Join-Path $fake 'Documents') -Recurse -Force
& $guard -Mode end -HomeRoot $fake -Baseline $bl | Out-Host
Check 'guard end detects the bad test' $LASTEXITCODE 1

Remove-Item -LiteralPath (Join-Path $fake 'stray-write.txt') -Force
Set-Content -LiteralPath (Join-Path $fake '.env') -Value 'A=1' -Encoding ASCII
New-Item -ItemType Directory -Path (Join-Path $fake 'Documents') -Force | Out-Null
& $guard -Mode end -HomeRoot $fake -Baseline $bl | Out-Null
Check 'guard end after repair (top-level diff only, .env mtime still differs)' $LASTEXITCODE 1

Write-Host "`n=== 7. a missing baseline is actionable, not a bare exit 2 ==="
$missOut = & $guard -Mode end -TaskId "$TaskId-nobase" *>&1
Check 'guard end without a baseline' $LASTEXITCODE 3
$missText = ($missOut | Out-String)
Check-True 'it names new-sandbox.ps1' ($missText -match 'new-sandbox\.ps1') ''
Check-True 'it names -Mode begin' ($missText -match '-Mode begin') ''

Write-Host "`n=== 8. real home baseline: begin -> end must be clean (read-only) ==="
& $guard -Mode begin -TaskId $TaskId | Out-Null
Check 'guard begin (real home)' $LASTEXITCODE 0
& $guard -Mode end -TaskId $TaskId | Select-Object -Last 2 | Out-Host
Check 'guard end (real home, no test ran)' $LASTEXITCODE 0

Write-Host "`n=== 9. -Cleanup removes sandbox and baseline ==="
& $newSb -TaskId $TaskId -Cleanup | Out-Host
Check 'new-sandbox.ps1 -Cleanup' $LASTEXITCODE 0
Check 'sandbox removed' ([int](Test-Path -LiteralPath $sb)) 0
Check-True 'baseline removed' (-not (Test-Path -LiteralPath $baselineFile)) ''

Write-Host "`n=== 10. cleanup ==="
foreach ($id in (@($TaskId) + $extraIds + @("$TaskId-2", "$TaskId-rerun2"))) { Clean $id }

Write-Host ''
if ($fail -eq 0) { Write-Host '[OK] all self-test checks passed' -ForegroundColor Green; exit 0 }
Write-Host "[FAIL] $fail check(s) failed" -ForegroundColor Red
exit 1
