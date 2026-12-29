#Requires -Version 5.1
<#
  sandbox-hosts.ps1  (DBOTS-155)
  One place for the "who runs a DSH host out of a sandbox" bookkeeping. Dot-source it:

      . (Join-Path $PSScriptRoot 'sandbox-hosts.ps1')

  Why: a test that starts its own DSH host (isolated copy / Electron clone / second profile)
  used to leave that host running. The host keeps its port, keeps the sandbox files locked and
  keeps eating CPU long after the test reported "done" - and a stale host can even be the one
  holding the mobile port 7878, so the main host cannot open it any more. Remembering to stop it
  is not a mechanism; a registry with a TTL rule is.

  Registry file: <SandboxRoot>\_hosts.json   (default E:\dsbot-work\sandbox\_hosts.json)
    one record per host: taskId / pid / port / sandbox / startedAt / registeredAt / parentPid /
    command / status. The file lives BESIDE the per-task directories, so cleaning a sandbox
    never deletes the bookkeeping.

  Rules carried by this file (see docs/process-hygiene.md):
    1. Every host a sandbox starts MUST be registered here (start-sandbox-host.ps1 does it).
    2. A host may only be reaped when its parent process is gone AND its port has no
       ESTABLISHED connection. A host with a live client is never killed.
    3. Port 7878 (the mobile port) belongs to the MAIN host only. A sandbox host must never
       take it: Test-MobilePortRule refuses the start instead.
    4. "Ended" means proven: the pid is gone AND the port no longer listens. Test-HostEnded
       returns the read-back evidence, never an assumption.

  This file is pure functions (no top-level side effects) so both new-sandbox.ps1 and
  scripts/reap-sandbox-hosts.ps1 can dot-source it.
#>

$script:SandboxHostRegistryName = '_hosts.json'
$script:SandboxMobilePort = 7878

function Get-SandboxHostRegistryName { return $script:SandboxHostRegistryName }

function Get-SandboxMobilePort { return $script:SandboxMobilePort }

function Get-SandboxHostRegistryPath([string]$Root) {
  if (-not $Root) { $Root = 'E:\dsbot-work\sandbox' }
  return (Join-Path ([System.IO.Path]::GetFullPath($Root).TrimEnd('\')) $script:SandboxHostRegistryName)
}

# ---- process snapshot -----------------------------------------------------
# One Win32_Process query per call; the callers pass the snapshot around instead of re-querying
# (a full query takes ~1 s on this machine, and the health script needs the same table 10 times).
function Get-ProcessSnapshot {
  $rows = @(Get-CimInstance Win32_Process -ErrorAction Stop |
      Select-Object ProcessId, ParentProcessId, Name, CreationDate, CommandLine, ExecutablePath, UserModeTime, KernelModeTime)
  $list = New-Object System.Collections.ArrayList
  foreach ($r in $rows) {
    $cpu = 0.0
    if ($null -ne $r.UserModeTime -and $null -ne $r.KernelModeTime) {
      $cpu = [double](($r.UserModeTime + $r.KernelModeTime) / 10000000.0)
    }
    [void]$list.Add([pscustomobject]@{
        pid    = [int]$r.ProcessId
        ppid   = [int]$r.ParentProcessId
        name   = [string]$r.Name
        cmd    = [string]$r.CommandLine
        exe    = [string]$r.ExecutablePath
        created = $r.CreationDate
        cpuSec = [math]::Round($cpu, 1)
      })
  }
  return $list.ToArray()
}

function Test-PidAlive([int]$ProcessId) {
  if ($ProcessId -le 0) { return $false }
  return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

function Get-ProcessById([object[]]$Snapshot, [int]$ProcessId) {
  foreach ($p in $Snapshot) { if ($p.pid -eq $ProcessId) { return $p } }
  return $null
}

# Every descendant of $ProcessId (children first order is left to the caller).
function Get-ProcessDescendants([object[]]$Snapshot, [int]$ProcessId) {
  $children = @{}
  foreach ($p in $Snapshot) {
    if (-not $children.ContainsKey([int]$p.ppid)) { $children[[int]$p.ppid] = New-Object System.Collections.ArrayList }
    [void]$children[[int]$p.ppid].Add($p)
  }
  $out = New-Object System.Collections.ArrayList
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($ProcessId)
  $seen = @{}
  $seen[$ProcessId] = $true
  while ($queue.Count -gt 0) {
    $cur = [int]$queue.Dequeue()
    if (-not $children.ContainsKey($cur)) { continue }
    foreach ($c in $children[$cur]) {
      if ($seen.ContainsKey([int]$c.pid)) { continue }
      $seen[[int]$c.pid] = $true
      [void]$out.Add($c)
      $queue.Enqueue([int]$c.pid)
    }
  }
  return $out.ToArray()
}

# Ancestor chain, nearest first (stops at a pid that no longer exists).
function Get-ProcessAncestors([object[]]$Snapshot, [int]$ProcessId) {
  $out = New-Object System.Collections.ArrayList
  $cur = Get-ProcessById $Snapshot $ProcessId
  $guard = 0
  while ($cur -and $guard -lt 32) {
    $parent = Get-ProcessById $Snapshot ([int]$cur.ppid)
    if (-not $parent) { break }
    [void]$out.Add($parent)
    $cur = $parent
    $guard++
  }
  return $out.ToArray()
}

# ---- ports ---------------------------------------------------------------
function Get-PortState([int]$Port) {
  $state = [ordered]@{
    port        = $Port
    listening   = $false
    listenPids  = @()
    established = 0
    bound       = 0
    other       = 0
    unknown     = $false
  }
  try {
    $conns = @(Get-NetTCPConnection -LocalPort $Port -ErrorAction Stop)
  }
  catch {
    # Get-NetTCPConnection throws when nothing matches ("No matching MSFT_NetTCPConnection objects
    # found"). Any OTHER failure means we could not look - that must not read as "port is free",
    # otherwise a reaper would treat an unknown port as abandoned (DBOTS-155 review finding).
    if ($_.Exception.Message -notmatch 'No matching|找不到|not found') {
      $state.unknown = $true
    }
    return [pscustomobject]$state
  }
  $pids = New-Object System.Collections.ArrayList
  foreach ($c in $conns) {
    switch ([string]$c.State) {
      'Listen' {
        $state.listening = $true
        if (-not $pids.Contains([int]$c.OwningProcess)) { [void]$pids.Add([int]$c.OwningProcess) }
      }
      'Established' { $state.established++ }
      'Bound' { $state.bound++ }
      default { $state.other++ }
    }
  }
  $state.listenPids = $pids.ToArray()
  return [pscustomobject]$state
}

function Wait-PortReleased([int]$Port, [int]$TimeoutSec = 10) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  do {
    $s = Get-PortState $Port
    if (-not $s.listening -and $s.established -eq 0 -and $s.bound -eq 0) { return $true }
    Start-Sleep -Milliseconds 400
  } while ((Get-Date) -lt $deadline)
  return $false
}

# ---- port 7878 rule ------------------------------------------------------
# 7878 is the mobile entry of the MAIN host. A sandbox host must not take it, and a start must
# not be attempted while some other (stale) instance holds it: the main host could not bind it.
# Returns @{ ok; message; ownerPid; ownerName; ownerInSandbox }
function Test-MobilePortRule([int]$SandboxPort = 0, [int]$MainPort = 8525, [object[]]$Snapshot) {
  $port = Get-PortState $script:SandboxMobilePort
  $res = [ordered]@{
    ok          = $true
    message     = ''
    ownerPid    = 0
    ownerName   = ''
    ownerInSandbox = $false
  }
  if ($SandboxPort -eq $script:SandboxMobilePort) {
    $res.ok = $false
    $res.message = "refused: a sandbox host may not use port $($script:SandboxMobilePort) (that is the MAIN host's mobile port)"
    return [pscustomobject]$res
  }
  if (-not $port.listening) {
    $res.message = "port $($script:SandboxMobilePort) is free (the main host has not opened its mobile entry)"
    return [pscustomobject]$res
  }
  $ownerPid = 0
  if (@($port.listenPids).Count -gt 0) { $ownerPid = [int]@($port.listenPids)[0] }
  $res.ownerPid = $ownerPid
  $owner = $null
  if ($Snapshot) { $owner = Get-ProcessById $Snapshot $ownerPid }
  else { $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue }
  if ($owner) {
    $res.ownerName = [string]$owner.name
    $exe = [string]$owner.exe
    $cmd = [string]$owner.cmd
    $res.ownerInSandbox = (($exe + ' ' + $cmd) -match 'dsbot-work\\sandbox')
  }
  # main host = a DSH host on the main port; anything else holding 7878 is a stale/foreign host
  $isMainHost = $false
  try {
    $main = Get-PortState $MainPort
    if (@($main.listenPids) -contains $ownerPid) { $isMainHost = $true }
  }
  catch { }
  if ($res.ownerInSandbox -or -not $isMainHost) {
    $res.ok = $false
    $ownerText = if ($res.ownerName) { "$($res.ownerName)#$ownerPid" } else { "pid $ownerPid (not found)" }
    $res.message = ("refused: port {0} is held by {1}{2} - it belongs to the MAIN host (port {3}) only; reap the stale host first: scripts\reap-sandbox-hosts.ps1" -f
      $script:SandboxMobilePort, $ownerText, $(if ($res.ownerInSandbox) { ' (a sandbox host)' } else { ' (not the main host)' }), $MainPort)
    return [pscustomobject]$res
  }
  $res.message = "port $($script:SandboxMobilePort) is held by the main host ($($res.ownerName)#$ownerPid) - OK"
  return [pscustomobject]$res
}

# ---- registry ------------------------------------------------------------
function Read-SandboxHostRegistry([string]$Root) {
  $path = Get-SandboxHostRegistryPath $Root
  $reg = [ordered]@{ schema = 1; updatedAt = $null; hosts = @() }
  if (Test-Path -LiteralPath $path -PathType Leaf) {
    try {
      $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
      if ($raw -and $raw.Trim()) {
        $obj = $raw | ConvertFrom-Json
        if ($obj.hosts) { $reg.hosts = @($obj.hosts) }
        if ($obj.schema) { $reg.schema = [int]$obj.schema }
        if ($obj.updatedAt) { $reg.updatedAt = $obj.updatedAt }
      }
    }
    catch {
      throw "cannot read the sandbox host registry '$path': $($_.Exception.Message) (fix or remove it; it is bookkeeping only)"
    }
  }
  return $reg
}

function Write-SandboxHostRegistry([object]$Registry, [string]$Root) {
  $path = Get-SandboxHostRegistryPath $Root
  $dir = Split-Path -Parent $path
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $Registry.updatedAt = (Get-Date).ToString('s')
  $json = $Registry | ConvertTo-Json -Depth 6
  $tmp = "$path.tmp"
  # UTF8 without BOM: the file is read by Node as well, a BOM would break JSON.parse
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($tmp, $json, $enc)
  Move-Item -LiteralPath $tmp -Destination $path -Force
  return $path
}

# Registers (or refreshes) one host. TaskId is normalized by the caller (sandbox-common).
function Register-SandboxHost {
  param(
    [string]$TaskId,
    [int]$ProcessId,
    [int]$Port,
    [string]$SandboxPath,
    [string]$Root = 'E:\dsbot-work\sandbox',
    [string]$Command,
    [int]$ParentPid = 0
  )
  if ($ProcessId -le 0) { throw 'Register-SandboxHost: -ProcessId is required' }
  if ($Port -le 0 -or $Port -ge 65536) { throw "Register-SandboxHost: invalid -Port '$Port'" }
  $reg = Read-SandboxHostRegistry $Root
  $now = (Get-Date).ToString('s')
  $started = $now
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
  if ($proc) {
    if ($proc.CreationDate) { $started = ([datetime]$proc.CreationDate).ToString('s') }
    if (-not $Command) { $Command = [string]$proc.CommandLine }
    if ($ParentPid -le 0) { $ParentPid = [int]$proc.ParentProcessId }
  }
  $kept = @()
  foreach ($h in @($reg.hosts)) {
    if ([int]$h.pid -eq $ProcessId) { continue }
    if ($TaskId -and ([string]$h.taskId) -ieq $TaskId -and [int]$h.port -eq $Port) { continue }
    $kept += $h
  }
  $kept += [pscustomobject]@{
    taskId       = $TaskId
    pid          = $ProcessId
    port         = $Port
    sandbox      = $SandboxPath
    startedAt    = $started
    registeredAt = $now
    parentPid    = $ParentPid
    command      = $Command
    status       = 'running'
  }
  $reg.hosts = @($kept)
  $path = Write-SandboxHostRegistry $reg $Root
  Write-Host "[reg ] host pid=$ProcessId port=$Port task=$TaskId -> $path" -ForegroundColor DarkGray
  return $path
}

function Set-SandboxHostStatus {
  param(
    [string]$Root = 'E:\dsbot-work\sandbox',
    [int]$ProcessId = 0,
    [string]$TaskId,
    [ValidateSet('running', 'ended', 'reaped', 'gone', 'kept', 'reused')][string]$Status = 'ended',
    [switch]$Remove
  )
  $reg = Read-SandboxHostRegistry $Root
  $out = @()
  $changed = 0
  foreach ($h in @($reg.hosts)) {
    $match = $false
    if ($ProcessId -gt 0 -and [int]$h.pid -eq $ProcessId) { $match = $true }
    elseif ($TaskId -and ([string]$h.taskId) -ieq $TaskId) { $match = $true }
    if (-not $match) { $out += $h; continue }
    $changed++
    if ($Remove) { continue }
    $h.status = $Status
    $h | Add-Member -NotePropertyName statusAt -NotePropertyValue ((Get-Date).ToString('s')) -Force
    $out += $h
  }
  $reg.hosts = @($out)
  if ($changed -gt 0) { [void](Write-SandboxHostRegistry $reg $Root) }
  return $changed
}

function Get-SandboxHostRecords([string]$Root = 'E:\dsbot-work\sandbox') {
  $reg = Read-SandboxHostRegistry $Root
  return @($reg.hosts)
}

# ---- adjudication --------------------------------------------------------
# The one rule that decides whether a host may be stopped (docs/process-hygiene.md §2):
#   parent process gone  AND  port without any ESTABLISHED connection.
# Everything else is "keep", with the reason spelled out, so a report can show why.
function Get-SandboxHostVerdict {
  param(
    [Parameter(Mandatory = $true)]$Record,
    [Parameter(Mandatory = $true)][object[]]$Snapshot
  )
  $pid_ = [int]$Record.pid
  $port = [int]$Record.port
  $v = [ordered]@{
    pid          = $pid_
    port         = $port
    taskId       = [string]$Record.taskId
    sandbox      = [string]$Record.sandbox
    alive        = $false
    parentPid    = [int]$Record.parentPid
    parentAlive  = $false
    listening    = $false
    established  = 0
    reuseSuspect = $false
    portsProbed  = @()
    portUnknown  = $false
    reapable     = $false
    reason       = ''
    proc         = $null
  }
  $proc = Get-ProcessById $Snapshot $pid_
  $v.proc = $proc
  if ($proc) {
    $v.alive = $true
    if ($v.parentPid -le 0) { $v.parentPid = [int]$proc.ppid }
    $v.parentAlive = Test-PidAlive $v.parentPid
    # PID REUSE: the registry stores startedAt, so compare it with the process creation time. A
    # different process that inherited this pid must never be killed just because "the port looks
    # idle"; with a 2-hourly cron that would eventually hit an unrelated tree (DBOTS-155 review).
    if ($Record.startedAt -and $proc.created) {
      try {
        $drift = [math]::Abs((([datetime]$proc.created) - ([datetime]$Record.startedAt)).TotalSeconds)
        if ($drift -gt 2) {
          $v.reuseSuspect = $true
          $v.reason = ("pid {0} now belongs to a DIFFERENT process (created {1}, registered {2}) - treating the entry as stale, never as a host to kill" -f
            $pid_, ([datetime]$proc.created).ToString('s'), ([datetime]$Record.startedAt).ToString('s'))
          return [pscustomobject]$v
        }
      }
      catch { }
    }
    # every port it listens on counts, not only the registered one
    $probe = New-Object System.Collections.ArrayList
    $registered = Get-PortState $port
    [void]$probe.Add($registered)
    $others = @()
    try { $others = @(Get-NetTCPConnection -OwningProcess $pid_ -State Listen -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique) }
    catch { }
    foreach ($op in $others) {
      if ($op -eq $port) { continue }
      [void]$probe.Add((Get-PortState $op))
    }
    $v.portsProbed = @($probe | ForEach-Object { $_.port })
    $v.listening = (@($probe | Where-Object { $_.listening }).Count -gt 0)
    foreach ($p in $probe) {
      if ($p.established) { $v.established += [int]$p.established }
      if ($p.unknown) { $v.portUnknown = $true }
    }
    if ($v.portUnknown) {
      $v.reason = 'could not inspect at least one of its ports (lookup failed) - refusing to guess, keeping it'
      return [pscustomobject]$v
    }
  }
  if (-not $v.alive) {
    $v.reason = 'host is already gone (stale registry entry)'
    return [pscustomobject]$v
  }
  if ($v.established -gt 0) {
    $v.reason = ("port(s) {0} carry {1} ESTABLISHED connection(s) - a live client is talking to it" -f (@($v.portsProbed) -join '/'), $v.established)
    return [pscustomobject]$v
  }
  if ($v.parentAlive) {
    $v.reason = "parent process $($v.parentPid) is still alive - it owns the host, leave it alone"
    return [pscustomobject]$v
  }
  $v.reapable = $true
  $v.reason = if ($v.listening) {
    ("parent gone and port(s) {0} have no ESTABLISHED connection" -f (@($v.portsProbed) -join '/'))
  }
  else { 'parent gone and the registered port is not listening' }
  return [pscustomobject]$v
}

# Stops a host tree: descendants first, then the host itself. Re-reads the table afterwards.
function Stop-SandboxHostTree {
  param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [object[]]$Snapshot
  )
  if (-not $Snapshot) { $Snapshot = Get-ProcessSnapshot }
  $targets = @()
  $targets += @(Get-ProcessDescendants $Snapshot $ProcessId | Sort-Object -Property @{ Expression = { $_.pid } } -Descending)
  $self = Get-ProcessById $Snapshot $ProcessId
  if ($self) { $targets += $self }
  $stopped = @()
  $failed = @()
  foreach ($t in $targets) {
    if ($t.pid -eq $PID) { $failed += "refused: $($t.pid) is this script's own process"; continue }
    try {
      Stop-Process -Id $t.pid -Force -ErrorAction Stop
      $stopped += [pscustomobject]@{ pid = $t.pid; name = $t.name }
    }
    catch {
      $failed += "pid $($t.pid) $($t.name): $($_.Exception.Message)"
    }
  }
  return [pscustomobject]@{ stopped = $stopped; failed = $failed }
}

# Read-back proof that a host really ended: process gone AND port released (no listen, no
# ESTABLISHED). Never "assume it is gone because we called Stop-Process".
function Test-HostEnded {
  param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)][int]$Port,
    [int]$TimeoutSec = 15,
    [object[]]$Snapshot
  )
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $procAlive = $true
  $portOk = $false
  do {
    $procAlive = Test-PidAlive $ProcessId
    $ps = Get-PortState $Port
    $portOk = (-not $ps.listening) -and ($ps.established -eq 0)
    if ((-not $procAlive) -and $portOk) { break }
    Start-Sleep -Milliseconds 400
  } while ((Get-Date) -lt $deadline)
  return [pscustomobject]@{
    pid         = $ProcessId
    port        = $Port
    pidGone     = (-not $procAlive)
    portReleased = $portOk
    ended       = ((-not $procAlive) -and $portOk)
  }
}
