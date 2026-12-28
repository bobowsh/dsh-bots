#Requires -Version 5.1
<#
  check-gh-repo-flag.ps1  (DBOTS-147④)
  Purpose : catch every `gh` call in this repo that forgot `--repo <owner>/<repo>`.
            On this machine an unqualified gh call resolves to the UPSTREAM repo
            (kadaliao/dsh-bots) without any error, so a "PR 列表为空" reads like
            "都合并了" - see docs/conventions/gh-cli.md.

  Rules
  -----
  * A line that calls `gh <subcommand>` is checked (PowerShell ` and sh \ line
    continuations are joined first).
  * Subcommands that never need a repo are allowed: auth, config, help, version,
    completion, extension, alias, api, skills, and `gh repo set-default`.
  * Everything else needs `--repo <owner>/<repo>` or `-R <owner>/<repo>`.
  * A line that ends with a `# gh-no-repo-ok: <why>` comment is allowed (and
    reported as an exemption, so it stays visible).
  * A file carrying `gh-repo-check: off` anywhere is skipped as a whole (used by
    docs/conventions/gh-cli.md, which quotes the wrong commands on purpose).

  Exit : 0 nothing to fix | 1 at least one call without --repo | 2 usage problem

  Examples
  --------
    powershell -NoProfile -File scripts\check-gh-repo-flag.ps1
    powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -Path docs,scripts,.github
    powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -SelfTest
#>
[CmdletBinding()]
param(
  [string[]]$Path = @('docs', 'scripts', '.github'),
  [string[]]$Include = @('*.md', '*.ps1', '*.psm1', '*.mjs', '*.js', '*.sh', '*.yml', '*.yaml', '*.txt'),
  [string[]]$AllowSubcommand = @('auth', 'config', 'help', 'version', 'completion', 'extension', 'alias', 'api', 'skills'),
  [switch]$SelfTest,
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

# `powershell -File script.ps1 -Path docs,scripts` passes ONE string; split it.
function Split-List([string[]]$values) {
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($v in $values) {
    foreach ($part in ([string]$v -split ',')) {
      $t = $part.Trim()
      if ($t) { $out.Add($t) }
    }
  }
  return $out
}
$Path = Split-List $Path
$Include = Split-List $Include
$AllowSubcommand = Split-List $AllowSubcommand

$CallRe = [regex]'(?<![\w.-])gh\s+(?<sub>[a-z][a-z-]*)(?:(?<rest>\s+[a-z][a-z-]*))?'
$RepoRe = [regex]'(?:--repo|-R)\s+\S+'
$ExemptRe = [regex]'gh-no-repo-ok'
$SkipFileRe = [regex]'gh-repo-check:\s*off'

# Only these words after `gh` are subcommands. Without this, prose such as
# "otherwise the gh CLI login ..." or "gh is missing" would be flagged.
$KnownSubcommand = @(
  'pr', 'issue', 'repo', 'run', 'release', 'workflow', 'secret', 'variable', 'label',
  'auth', 'api', 'cache', 'codespace', 'gist', 'org', 'project', 'search', 'status',
  'config', 'extension', 'alias', 'skill', 'skills', 'completion', 'help', 'browse',
  'ruleset', 'attestation', 'discussion', 'license', 'copilot', 'version', 'preview',
  'gpg-key', 'ssh-key', 'agent-task'
)

function Get-LogicalLines([string]$file) {
  $raw = @(Get-Content -LiteralPath $file -Encoding UTF8 -ErrorAction Stop)
  $out = New-Object System.Collections.Generic.List[object]
  $buf = ''
  $start = 0
  for ($i = 0; $i -lt $raw.Count; $i++) {
    $line = $raw[$i]
    if (-not $buf) { $start = $i + 1 }
    $trimmed = $line.TrimEnd()
    $cont = $trimmed.EndsWith('`') -or $trimmed.EndsWith('\')
    if ($cont) {
      $buf += $trimmed.Substring(0, $trimmed.Length - 1)
      continue
    }
    $out.Add([pscustomobject]@{ Line = ($buf + $line); No = $start })
    $buf = ''
  }
  if ($buf) { $out.Add([pscustomobject]@{ Line = $buf; No = $start }) }
  return $out
}

function Test-File([string]$file, [string[]]$allow) {
  $issues = New-Object System.Collections.Generic.List[object]
  $exempt = New-Object System.Collections.Generic.List[object]
  $text = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop
  if ($text -and $SkipFileRe.IsMatch($text)) {
    return [pscustomobject]@{ File = $file; Skipped = $true; Issues = $issues; Exempt = $exempt }
  }
  foreach ($entry in (Get-LogicalLines $file)) {
    $line = $entry.Line
    if ($null -eq $line) { continue }
    foreach ($m in $CallRe.Matches($line)) {
      if (-not $m.Success) { continue }
      $sub = $m.Groups['sub'].Value
      $rest = if ($m.Groups['rest'].Success) { $m.Groups['rest'].Value.Trim() } else { '' }
      if ($KnownSubcommand -notcontains $sub) { continue }
      $needsRepo = $true
      if ($allow -contains $sub) { $needsRepo = $false }
      if ($sub -eq 'repo' -and $rest -eq 'set-default') { $needsRepo = $false }
      if (-not $needsRepo) { continue }
      if ($RepoRe.IsMatch($line)) { continue }
      if ($ExemptRe.IsMatch($line)) {
        $exempt.Add([pscustomobject]@{ File = $file; No = $entry.No; Line = $line.Trim() })
        continue
      }
      $issues.Add([pscustomobject]@{ File = $file; No = $entry.No; Sub = $sub; Line = $line.Trim() })
    }
  }
  return [pscustomobject]@{ File = $file; Skipped = $false; Issues = $issues; Exempt = $exempt }
}

function Expand-Targets([string[]]$paths, [string[]]$include) {
  $files = New-Object System.Collections.Generic.List[string]
  foreach ($p in $paths) {
    if (-not (Test-Path -LiteralPath $p)) {
      Write-Host "[warn] not found: $p" -ForegroundColor Yellow
      continue
    }
    $item = Get-Item -LiteralPath $p -Force
    if ($item.PSIsContainer) {
      foreach ($f in (Get-ChildItem -LiteralPath $item.FullName -Recurse -File -Force -ErrorAction SilentlyContinue)) {
        $hit = $false
        foreach ($pat in $include) { if ($f.Name -like $pat) { $hit = $true; break } }
        if ($hit) { $files.Add($f.FullName) }
      }
    }
    else { $files.Add($item.FullName) }
  }
  return $files
}

# ---- self test -----------------------------------------------------------
if ($SelfTest) {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("gh-repo-flag-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Set-Content -LiteralPath (Join-Path $tmp 'good.ps1') -Encoding UTF8 -Value @(
      'gh pr list --repo bobowsh/dsh-bots --state open',
      'gh issue view 1 -R bobowsh/dsh-bots'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'bad.ps1') -Encoding UTF8 -Value @(
      'gh pr list --state open',
      '# gh repo view  # also a call'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'continuation.ps1') -Encoding UTF8 -Value @(
      'gh pr view 196 `',
      '  --json number'
    )
    Set-Content -LiteralPath (join-path $tmp 'exempt.md') -Encoding UTF8 -Value @(
      'gh auth status',
      'gh repo set-default bobowsh/dsh-bots',
      'gh pr view 1 # gh-no-repo-ok: demo'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'skipped.md') -Encoding UTF8 -Value @(
      '<!-- gh-repo-check: off -->',
      'gh pr list --state open'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'prose.md') -Encoding UTF8 -Value @(
      'first, otherwise the `gh` CLI login on this machine (`gh auth login`) is used.',
      'when nobody is logged in, gh is missing or the token is too narrow.'
    )
    $allow = @('auth', 'config', 'help', 'version', 'completion', 'extension', 'alias', 'api', 'skills')
    $prose = (Test-File (Join-Path $tmp 'prose.md') $allow).Issues.Count
    $bad = (Test-File (Join-Path $tmp 'bad.ps1') $allow).Issues.Count
    $good = (Test-File (Join-Path $tmp 'good.ps1') $allow).Issues.Count
    $cont = (Test-File (Join-Path $tmp 'continuation.ps1') $allow).Issues.Count
    $ex = (Test-File (Join-Path $tmp 'exempt.md') $allow)
    $skip = (Test-File (Join-Path $tmp 'skipped.md') $allow)
    $checks = @(
      @{ Name = 'a call without --repo is caught (2 hits)'; Ok = ($bad -eq 2); Detail = "got $bad" },
      @{ Name = '--repo / -R makes it clean'; Ok = ($good -eq 0); Detail = "got $good" },
      @{ Name = 'a PowerShell continuation line is joined and caught'; Ok = ($cont -eq 1); Detail = "got $cont" },
      @{ Name = 'exempt subcommands pass'; Ok = ($ex.Issues.Count -eq 0); Detail = "got $($ex.Issues.Count)" },
      @{ Name = 'the explicit gh-no-repo-ok marker is reported, not failed'; Ok = ($ex.Exempt.Count -eq 1); Detail = "got $($ex.Exempt.Count)" },
      @{ Name = 'a file with gh-repo-check: off is skipped'; Ok = ($skip.Skipped -and $skip.Issues.Count -eq 0); Detail = '' },
      @{ Name = 'prose that merely mentions gh is not flagged'; Ok = ($prose -eq 0); Detail = "got $prose" }
    )
    $failed = 0
    foreach ($c in $checks) {
      if ($c.Ok) { Write-Host "[PASS] $($c.Name)" -ForegroundColor Green }
      else { Write-Host "[FAIL] $($c.Name) $($c.Detail)" -ForegroundColor Red; $failed++ }
    }
    if ($failed -eq 0) { Write-Host '[OK] self-test passed' -ForegroundColor Green; exit 0 }
    Write-Host "[FAIL] $failed self-test check(s) failed" -ForegroundColor Red
    exit 1
  }
  finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# ---- scan ---------------------------------------------------------------
$files = Expand-Targets $Path $Include
if ($files.Count -eq 0) {
  Write-Host "[FAIL] nothing to scan under: $($Path -join ', ')" -ForegroundColor Red
  exit 2
}

$allIssues = New-Object System.Collections.Generic.List[object]
$allExempt = New-Object System.Collections.Generic.List[object]
$skipped = New-Object System.Collections.Generic.List[string]
foreach ($f in $files) {
  $r = Test-File $f $AllowSubcommand
  if ($r.Skipped) { $skipped.Add($f) }
  foreach ($i in $r.Issues) { $allIssues.Add($i) }
  foreach ($e in $r.Exempt) { $allExempt.Add($e) }
}

if (-not $Quiet) {
  Write-Host "scanned files: $($files.Count) ($($skipped.Count) skipped by marker)"
}
foreach ($s in $skipped) { if (-not $Quiet) { Write-Host "  [skip] $s" -ForegroundColor DarkGray } }
foreach ($e in $allExempt) {
  if (-not $Quiet) { Write-Host "  [ok-by-marker] $($e.File):$($e.No)  $($e.Line)" -ForegroundColor DarkGray }
}

if ($allIssues.Count -eq 0) {
  Write-Host '[OK] every gh call carries --repo (or is a subcommand that needs none)' -ForegroundColor Green
  exit 0
}

Write-Host "[FAIL] $($allIssues.Count) gh call(s) without --repo:" -ForegroundColor Red
foreach ($i in $allIssues) {
  Write-Host ("  {0}:{1}  gh {2} ..." -f $i.File, $i.No, $i.Sub) -ForegroundColor Red
  Write-Host ("      $($i.Line)")
}
Write-Host ''
Write-Host 'fix: add `--repo bobowsh/<repo>` (or `-R bobowsh/<repo>`), or set the fallback once:' -ForegroundColor Yellow
Write-Host '     gh repo set-default bobowsh/<repo>' -ForegroundColor Yellow
Write-Host 'why: see docs/conventions/gh-cli.md' -ForegroundColor Yellow
exit 1
