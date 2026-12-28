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

# DBOTS-147 review finding: -Root itself was unrestricted, so -Root 'E:\' built E:\<id>.
# Every sandbox must live under E:\dsbot-work\sandbox; the drive root, a user folder and a
# repository checkout are all refused and nothing is created.
& powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId 'root-probe-e' -Root 'E:\' | Out-Null
Check 'refuse Root=E:\ (drive root)' $LASTEXITCODE 1
CheckTrue 'nothing created at E:\root-probe-e' (-not (Test-Path -LiteralPath 'E:\root-probe-e'))
& powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId 'root-probe-users' -Root 'D:\Users' | Out-Null
Check 'refuse Root=D:\Users' $LASTEXITCODE 1
CheckTrue 'nothing created in D:\Users' (-not (Test-Path -LiteralPath 'D:\Users\root-probe-users'))
& powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId 'root-probe-repo' -Root 'E:\dsbot-work\dsh-bots' | Out-Null
Check 'refuse Root=<repository>' $LASTEXITCODE 1
CheckTrue 'nothing created in the repository' (-not (Test-Path -LiteralPath 'E:\dsbot-work\dsh-bots\root-probe-repo'))
& powershell -NoProfile -ExecutionPolicy Bypass -File $clean -TaskId 'x' -Root 'E:\' | Out-Null
Check 'cleanup refuses Root=E:\' $LASTEXITCODE 2
& powershell -NoProfile -ExecutionPolicy Bypass -File $clean -TaskId 'x' -Root 'D:\Users' | Out-Null
Check 'cleanup refuses Root=D:\Users' $LASTEXITCODE 2

Write-Host "`n=== 4b. a non-default -Root keeps its baseline beside itself (one shared helper) ==="
$altRoot = 'E:\dsbot-work\sandbox\_selftest-alt'
$altSb = Join-Path $altRoot $TaskId
$altGuard = Join-Path $altRoot '_guard'
$outAlt = & powershell -NoProfile -ExecutionPolicy Bypass -File $newSb -TaskId $TaskId -Root $altRoot -NoDeep 2>&1
Check 'new-sandbox.ps1 with -Root <subdir>' $LASTEXITCODE 0
CheckTrue 'baseline written under the given -Root' (Test-Path -LiteralPath (Join-Path $altGuard "$TaskId.home-baseline.json"))
& powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -TaskId $TaskId -BaselineDir $altGuard 2>&1 | Out-Null
Check 'guard end finds that baseline (-BaselineDir)' $LASTEXITCODE 0

Write-Host "`n=== 4c. cleanup order: a lock keeps the baseline until the tree is really gone ==="
$lockFile = Join-Path $altSb 'work\locked.bin'
Set-Content -LiteralPath $lockFile -Value 'held' -Encoding ASCII
$hold = [System.IO.File]::Open($lockFile, 'Open', 'Read', 'None')
try {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $clean -TaskId $TaskId -Root $altRoot -Attempts 1 2>&1 | Out-Null
  Check 'cleanup with a held file -> exit 1 (residue)' $LASTEXITCODE 1
  CheckTrue 'baseline survived the failed cleanup' (Test-Path -LiteralPath (Join-Path $altGuard "$TaskId.home-baseline.json"))
  & powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -TaskId $TaskId -BaselineDir $altGuard 2>&1 | Out-Null
  CheckTrue 'evidence survives: not "never ran" after a failed cleanup' ($LASTEXITCODE -ne 3)
}
finally { $hold.Close() }
& powershell -NoProfile -ExecutionPolicy Bypass -File $clean -TaskId $TaskId -Root $altRoot 2>&1 | Out-Null
Check 'cleanup after release' $LASTEXITCODE 0
CheckTrue 'baseline removed once the tree is gone' (-not (Test-Path -LiteralPath (Join-Path $altGuard "$TaskId.home-baseline.json")))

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
Write-Host "`n=== 5b. no baseline -> exit 3 with an actionable message (DBOTS-147 (3)) ==="
$noBl = Join-Path $sb 'work\nope.json'
$outNoBl = & powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -HomeRoot $fake -Baseline $noBl 2>&1
Check 'guard end without a baseline -> exit 3 (not a usage error)' $LASTEXITCODE 3
$txtNoBl = $outNoBl -join "`n"
CheckTrue 'exit 3 explains itself in one line' ($txtNoBl -match '\[FAIL\] the run has no evidence to compare against \(exit 3\)')
CheckTrue 'exit 3 prints the new-sandbox recovery command' ($txtNoBl -match 'new-sandbox\.ps1')
CheckTrue 'exit 3 prints the -Mode begin recovery command' ($txtNoBl -match '-Mode begin')
CheckTrue 'exit 3 prints the expected baseline path' ($txtNoBl -match [regex]::Escape($noBl))
CheckTrue 'exit 3 points at the baseline folder' ($txtNoBl -match [regex]::Escape((Split-Path -Parent $noBl)))

# a task id that never ran begin: the message must say so instead of leaving the reader guessing
$outNoId = & powershell -NoProfile -ExecutionPolicy Bypass -File $guard -Mode end -TaskId 'never-ran-begin-147' 2>&1
Check 'guard end for an id with no baseline -> exit 3' $LASTEXITCODE 3
$txtNoId = $outNoId -join "`n"
CheckTrue 'exit 3 lists existing baselines or says there are none' ($txtNoId -match 'existing baselines')
CheckTrue 'exit 3 does not claim rerun baselines are shared' (-not ($txtNoId -match '共用同一份'))
CheckTrue 'exit 3 says that this task never ran -Mode begin' ($txtNoId -match 'never-ran-begin-147.*从没跑过|从没跑过.*never-ran-begin-147')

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
foreach ($d in @($sb2, 'E:\dsbot-work\sandbox\weird-1-2-id', $altRoot)) {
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
