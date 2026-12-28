#Requires -Version 5.1
<#
  selftest-sandbox.ps1  (DBOTS-138, extended by DBOTS-147)
  Repeatable self-test for new-sandbox.ps1 / assert-no-home-writes.ps1 / cleanup-sandbox.ps1.
  SAFE: it never writes into the real user home (except the guard probe inside
        selftest-home-guard.cjs, which is refused by the interceptor and verified).
  Usage: powershell -NoProfile -File selftest-sandbox.ps1 [-TaskId selftest-tjndst89g]
  Exit : 0 all checks passed | 1 a check failed
#>
[CmdletBinding()]
param([string]$TaskId = 'selftest-147')

$ErrorActionPreference = 'Continue'
$tools = Split-Path -Parent $MyInvocation.MyCommand.Path
$newSb = Join-Path $tools 'new-sandbox.ps1'
$guard = Join-Path $tools 'assert-no-home-writes.ps1'
$clean = Join-Path $tools 'cleanup-sandbox.ps1'
$sb = "E:\dsbot-work\sandbox\$TaskId"
$sb2 = "E:\dsbot-work\sandbox\$TaskId-rerun2"

$fail = 0
function Check([string]$name, [int]$actual, [int]$expected) {
  if ($actual -eq $expected) { Write-Host "[PASS] $name (exit $actual)" -ForegroundColor Green }
  else { Write-Host "[FAIL] ${name}: exit $actual, expected $expected" -ForegroundColor Red; $script:fail++ }
}
function CheckTrue([string]$name, [bool]$cond, [string]$extra = '') {
  if ($cond) { Write-Host "[PASS] $name $extra" -ForegroundColor Green }
  else { Write-Host "[FAIL] $name $extra" -ForegroundColor Red; $script:fail++ }
}

Write-Host '=== 0. clean start ==='
foreach ($d in @($sb, $sb2)) { if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force } }

Write-Host "`n=== 1. create (fresh): probe + guard + auto baseline ==="
$out1 = & powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId $TaskId 2>&1
$out1 | Out-Host
Check 'new-sandbox.ps1 (fresh)' $LASTEXITCODE 0
foreach ($d in 'home', 'userprofile', 'appdata\roaming', 'appdata\local', 'temp', 'work', 'env.ps1') {
  CheckTrue "exists: $d" (Test-Path -LiteralPath (Join-Path $sb $d))
}
CheckTrue 'isolation probe ran' (($out1 -join "`n") -match 'isolation probe')
CheckTrue 'GetFolderPath(UserProfile) reported as MISMATCH' (($out1 -join "`n") -match "\[MISMATCH\] GetFolderPath\('UserProfile'\)")
CheckTrue 'node guard armed' (($out1 -join "`n") -match '\[guard\] Node write interception ARMED')
CheckTrue 'env.ps1 carries NODE_OPTIONS' ((Get-Content -LiteralPath (Join-Path $sb 'env.ps1') -Raw) -match 'NODE_OPTIONS')
CheckTrue 'baseline taken automatically' (($out1 -join "`n") -match '\[base \] begin baseline saved')
CheckTrue 'baseline file on disk' (Test-Path -LiteralPath "E:\dsbot-work\sandbox\_guard\$TaskId.home-baseline.json")

Write-Host "`n=== 2. idempotent rerun ==="
$out2 = & powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId $TaskId -NoBaseline -NoEnvFile 2>&1
Check 'new-sandbox.ps1 (rerun)' $LASTEXITCODE 0
CheckTrue 'rerun created nothing' (-not (@($out2 | Where-Object { "$_" -match '^\[new \]' })).Count)

Write-Host "`n=== 3. multi-round: -Round 2 and odd characters are normalized, never rejected ==="
$out3 = & powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId $TaskId -Round 2 -NoBaseline 2>&1
Check 'new-sandbox.ps1 -Round 2' $LASTEXITCODE 0
CheckTrue 'rerun2 folder created' (Test-Path -LiteralPath $sb2)
$out4 = & powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId 'weird 1/2:id' -NoBaseline 2>&1
Check 'odd TaskId is normalized, not refused' $LASTEXITCODE 0
CheckTrue 'normalized folder created' (Test-Path -LiteralPath 'E:\dsbot-work\sandbox\weird-1-2-id') (($out4 -join ' ') -match '\[norm\]')
CheckTrue 'nothing created outside the sandbox' (-not (Test-Path -LiteralPath 'E:\dsbot-work\sandbox\..\weird 1')) 

Write-Host "`n=== 4. forbidden targets are still refused ==="
& powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId 'guard-probe' -Root 'D:\Users\bobowsh' | Out-Null
Check 'refuse Root=D:\Users\bobowsh' $LASTEXITCODE 1
CheckTrue 'nothing created in home' (-not (Test-Path -LiteralPath 'D:\Users\bobowsh\guard-probe'))
& powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId 'guard-probe' -Root 'D:\LinkBots\data\tmp' | Out-Null
Check 'refuse Root=D:\LinkBots' $LASTEXITCODE 1
CheckTrue 'nothing created in LinkBots' (-not (Test-Path -LiteralPath 'D:\LinkBots\data\tmp\guard-probe'))
& powershell -NoProfile -ExecutionPolicy Bypass -File $clean -TaskId 'x' -Path 'D:\Users\bobowsh' | Out-Null
Check 'cleanup refuses the real home' $LASTEXITCODE 2

Write-Host "`n=== 5. guard: fake home, clean -> corrupted -> clean ==="
$fake = Join-Path $sb 'work\fakehome'
New-Item -ItemType Directory -Path $fake -Force | Out-Null
Set-Content -LiteralPath (Join-Path $fake '.env') -Value 'A=1' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $fake '.credentials.yaml') -Value 'token: abc' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $fake '.anonymous-user-id') -Value 'id-123' -Encoding ASCII
New-Item -ItemType Directory -Path (Join-Path $fake '.dsh') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $fake 'Documents') -Force | Out-Null
$bl = Join-Path $sb 'work\fake-baseline.json'

& powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode begin -HomeRoot $fake -Baseline $bl | Out-Null
Check 'guard begin (fake home)' $LASTEXITCODE 0
& powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -HomeRoot $fake -Baseline $bl | Out-Null
Check 'guard end, no change' $LASTEXITCODE 0

Set-Content -LiteralPath (Join-Path $fake '.env') -Value 'A=2; LEAK=1' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $fake 'stray-write.txt') -Value 'oops' -Encoding ASCII
Remove-Item -LiteralPath (Join-Path $fake 'Documents') -Recurse -Force
& powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -HomeRoot $fake -Baseline $bl | Out-Host
Check 'guard end detects the bad test' $LASTEXITCODE 1
& powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -HomeRoot $fake -Baseline (Join-Path $sb 'work\nope.json') | Out-Null
Check 'guard end without a baseline -> exit 2 (evidence chain broken)' $LASTEXITCODE 2

Write-Host "`n=== 6. real home: baseline -> end must be clean (read-only) ==="
& powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -TaskId $TaskId | Out-Null
Check 'guard end (real home, no test ran)' $LASTEXITCODE 0

Write-Host "`n=== 7. cleanup: dry-run, then real deletion ==="
& powershell -NoProfile -ExecutionPolicy Bypass -File $clean -TaskId $TaskId -DryRun | Out-Null
Check 'cleanup -DryRun' $LASTEXITCODE 0
& powershell -NoProfile -ExecutionPolicy Bypass -File $clean -TaskId $TaskId -KeepBaseline | Out-Null
Check 'cleanup (real)' $LASTEXITCODE 0
CheckTrue 'sandbox gone' (-not (Test-Path -LiteralPath $sb))
CheckTrue 'baseline kept with -KeepBaseline' (Test-Path -LiteralPath "E:\dsbot-work\sandbox\_guard\$TaskId.home-baseline.json")

Write-Host "`n=== 8. final clean-up of this self-test ==="
foreach ($d in @($sb2, 'E:\dsbot-work\sandbox\weird-1-2-id')) {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $clean -Path $d -KeepBaseline | Out-Null
  CheckTrue "removed $d" (-not (Test-Path -LiteralPath $d))
}
Remove-Item -LiteralPath "E:\dsbot-work\sandbox\_guard\$TaskId.home-baseline.json" -Force -ErrorAction SilentlyContinue
foreach ($extra in @('weird-1-2-id.home-baseline.json', "$TaskId-rerun2.home-baseline.json")) {
  Remove-Item -LiteralPath (Join-Path 'E:\dsbot-work\sandbox\_guard' $extra) -Force -ErrorAction SilentlyContinue
}

Write-Host ''
if ($fail -eq 0) { Write-Host '[OK] all self-test checks passed' -ForegroundColor Green; exit 0 }
Write-Host "[FAIL] $fail check(s) failed" -ForegroundColor Red
exit 1
