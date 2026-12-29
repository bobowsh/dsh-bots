#Requires -Version 5.1
<#
  proc-health.ps1  (DBOTS-155)
  Purpose : one command that answers "is this machine leaking processes?" with a judgement and
            an exit code, so a scheduled sweep can be trusted instead of a human remembering to
            look. Default is READ-ONLY; -Apply only ever does two safe things.

  Collected
    * node.exe / cmd.exe totals
    * MCP instances, counted per CHAIN (cmd -> npx -> node ...): server-memory, @playwright/mcp,
      bucketed by age (<1h / 1-3h / 3-6h / >6h). Counting processes would triple-count one server;
      a chain is one instance.
    * DSH hosts: pid / port / parent / sandbox / start time / orphan (parent gone)
    * stuck one-shot shells: powershell/pwsh/cmd with >= -StuckCpuSeconds AND age >= -StuckMinutes
    * ownership of the watched ports 8525 / 7878 / 8641 / 8650 / 8613
    * page file in use

  Thresholds (breach -> exit 1)
    memory MCP chains > -McpMemoryMax (60)   playwright MCP chains > -McpPlaywrightMax (20)
    orphan hosts > 0                          stuck shells > 0
    node.exe total > -NodeTotalMax (200)      page file used > -PageFileMaxGB (20)

  -Apply may ONLY
    1. end a one-shot powershell/pwsh/cmd judged stuck (CPU + age).
  -Apply NEVER touches: LinkBots.exe, the main host, a running `node --test`, the PTC runtime,
  this script's own process chain.

  MCP COUNT IS REPORT ONLY - a script must never end MCP chains.
  Measured on this machine (tzoxrd0rr, DBOTS-155): ending 147 chains older than 1 h (148 targeted,
  587 processes cascaded, 0 missed) made the hosts reconnect inside 3 minutes with 130 fresh
  memory + 35 fresh playwright servers - node working set 2.3 GB -> 34 GB, available RAM
  18159 MB -> 1142 MB, ~3 min to fall back to 2.6 GB. Killing swaps cheap swapped-out processes
  for expensive warm ones: it makes the machine worse. The count is a WARNING only; collecting it
  needs a host restart (or an on-demand connection model), not a sweep.

  Output / exit
    table (default) | -Json | -Md | -OutFile <path> (write the json/md to a file too)
    0 no threshold breached | 1 breached | 2 usage | 4 a collector failed (result incomplete)
    -Fixture <json> feeds a synthetic process table (self-test of the judgement; -Apply is
    refused with a fixture because nothing real would be killed).

  Examples
    powershell -NoProfile -File scripts\proc-health.ps1
    powershell -NoProfile -File scripts\proc-health.ps1 -Md -OutFile E:\dsbot-work\tmp\health.md
    powershell -NoProfile -File scripts\proc-health.ps1 -Json
    powershell -NoProfile -File scripts\proc-health.ps1 -Apply -DryRun
    powershell -NoProfile -File scripts\proc-health.ps1 -Fixture tmp\health-fixture-bad.json
#>
[CmdletBinding()]
param(
  [ValidateSet('table', 'json', 'md')][string]$Format = 'table',
  [switch]$Json,
  [switch]$Md,
  [string]$OutFile,
  [switch]$Apply,
  [switch]$DryRun,
  [string]$Fixture,
  # self-test hook: pretend one collector failed, to prove a blind run exits 4 instead of 0
  # (only valid together with -Fixture)
  [string]$InjectCollectorError,
  [int]$McpMemoryMax = 60,
  [int]$McpPlaywrightMax = 20,
  [int]$NodeTotalMax = 200,
  [double]$PageFileMaxGB = 20,
  [int]$StuckCpuSeconds = 300,
  [int]$StuckMinutes = 30,
  [int]$MainPort = 8525,
  [int]$MobilePort = 7878,
  # comma/space separated on purpose: the same value can be handed to a child process unchanged
  [string]$WatchPorts = '8525,7878,8641,8650,8613',
  [string]$SandboxRoot = 'E:\dsbot-work\sandbox'
)

$ErrorActionPreference = 'Stop'

if ($Json) { $Format = 'json' }
if ($Md) { $Format = 'md' }

$collectErrors = New-Object System.Collections.ArrayList
$watchList = @($WatchPorts -split '[,\s]+' | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ })
if ($InjectCollectorError -and -not $Fixture) {
  Write-Host '[FAIL] -InjectCollectorError is a self-test hook and only valid together with -Fixture' -ForegroundColor Red
  exit 2
}
function Note-Error([string]$where, [string]$msg) {
  [void]$collectErrors.Add("${where}: $msg")
  Write-Host "[warn] collector '$where' failed: $msg" -ForegroundColor DarkYellow
}
if ($InjectCollectorError) { Note-Error $InjectCollectorError 'injected by -InjectCollectorError (self-test)' }

# ---- process table -------------------------------------------------------
function Convert-Row($r) {
  $created = $null
  if ($r.created) { try { $created = [datetime]$r.created } catch { $created = $null } }
  if (-not $created -and $r.CreationDate) { try { $created = [datetime]$r.CreationDate } catch { } }
  $cpu = 0.0
  foreach ($k in 'cpuSec', 'CpuSeconds') { if ($null -ne $r.$k) { $cpu = [double]$r.$k; break } }
  $pid_ = if ($null -ne $r.pid) { [int]$r.pid } else { [int]$r.ProcessId }
  $ppid = if ($null -ne $r.ppid) { [int]$r.ppid } else { [int]$r.ParentProcessId }
  $name = if ($r.name) { [string]$r.name } else { [string]$r.Name }
  $cmd = if ($null -ne $r.cmd) { [string]$r.cmd } else { [string]$r.CommandLine }
  $exe = if ($null -ne $r.exe) { [string]$r.exe } else { [string]$r.ExecutablePath }
  return [pscustomobject]@{ pid = $pid_; ppid = $ppid; name = $name; cmd = $cmd; exe = $exe; created = $created; cpuSec = $cpu }
}

function Get-Table {
  if ($Fixture) {
    if (-not (Test-Path -LiteralPath $Fixture -PathType Leaf)) { throw "fixture not found: $Fixture" }
    $raw = Get-Content -LiteralPath $Fixture -Raw -Encoding UTF8
    $obj = $raw | ConvertFrom-Json
    $list = if ($obj.processes) { @($obj.processes) } else { @($obj) }
    $out = New-Object System.Collections.ArrayList
    foreach ($r in $list) { [void]$out.Add((Convert-Row $r)) }
    return $out.ToArray()
  }
  $out = New-Object System.Collections.ArrayList
  foreach ($r in @(Get-CimInstance Win32_Process -ErrorAction Stop |
      Select-Object ProcessId, ParentProcessId, Name, CreationDate, CommandLine, ExecutablePath, UserModeTime, KernelModeTime)) {
    $cpu = 0.0
    if ($null -ne $r.UserModeTime -and $null -ne $r.KernelModeTime) { $cpu = [double](($r.UserModeTime + $r.KernelModeTime) / 10000000.0) }
    [void]$out.Add([pscustomobject]@{
        pid = [int]$r.ProcessId; ppid = [int]$r.ParentProcessId; name = [string]$r.Name; cmd = [string]$r.CommandLine
        exe = [string]$r.ExecutablePath; created = $r.CreationDate; cpuSec = [math]::Round($cpu, 1)
      })
  }
  return $out.ToArray()
}

$now = Get-Date
$table = @()
try { $table = Get-Table } catch { Note-Error 'process table' $_.Exception.Message }

$byPid = @{}
foreach ($p in $table) { $byPid[$p.pid] = $p }

function Test-Alive([int]$ProcessId) {
  if ($ProcessId -le 0) { return $false }
  if ($Fixture) { return $byPid.ContainsKey($ProcessId) }
  return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

function Age-Minutes($proc) {
  if (-not $proc -or -not $proc.created) { return -1 }
  try { return [int]($now - [datetime]$proc.created).TotalMinutes } catch { return -1 }
}

# ancestors(pids) that still exist, nearest first
function Get-Ancestry([int]$ProcessId, [int]$Max = 16) {
  $out = New-Object System.Collections.ArrayList
  $cur = $byPid[$ProcessId]
  $hops = 0
  while ($cur -and $hops -lt $Max) {
    $parent = $byPid[[int]$cur.ppid]
    if (-not $parent) { break }
    [void]$out.Add($parent)
    $cur = $parent
    $hops++
  }
  return $out.ToArray()
}

# ---- ports ---------------------------------------------------------------
$listenByPid = @{}
$portsInfo = @{}
try {
  $conns = @(Get-NetTCPConnection -ErrorAction Stop)
  foreach ($c in $conns) {
    if ([string]$c.State -eq 'Listen') {
      if (-not $listenByPid.ContainsKey([int]$c.OwningProcess)) { $listenByPid[[int]$c.OwningProcess] = New-Object System.Collections.ArrayList }
      [void]$listenByPid[[int]$c.OwningProcess].Add([int]$c.LocalPort)
    }
    $lp = [int]$c.LocalPort
    if (-not $portsInfo.ContainsKey($lp)) {
      $portsInfo[$lp] = [pscustomobject]@{ port = $lp; listening = $false; listenPids = @(); established = 0; other = 0 }
    }
    $pi = $portsInfo[$lp]
    switch ([string]$c.State) {
      'Listen' { $pi.listening = $true; $pi.listenPids = @($pi.listenPids) + [int]$c.OwningProcess }
      'Established' { $pi.established++ }
      default { $pi.other++ }
    }
  }
}
catch { Note-Error 'tcp table' $_.Exception.Message }
if ($Fixture) { $listenByPid = @{}; $portsInfo = @{} }

# ---- MCP chains ----------------------------------------------------------
function Get-Chains([scriptblock]$match) {
  $matched = @{}
  foreach ($p in $table) { if ($p.cmd -and (& $match $p.cmd)) { $matched[$p.pid] = $true } }
  $chains = @{}
  foreach ($pid_ in @($matched.Keys)) {
    $cur = $byPid[$pid_]
    $seen = @{}
    while ($cur -and ($matched.ContainsKey([int]$cur.ppid)) -and (-not $seen.ContainsKey([int]$cur.ppid))) {
      $seen[[int]$cur.ppid] = $true
      $cur = $byPid[[int]$cur.ppid]
    }
    if (-not $chains.ContainsKey([int]$cur.pid)) { $chains[[int]$cur.pid] = New-Object System.Collections.ArrayList }
    [void]$chains[[int]$cur.pid].Add($byPid[$pid_])
  }
  $out = New-Object System.Collections.ArrayList
  foreach ($rootPid in @($chains.Keys)) {
    $procs = $chains[$rootPid]
    $root = $byPid[$rootPid]
    $oldest = $root
    foreach ($p in $procs) { if ((Age-Minutes $p) -gt (Age-Minutes $oldest)) { $oldest = $p } }
    $anchor = $byPid[[int]$root.ppid]
    $ancestry = Get-Ancestry $rootPid
    [void]$out.Add([pscustomobject]@{
        rootPid = $rootPid
        pids    = @($procs | ForEach-Object { $_.pid })
        count   = $procs.Count
        ageMin  = (Age-Minutes $oldest)
        anchor  = $anchor
        ancestry = $ancestry
        root    = $root
      })
  }
  return $out.ToArray()
}

$memChains = @()
$pwChains = @()
try { $memChains = @(Get-Chains { param($c) $c -match 'server-memory' }) } catch { Note-Error 'mcp memory chains' $_.Exception.Message }
try { $pwChains = @(Get-Chains { param($c) $c -match '@playwright[/\\]mcp|playwright-mcp' }) } catch { Note-Error 'mcp playwright chains' $_.Exception.Message }

function Bucket([int]$ageMin) {
  if ($ageMin -lt 0) { return 'unknown' }
  if ($ageMin -lt 60) { return '<1h' }
  if ($ageMin -lt 180) { return '1-3h' }
  if ($ageMin -lt 360) { return '3-6h' }
  return '>6h'
}
function Get-Buckets($chains) {
  $b = [ordered]@{ '<1h' = 0; '1-3h' = 0; '3-6h' = 0; '>6h' = 0; 'unknown' = 0 }
  foreach ($c in $chains) { $b[(Bucket $c.ageMin)]++ }
  return $b
}

# ---- DSH hosts -----------------------------------------------------------
$isHostCmd = { param($c) ($c -match '\\@deepseek-ai\\dsh\\lib\\bin\.js') -or ($c -match 'dsh\\lib\\bin\.js') }
$hosts = New-Object System.Collections.ArrayList
$seenHosts = @{}
foreach ($p in $table) {
  # a host is a node process running the dsh entry point - NOT the powershell (or launcher)
  # whose command line merely mentions that path
  if ($p.name -ine 'node.exe') { continue }
  # the dsh subprocess runner carries the host command line as its own argument - not a host
  if ($p.cmd -match 'dsh-subprocess-local|runner\.js') { continue }
  if (-not ($p.cmd -and (& $isHostCmd $p.cmd))) { continue }
  $port = 0
  if ($p.cmd -match '--port\s+(\d+)') { $port = [int]$matches[1] }
  $listenPorts = @()
  if ($listenByPid.ContainsKey($p.pid)) { $listenPorts = @($listenByPid[$p.pid]) }
  if ($port -le 0 -and $listenPorts.Count -gt 0) { $port = ($listenPorts | Where-Object { $_ -ne $MainPort } | Sort-Object | Select-Object -First 1) }
  $parent = $byPid[$p.ppid]
  $parentAlive = Test-Alive $p.ppid
  $sandbox = ''
  if (($p.exe + ' ' + $p.cmd) -match '(E:\\dsbot-work\\sandbox\\[A-Za-z0-9._-]+)') { $sandbox = $matches[1] }
  [void]$hosts.Add([pscustomobject]@{
      pid         = $p.pid
      port        = $port
      parentPid   = $p.ppid
      parentName  = if ($parent) { $parent.name } else { '' }
      parentAlive = $parentAlive
      sandbox     = $sandbox
      startedAt   = $p.created
      ageMin      = (Age-Minutes $p)
      orphan      = (-not $parentAlive)
      cpuSec      = $p.cpuSec
      isMain      = ($port -eq $MainPort)
      listenPorts = $listenPorts
    })
  $seenHosts[$p.pid] = $true
}
$hostPids = @{}
foreach ($h in $hosts) { $hostPids[$h.pid] = $true }
$orphanHosts = @($hosts | Where-Object { $_.orphan })

# hosts that a sandbox left behind but that do not expose a port are still leaks - report them
# through the registry if a registry exists
$registryHosts = @()
$registryPath = Join-Path $SandboxRoot '_hosts.json'
if (Test-Path -LiteralPath $registryPath -PathType Leaf) {
  try {
    foreach ($h in @((Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8 | ConvertFrom-Json).hosts)) { $registryHosts += $h }
  }
  catch { Note-Error 'sandbox host registry' $_.Exception.Message }
}

# ---- protected / stuck ---------------------------------------------------
$selfChain = @{}
$selfChain[$PID] = $true
foreach ($a in (Get-Ancestry $PID)) { $selfChain[[int]$a.pid] = $true }

$mainHostPids = @($hosts | Where-Object { $_.isMain } | ForEach-Object { $_.pid })

function Test-Protected($proc) {
  if (-not $proc) { return 'unknown process' }
  if ($proc.name -ieq 'LinkBots.exe') { return 'LinkBots.exe (the user shell)' }
  if ($selfChain.ContainsKey([int]$proc.pid)) { return 'this script / its parent chain' }
  if ($mainHostPids -contains [int]$proc.pid) { return "main DSH host on port $MainPort" }
  if ($proc.cmd -match '\s--test(\s|$)') { return 'node --test (a running test)' }
  if ($proc.cmd -match '(?i)ptc') { return 'PTC runtime' }
  return $null
}

$stuck = New-Object System.Collections.ArrayList
foreach ($p in $table) {
  if ($p.name -notmatch '^(powershell|pwsh|cmd)\.exe$') { continue }
  if ($p.cpuSec -lt $StuckCpuSeconds) { continue }
  $age = Age-Minutes $p
  if ($age -lt $StuckMinutes) { continue }
  if ($selfChain.ContainsKey([int]$p.pid)) { continue }
  $prot = Test-Protected $p
  [void]$stuck.Add([pscustomobject]@{
      pid = $p.pid; name = $p.name; cpuSec = $p.cpuSec; ageMin = $age
      cmd = if ($p.cmd.Length -gt 120) { $p.cmd.Substring(0, 120) + '...' } else { $p.cmd }
      protectedReason = $prot
    })
}
$stuckActionable = @($stuck | Where-Object { -not $_.protectedReason })

# ---- page file -----------------------------------------------------------
$pageFileGB = -1
if ($Fixture) {
  # a fixture describes a synthetic process table only; the page file is a live-machine fact and
  # would make the judgement non-deterministic
  $pageFileGB = -1
}
else { try {
  $pf = @(Get-CimInstance Win32_PageFileUsage -ErrorAction Stop)
  if ($pf.Count -gt 0) {
    $usedMB = 0.0
    foreach ($f in $pf) { $usedMB += [double]$f.CurrentUsage }
    $pageFileGB = [math]::Round($usedMB / 1024, 1)
  }
}
catch { Note-Error 'page file' $_.Exception.Message } }

# ---- thresholds ----------------------------------------------------------
$nodeTotal = @($table | Where-Object { $_.name -ieq 'node.exe' }).Count
$cmdTotal = @($table | Where-Object { $_.name -ieq 'cmd.exe' }).Count

$checks = New-Object System.Collections.ArrayList
function Add-Check([string]$name, $value, $limit, [string]$unit, [string]$compare) {
  $hint = ''
  if ($name -match '^mcp-') { $hint = 'report only - reclaim by restarting the host, never by a script' }
  $breach = $false
  switch ($compare) {
    'gt' { $breach = ($value -gt $limit) }
    'ne' { $breach = ($value -ne $limit) }
  }
  [void]$checks.Add([pscustomobject]@{
      name = $name; value = $value; limit = $limit; unit = $unit; compare = $compare
      breach = $breach
      hint = $hint
      text = ("{0} = {1}{2} (limit {3}{4})" -f $name, $value, $unit, $(if ($compare -eq 'gt') { ' > ' } else { ' != ' }), "$limit$unit")
    })
}
Add-Check 'mcp-server-memory chains' $memChains.Count $McpMemoryMax '' 'gt'
Add-Check 'mcp-playwright chains' $pwChains.Count $McpPlaywrightMax '' 'gt'
Add-Check 'orphan DSH hosts' $orphanHosts.Count 0 '' 'gt'
Add-Check 'stuck one-shot shells' $stuckActionable.Count 0 '' 'gt'
Add-Check 'node.exe total' $nodeTotal $NodeTotalMax '' 'gt'
Add-Check 'page file used' $pageFileGB $PageFileMaxGB ' GB' 'gt'

# ---- apply ---------------------------------------------------------------
$applied = New-Object System.Collections.ArrayList
$applySkipped = New-Object System.Collections.ArrayList
# -OutFile only means something for -Json / -Md; say so instead of printing a path nothing went to
if ($OutFile -and $Format -eq 'table') {
  Write-Host "[warn] -OutFile is ignored for the table format; use -Json or -Md (nothing was written to '$OutFile')" -ForegroundColor DarkYellow
}
if ($Apply) {
  if ($Fixture) {
    Write-Host '[FAIL] -Apply together with -Fixture is refused: a fixture is a judgement test, it must never kill anything' -ForegroundColor Red
    exit 2
  }
  # 1. MCP chains are REPORT ONLY - deliberately not killed.
  # Measured on this machine (DBOTS-155 / tzoxrd0rr): ending 147 chains older than 1 h (148 targeted,
  # 587 processes cascaded, 0 missed) made the hosts reconnect within 3 minutes and spawn 130 fresh
  # memory + 35 fresh playwright servers: node working set 2.3 GB -> 34 GB, available RAM
  # 18159 MB -> 1142 MB at the low point, ~3 min to fall back to 2.6 GB. Killing swaps cheap
  # swapped-out processes for expensive warm ones, so it is a countermeasure that makes the machine
  # worse. MCP count is a WARNING (threshold) only; the fix is a host restart or an on-demand
  # connection model - never a script sweep.
  $mcpProcTotal = (@($memChains | ForEach-Object { $_.pids }) + @($pwChains | ForEach-Object { $_.pids })).Count
  if (($memChains.Count + $pwChains.Count) -gt 0) {
    [void]$applySkipped.Add(("MCP chains: {0} chains / {1} proc - report only, never ended by a script (reclaim by restarting the host)" -f ($memChains.Count + $pwChains.Count), $mcpProcTotal))
  }
  # 2. stuck one-shot shells (powershell / pwsh / cmd): the only proactive kill left
  foreach ($s in @($stuckActionable | Where-Object { $_.name -match 'powershell|pwsh|cmd' })) {
    if ($DryRun) {
      [void]$applied.Add("WOULD END stuck $($s.name) pid $($s.pid) (cpu $($s.cpuSec)s, age $($s.ageMin)m)")
      Write-Host "[dry ] would end stuck $($s.name) pid $($s.pid)" -ForegroundColor Cyan
      continue
    }
    try {
      Stop-Process -Id $s.pid -Force -ErrorAction Stop
      $alive = [bool](Get-Process -Id $s.pid -ErrorAction SilentlyContinue)
      [void]$applied.Add("stuck $($s.name) pid $($s.pid) (cpu $($s.cpuSec)s, age $($s.ageMin)m): killed, alive=$alive")
      Write-Host "[kill] stuck $($s.name) pid $($s.pid) (cpu $($s.cpuSec)s)" -ForegroundColor Yellow
    }
    catch { [void]$applySkipped.Add("stuck pid $($s.pid) - $($_.Exception.Message)") }
  }
  if (-not $DryRun) {
    # The exit code must describe the machine AFTER the sweep, not before it. Re-running this
    # script as a child process (instead of re-collecting half of the numbers in place) keeps a
    # single analysis path: the logs printed above say what was ended, the child says what is left.
    Write-Host ''
    Write-Host "[apply] ended $($applied.Count), kept $($applySkipped.Count) - re-running the report" -ForegroundColor Cyan
    $childArgs = @(
      '-Format', $Format,
      '-McpMemoryMax', "$McpMemoryMax", '-McpPlaywrightMax', "$McpPlaywrightMax",
      '-NodeTotalMax', "$NodeTotalMax", '-PageFileMaxGB', "$PageFileMaxGB",
      '-StuckCpuSeconds', "$StuckCpuSeconds", '-StuckMinutes', "$StuckMinutes",
      '-MainPort', "$MainPort", '-MobilePort', "$MobilePort",
      '-SandboxRoot', $SandboxRoot,
      '-WatchPorts', (($watchList | Sort-Object -Unique) -join ',')
    )
    if ($OutFile) { $childArgs += @('-OutFile', $OutFile) }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath @childArgs
    exit $LASTEXITCODE
  }
}

$breaches = @($checks | Where-Object { $_.breach })
$exitCode = 0
# A failed collector means the judgement is blind in that area - a scheduled alarm must not read
# "I could not look" as "healthy". exit 4 wins over exit 1 so the caller sees "incomplete" first
# (DBOTS-155 review finding: the tcp table / page file / registry failures only printed a warning).
if ($collectErrors.Count -gt 0) { $exitCode = 4 }
elseif ($breaches.Count -gt 0) { $exitCode = 1 }

# ---- output --------------------------------------------------------------
$memBuckets = Get-Buckets $memChains
$pwBuckets = Get-Buckets $pwChains
$portRows = New-Object System.Collections.ArrayList
foreach ($port in @($watchList | Sort-Object -Unique)) {
  $info = $portsInfo[$port]
  $ownerPid = 0; $ownerName = ''
  if ($info -and @($info.listenPids).Count -gt 0) {
    $ownerPid = [int]@($info.listenPids)[0]
    if ($byPid[$ownerPid]) { $ownerName = $byPid[$ownerPid].name }
  }
  $hostRec = $hosts | Where-Object { $_.pid -eq $ownerPid } | Select-Object -First 1
  [void]$portRows.Add([pscustomobject]@{
      port = $port
      listening = if ($info) { $info.listening } else { $false }
      ownerPid = $ownerPid
      ownerName = $ownerName
      established = if ($info) { $info.established } else { 0 }
      inSandbox = if ($hostRec -and $hostRec.sandbox) { $hostRec.sandbox } else { '' }
    })
}

$report = [ordered]@{
  generatedAt   = $now.ToString('s')
  host          = $env:COMPUTERNAME
  fixture       = [bool]$Fixture
  mode          = if ($Apply) { if ($DryRun) { 'apply-dry-run' } else { 'apply' } } else { 'report' }
  totals        = [ordered]@{ processes = $table.Count; node = $nodeTotal; cmd = $cmdTotal; powershell = @($table | Where-Object { $_.name -match '^(powershell|pwsh)\.exe$' }).Count }
  mcp           = [ordered]@{
    memory     = [ordered]@{ chains = $memChains.Count; processes = (@($memChains | ForEach-Object { $_.pids }).Count); buckets = $memBuckets }
    playwright = [ordered]@{ chains = $pwChains.Count; processes = (@($pwChains | ForEach-Object { $_.pids }).Count); buckets = $pwBuckets }
  }
  hosts         = @($hosts | Sort-Object -Property port | ForEach-Object {
      [ordered]@{ pid = $_.pid; port = $_.port; parentPid = $_.parentPid; parentName = $_.parentName; parentAlive = $_.parentAlive
        sandbox = $_.sandbox; startedAt = if ($_.startedAt) { ([datetime]$_.startedAt).ToString('s') } else { '' }
        ageMin = $_.ageMin; orphan = $_.orphan; cpuSec = $_.cpuSec; isMain = $_.isMain }
    })
  orphanHosts   = @($orphanHosts | ForEach-Object { [ordered]@{ pid = $_.pid; port = $_.port; parentPid = $_.parentPid; sandbox = $_.sandbox; startedAt = if ($_.startedAt) { ([datetime]$_.startedAt).ToString('s') } else { '' } } })
  stuck         = @($stuck | ForEach-Object { [ordered]@{ pid = $_.pid; name = $_.name; cpuSec = $_.cpuSec; ageMin = $_.ageMin; cmd = $_.cmd; protectedReason = $_.protectedReason } })
  ports         = @($portRows)
  pageFileGB    = $pageFileGB
  thresholds    = @($checks)
  breached      = @($breaches | ForEach-Object { $_.name })
  apply         = [ordered]@{ requested = [bool]$Apply; dryRun = [bool]$DryRun; done = @($applied); skipped = @($applySkipped) }
  mcpAdvice     = 'MCP counts are a WARNING only: a host restart reclaims them (no script may end MCP chains - measured: killing 147 chains made hosts respawn 130+35 and pushed RAM from 2.3 GB to 34 GB working set)'
  registry      = [ordered]@{ path = $registryPath; exists = (Test-Path -LiteralPath $registryPath); hosts = @($registryHosts | ForEach-Object { [ordered]@{ taskId = $_.taskId; pid = $_.pid; port = $_.port; sandbox = $_.sandbox; startedAt = $_.startedAt; status = $_.status } }) }
  collectorErrors = @($collectErrors)
  exitCode      = $exitCode
}

if ($Format -eq 'json') {
  $text = $report | ConvertTo-Json -Depth 8
  if ($OutFile) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($OutFile, $text, $enc)
    Write-Host "[out ] $OutFile" -ForegroundColor DarkGray
  }
  Write-Output $text
  exit $exitCode
}

if ($Format -eq 'md') {
  $sb = New-Object System.Collections.ArrayList
  [void]$sb.Add("# 进程健康巡检 ($($now.ToString('yyyy-MM-dd HH:mm:ss')))")
  [void]$sb.Add('')
  [void]$sb.Add("- 机器: $env:COMPUTERNAME    模式: $($report.mode)$(if ($Fixture) { ' (fixture)' })")
  [void]$sb.Add("- 进程总数: $($table.Count)    node.exe: $nodeTotal    cmd.exe: $cmdTotal")
  [void]$sb.Add('')
  [void]$sb.Add('## 阈值')
  [void]$sb.Add('')
  [void]$sb.Add('| 项目 | 实测 | 上限 | 状态 |')
  [void]$sb.Add('|---|---|---|---|')
  foreach ($c in $checks) {
    [void]$sb.Add("| $($c.name) | $($c.value)$($c.unit) | $(if ($c.compare -eq 'gt') { '>' }) $($c.limit)$($c.unit) | $(if ($c.breach) { '**超限**' } else { 'ok' })$(if ($c.hint) { " — $($c.hint)" }) |")
  }
  [void]$sb.Add('')
  [void]$sb.Add('> MCP 份数只作告警：**需重启宿主回收，禁止脚本清理**。实测杀 147 条 >1h 的整链后，宿主 3 分钟内')
  [void]$sb.Add('> 重起 130 份 memory + 35 份 playwright，node 工作集 2.3 GB → 34 GB、可用内存 18159 MB → 最低 1142 MB。')
  [void]$sb.Add('')
  [void]$sb.Add('## MCP 份数（按整链计）')
  [void]$sb.Add('')
  [void]$sb.Add("| 类型 | 链数 | 进程数 | <1h | 1-3h | 3-6h | >6h |")
  [void]$sb.Add('|---|---|---|---|---|---|---|')
  [void]$sb.Add("| server-memory | $($memChains.Count) | $(@($memChains | ForEach-Object { $_.pids }).Count) | $($memBuckets['<1h']) | $($memBuckets['1-3h']) | $($memBuckets['3-6h']) | $($memBuckets['>6h']) |")
  [void]$sb.Add("| playwright | $($pwChains.Count) | $(@($pwChains | ForEach-Object { $_.pids }).Count) | $($pwBuckets['<1h']) | $($pwBuckets['1-3h']) | $($pwBuckets['3-6h']) | $($pwBuckets['>6h']) |")
  [void]$sb.Add('')
  [void]$sb.Add('## DSH 宿主')
  [void]$sb.Add('')
  [void]$sb.Add('| pid | 端口 | 父进程 | 沙箱 | 启动 | 孤儿 |')
  [void]$sb.Add('|---|---|---|---|---|---|')
  foreach ($h in @($hosts | Sort-Object port)) {
    [void]$sb.Add("| $($h.pid) | $($h.port) | $($h.parentPid) $(if ($h.parentAlive) { '' } else { '(gone)' }) | $($h.sandbox) | $(if ($h.startedAt) { ([datetime]$h.startedAt).ToString('MM-dd HH:mm') }) | $(if ($h.orphan) { '**是**' } else { '否' }) |")
  }
  [void]$sb.Add('')
  [void]$sb.Add('## 端口归属')
  [void]$sb.Add('')
  [void]$sb.Add('| 端口 | 监听 | 归属 | ESTABLISHED |')
  [void]$sb.Add('|---|---|---|---|')
  foreach ($p in $portRows) {
    [void]$sb.Add("| $($p.port) | $(if ($p.listening) { 'yes' } else { 'no' }) | $(if ($p.ownerPid) { "$($p.ownerName)#$($p.ownerPid)" }) | $($p.established) |")
  }
  [void]$sb.Add('')
  if ($stuck.Count -gt 0) {
    [void]$sb.Add('## 卡死一次性 shell')
    [void]$sb.Add('')
    [void]$sb.Add('| pid | 名称 | CPU 秒 | 时长 | 备注 |')
    [void]$sb.Add('|---|---|---|---|---|')
    foreach ($s in $stuck) { [void]$sb.Add("| $($s.pid) | $($s.name) | $($s.cpuSec) | $($s.ageMin)m | $($s.protectedReason) |") }
    [void]$sb.Add('')
  }
  if ($Apply) {
    [void]$sb.Add('## -Apply 结果')
    [void]$sb.Add('')
    foreach ($a in $applied) { [void]$sb.Add("- $a") }
    if (@($applySkipped).Count -gt 0) {
      [void]$sb.Add('')
      [void]$sb.Add('保留（未动）：')
      foreach ($s in $applySkipped) { [void]$sb.Add("- $s") }
    }
    [void]$sb.Add('')
  }
  $conclusion = if ($collectErrors.Count -gt 0) {
    "**采集不完整，结论不可信**（$(($collectErrors) -join '; ')）"
  }
  elseif ($breaches.Count -gt 0) { "超限 $($breaches.Count) 项 — $(($breaches | ForEach-Object { $_.name }) -join ', ')" }
  else { '全部阈值内' }
  [void]$sb.Add("**结论**: $conclusion  (exit $exitCode)")
  $text = $sb -join "`n"
  if ($OutFile) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($OutFile, $text, $enc)
    Write-Host "[out ] $OutFile" -ForegroundColor DarkGray
  }
  Write-Output $text
  exit $exitCode
}

# table
Write-Host ''
Write-Host "process health  $(if ($Fixture) { '[fixture] ' })$($now.ToString('yyyy-MM-dd HH:mm:ss'))  mode=$($report.mode)" -ForegroundColor Cyan
Write-Host ('  processes {0}   node.exe {1}   cmd.exe {2}   powershell {3}' -f $table.Count, $nodeTotal, $cmdTotal, $report.totals.powershell)
Write-Host ''
Write-Host '  thresholds' -ForegroundColor Cyan
foreach ($c in $checks) {
  $mark = if ($c.breach) { 'BREACH' } else { 'ok    ' }
  Write-Host ("   [{0}] {1}" -f $mark, $c.text) -ForegroundColor $(if ($c.breach) { 'Red' } else { 'Green' })
  if ($c.hint) { Write-Host ("            ^ {0}" -f $c.hint) -ForegroundColor DarkGray }
}
Write-Host ''
Write-Host ("  mcp server-memory : {0} chains / {1} proc   (<1h {2} | 1-3h {3} | 3-6h {4} | >6h {5})" -f $memChains.Count, (@($memChains | ForEach-Object { $_.pids }).Count), $memBuckets['<1h'], $memBuckets['1-3h'], $memBuckets['3-6h'], $memBuckets['>6h'])
Write-Host ("  mcp playwright    : {0} chains / {1} proc   (<1h {2} | 1-3h {3} | 3-6h {4} | >6h {5})" -f $pwChains.Count, (@($pwChains | ForEach-Object { $_.pids }).Count), $pwBuckets['<1h'], $pwBuckets['1-3h'], $pwBuckets['3-6h'], $pwBuckets['>6h'])
Write-Host '  ^ report only: 份数超阈值需重启宿主回收（由用户择机重启），禁止脚本杀 MCP 链——' -ForegroundColor DarkYellow
Write-Host '    实测杀 147 条旧链后宿主 3 分钟内重起 130+35 份，node 工作集 2.3 GB -> 34 GB，可用内存 18 GB -> 1.1 GB' -ForegroundColor DarkYellow
Write-Host ''
Write-Host '  DSH hosts' -ForegroundColor Cyan
if ($hosts.Count -eq 0) { Write-Host '   (none)' -ForegroundColor DarkGray }
foreach ($h in @($hosts | Sort-Object port)) {
  $age = if ($h.ageMin -ge 0) { "$($h.ageMin)m" } else { '?' }
  $flags = @()
  if ($h.isMain) { $flags += 'MAIN' }
  if ($h.orphan) { $flags += 'ORPHAN' }
  Write-Host ("   pid {0,-7} port {1,-6} parent {2,-7} {3,-10} age {4,-6} {5} {6}" -f $h.pid, $h.port, $h.parentPid,
    $(if ($h.parentAlive) { 'alive' } else { 'GONE' }), $age, ($flags -join ','), $(if ($h.sandbox) { "sandbox: $($h.sandbox)" })) -ForegroundColor $(if ($h.orphan) { 'Red' } else { 'Gray' })
}
Write-Host ''
Write-Host '  ports' -ForegroundColor Cyan
foreach ($p in $portRows) {
  Write-Host ("   {0,-6} {1,-8} owner {2,-22} established {3}" -f $p.port, $(if ($p.listening) { 'LISTEN' } else { '-' }), $(if ($p.ownerPid) { "$($p.ownerName)#$($p.ownerPid)" } else { '-' }), $p.established)
}
if ($stuck.Count -gt 0) {
  Write-Host ''
  Write-Host '  stuck one-shot shells' -ForegroundColor Cyan
  foreach ($s in $stuck) {
    Write-Host ("   pid {0,-7} {1,-14} cpu {2,-7}s age {3,-5}m {4}" -f $s.pid, $s.name, $s.cpuSec, $s.ageMin, $s.protectedReason) -ForegroundColor $(if ($s.protectedReason) { 'DarkGray' } else { 'Red' })
  }
}
Write-Host ''
Write-Host ("  page file used: {0} GB" -f $pageFileGB)
if ($Apply) {
  Write-Host ''
  Write-Host '  -Apply' -ForegroundColor Cyan
  foreach ($a in $applied) { Write-Host "   $a" }
  if (@($applySkipped).Count -gt 0) {
    Write-Host "   kept ($(@($applySkipped).Count)):" -ForegroundColor DarkGray
    foreach ($s in $applySkipped) { Write-Host "     $s" -ForegroundColor DarkGray }
  }
}
if (@($collectErrors).Count -gt 0) {
  Write-Host ''
  Write-Host '  collector errors (result incomplete)' -ForegroundColor Red
  foreach ($e in $collectErrors) { Write-Host "   $e" -ForegroundColor Red }
}
Write-Host ''
$verdict = if ($collectErrors.Count -gt 0) {
  "INCOMPLETE - a collector failed, this judgement is NOT trustworthy: $(($collectErrors) -join '; ')"
}
elseif ($breaches.Count -gt 0) { "BREACHED: $(($breaches | ForEach-Object { $_.name }) -join ', ')" }
else { 'OK - every threshold holds' }
Write-Host "  $verdict   (exit $exitCode)" -ForegroundColor $(if ($collectErrors.Count -gt 0 -or $breaches.Count -gt 0) { 'Red' } else { 'Green' })
exit $exitCode
