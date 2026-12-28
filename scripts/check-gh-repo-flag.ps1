#Requires -Version 5.1
<#
  check-gh-repo-flag.ps1  (DBOTS-147④)
  Purpose : catch every `gh` call in this repo that forgot `--repo <owner>/<repo>`.
            On this machine an unqualified gh call resolves to the UPSTREAM repo
            (kadaliao/dsh-bots) without any error, so an empty PR list reads like
            "everything is merged" - see docs/conventions/gh-cli.md.

  Rules
  -----
  * Every `gh <subcommand>` call is checked on its own: one line may hold several
    calls, and `--repo` in one of them does not cover the others. PowerShell `
    and shell/yml \ continuations are joined first.
  * Comments are cut before the calls are located, so `# gh pr list` or
    `<!-- gh pr list -->` is not a call at all, and `gh pr list  # 记得带 --repo x`
    is still a call without --repo (the trailing comment cannot vouch for it).
    Comment markers: # for ps1/psm1/sh/yml, // for js/mjs/cjs, <!-- for markdown
    (markdown has no string literals, so an apostrophe is never a quote).
  * A splat that is defined in the same file with --repo counts:
    `$R = @('--repo','x/y')` ... `gh pr list @R`.
  * `--repo <x>`, `--repo=<x>`, `-R <x>` and `-R=<x>` all count (gh 2.88.1 takes
    every one of them).
  * Subcommands that never need a repo pass: auth, config, help, version,
    completion, extension, alias, api, skills.
  * `gh repo ...` has NO --repo flag (gh 2.88.1: `gh repo view --repo x` ->
    "unknown flag: --repo"). Its compliant form is a positional owner/repo
    (`gh repo view bobowsh/dsh-bots`), which is accepted; a bare `gh repo view`
    that would fall back to the default repo is flagged.
  * A line may opt out with a `# gh-no-repo-ok: <why>` comment; every call on
    that line is exempt (each one is reported, so the exemption stays visible).
  * A file may opt out as a whole only with a LINE of its own that is exactly
    `<!-- gh-repo-check: off -->` or `# gh-repo-check: off` (markdown code that
    quotes the wrong commands, such as docs/conventions/gh-cli.md). Prose that
    merely mentions the marker does not switch the check off.

  Exit : 0 nothing to fix | 1 at least one call without --repo | 2 usage problem

  Examples
  --------
    powershell -NoProfile -File scripts\check-gh-repo-flag.ps1
    powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -Path docs,scripts,.github
    powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -SelfTest
#>
[CmdletBinding()]
param(
  [string[]]$Path = @('.'),
  [string[]]$Include = @('*.md', '*.ps1', '*.psm1', '*.mjs', '*.js', '*.cjs', '*.sh', '*.yml', '*.yaml', '*.txt'),
  [string[]]$ExcludeDir = @('.git', 'node_modules', '.worktrees', 'tmp', '.tmp', 'dist', 'obj'),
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
$ExcludeDir = Split-List $ExcludeDir
$AllowSubcommand = Split-List $AllowSubcommand

$CallRe = [regex]'(?<![\w.-])gh\s+(?<sub>[a-z][a-z-]*)(?:(?<rest>\s+[a-z][a-z-]*))?'
$RepoRe = [regex]'(?<![-\w])(?:--repo|-R)(?:=|\s+)\S+'
$ExemptRe = [regex]'gh-no-repo-ok'
# Opt-out must be a line of its own; prose mentioning the marker does not count.
$SkipFileRe = [regex]'(?m)^[ \t]*(?:<!--\s*gh-repo-check:\s*off[^\r\n]*-->|#\s*gh-repo-check:\s*off[^\r\n]*)\r?$'

# The self-test below builds fixture text that is unformatted on purpose, so
# this one file never scans itself. Narrow and printed - not a marker.
$SelfPath = $PSCommandPath

# Only these words after `gh` are subcommands. Without this, prose such as
# "otherwise the gh CLI login ..." or "gh is missing" would be flagged.
$KnownSubcommand = @(
  'pr', 'issue', 'repo', 'run', 'release', 'workflow', 'secret', 'variable', 'label',
  'auth', 'api', 'cache', 'codespace', 'gist', 'org', 'project', 'search', 'status',
  'config', 'extension', 'alias', 'skill', 'skills', 'completion', 'help', 'browse',
  'ruleset', 'attestation', 'discussion', 'license', 'copilot', 'version', 'preview',
  'gpg-key', 'ssh-key', 'agent-task'
)

function Get-CodePart([string]$line, [string]$file) {
  $ext = [IO.Path]::GetExtension($file).ToLowerInvariant()
  $markers = switch ($ext) {
    '.js' { @('//') }
    '.mjs' { @('//') }
    '.cjs' { @('//') }
    '.md' { @('<!--') }
    default { @('#') }
  }
  # Markdown has no string literals: an apostrophe is just prose, and tracking
  # it would swallow the `<!--` that starts a comment (fail-open).
  if ($ext -eq '.md') {
    $cutMd = $line.Length
    foreach ($m in $markers) {
      $i = $line.IndexOf($m)
      if ($i -ge 0 -and $i -lt $cutMd) { $cutMd = $i }
    }
    return $line.Substring(0, $cutMd)
  }
  # Markers inside quotes are not comments: --body "see #202" keeps its '#'.
  $quote = [char]0
  $i = 0
  while ($i -lt $line.Length) {
    $ch = $line[$i]
    if ($quote -ne [char]0) {
      if ($ch -eq $quote) { $quote = [char]0 }
      $i++
      continue
    }
    if ($ch -eq '"' -or $ch -eq "'") { $quote = $ch; $i++; continue }
    foreach ($m in $markers) {
      if ($i + $m.Length -le $line.Length -and $line.Substring($i, $m.Length) -eq $m) {
        return $line.Substring(0, $i)
      }
    }
    $i++
  }
  return $line
}

# `gh repo <sub>` accepts a positional owner or owner/repo as its first
# non-flag argument; anything after a flag (--json x/y) is a value, not a repo.
function Test-RepoPositional([string]$code) {
  $m = [regex]::Match($code, '\bgh\s+repo\s+(?<sub>[a-z][a-z-]*)\s*(?<rest>.*)$')
  if (-not $m.Success) { return $false }
  if ($m.Groups['sub'].Value -eq 'set-default') { return $true }
  $tokens = @($m.Groups['rest'].Value -split '\s+' | Where-Object { $_ })
  $tokenRe = '^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)?$'
  $pendingFlag = $null
  $sawFlag = $false
  foreach ($t in $tokens) {
    # `gh repo list | Select-String x/y` is a pipeline, not a positional argument.
    if ($t -match '^[|;]+$' -or $t -match '[|;]$') { break }
    if ($t.StartsWith('-')) {
      $sawFlag = $true
      $pendingFlag = $t
      if ($t -match '=') { $pendingFlag = $null }
      continue
    }
    $isRepoLike = [regex]::IsMatch($t, $tokenRe)
    if ($isRepoLike) {
      # A long flag takes a value: `--json x/y` is not a repo.
      # A short boolean flag does not: `-q bobowsh/dsh-bots` is a repo.
      if ($pendingFlag -and $pendingFlag.StartsWith('--')) { $pendingFlag = $null; continue }
      # owner/repo is unambiguous anywhere; a bare owner only as the first
      # argument. Otherwise `gh repo list -L 30` would pass on the count.
      if ($t.Contains('/') -or -not $sawFlag) { return $true }
      $pendingFlag = $null
      continue
    }
    $pendingFlag = $null
  }
  return $false
}

# `$R = @('--repo','x/y')` defined in the same file: `gh pr list @R` counts.
function Get-SplatWithRepo([string]$text, [string]$file) {
  $map = @{}
  if (-not $text) { return @() }
  foreach ($lineText in ($text -split "`r?`n")) {
    $codeLine = Get-CodePart $lineText $file
    $m = [regex]::Match($codeLine, '^\s*\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*@\((?<body>.*)\)\s*$')
    if (-not $m.Success) { continue }
    # Anchored token: `--raw` must not pass for `-R`.
    $map[$m.Groups['1'].Value] = [bool]([regex]::IsMatch($m.Groups['body'].Value, '(?<![\w-])(?:--repo|-R)(?![\w-])'))
  }
  return @($map.Keys | Where-Object { $map[$_] })
}

function Get-LogicalLines([string]$file) {
  $raw = @(Get-Content -LiteralPath $file -Encoding UTF8 -ErrorAction Stop)
  $ext = [IO.Path]::GetExtension($file).ToLowerInvariant()
  $slashContinues = @('.ps1', '.psm1', '.sh', '.yml', '.yaml') -contains $ext
  $out = New-Object System.Collections.Generic.List[object]
  $buf = ''
  $start = 0
  for ($i = 0; $i -lt $raw.Count; $i++) {
    $line = $raw[$i]
    if (-not $buf) { $start = $i + 1 }
    $trimmed = $line.TrimEnd()
    $cont = $trimmed.EndsWith('`')
    if (-not $cont -and $slashContinues) { $cont = $trimmed.EndsWith('\') }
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

function Test-File([string]$file, [string[]]$allow, [string[]]$known) {
  $issues = New-Object System.Collections.Generic.List[object]
  $exempt = New-Object System.Collections.Generic.List[object]
  $text = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop
  if ($text -and $SkipFileRe.IsMatch($text)) {
    return [pscustomobject]@{ File = $file; Skipped = $true; Issues = $issues; Exempt = $exempt }
  }
  $splatNames = @(Get-SplatWithRepo $text $file)
  foreach ($entry in (Get-LogicalLines $file)) {
    $line = $entry.Line
    if ($null -eq $line) { continue }
    # Comments are cut BEFORE the calls are located: a command written inside a
    # comment is not a command (`<!-- gh pr list -->`, `# gh pr list`).
    $codeLine = Get-CodePart $line $file
    $matches = @($CallRe.Matches($codeLine))
    for ($i = 0; $i -lt $matches.Count; $i++) {
      $m = $matches[$i]
      $sub = $m.Groups['sub'].Value
      $rest = if ($m.Groups['rest'].Success) { $m.Groups['rest'].Value.Trim() } else { '' }
      if ($known -notcontains $sub) { continue }
      $needsRepo = $true
      if ($allow -contains $sub) { $needsRepo = $false }
      if ($sub -eq 'repo' -and $rest -eq 'set-default') { $needsRepo = $false }
      if (-not $needsRepo) { continue }
      # Only this call's own slice may vouch for it: `gh pr list; gh issue list
      # --repo x` must not let the second call cover the first.
      $end = if ($i + 1 -lt $matches.Count) { $matches[$i + 1].Index } else { $codeLine.Length }
      $code = $codeLine.Substring($m.Index, $end - $m.Index)
      if ($RepoRe.IsMatch($code)) { continue }
      if ($sub -eq 'repo' -and (Test-RepoPositional $code)) { continue }
      $viaSplat = $false
      foreach ($nm in $splatNames) {
        if ($code -match ('@' + [regex]::Escape($nm) + '\b')) { $viaSplat = $true; break }
      }
      if ($viaSplat) { continue }
      if ($ExemptRe.IsMatch($line)) {
        $exempt.Add([pscustomobject]@{ File = $file; No = $entry.No; Line = $code.Trim() })
        continue
      }
      $issues.Add([pscustomobject]@{ File = $file; No = $entry.No; Sub = $sub; Line = $code.Trim() })
    }
  }
  return [pscustomobject]@{ File = $file; Skipped = $false; Issues = $issues; Exempt = $exempt }
}

function Expand-Targets([string[]]$paths, [string[]]$include, [string[]]$excludeDir, [ref]$missing) {
  $files = New-Object System.Collections.Generic.List[string]
  foreach ($p in $paths) {
    if (-not (Test-Path -LiteralPath $p)) {
      Write-Host "[warn] not found: $p" -ForegroundColor Yellow
      $missing.Value.Add($p) | Out-Null
      continue
    }
    $item = Get-Item -LiteralPath $p -Force
    if ($item.PSIsContainer) {
      $all = @(Get-ChildItem -LiteralPath $item.FullName -Recurse -File -Force -ErrorAction SilentlyContinue)
      foreach ($f in $all) {
        $skipIt = $false
        foreach ($part in ($f.FullName.Substring($item.FullName.Length).TrimStart('\') -split '[\\/]')) {
          if ($excludeDir -contains $part) { $skipIt = $true; break }
        }
        if ($skipIt) { continue }
        foreach ($pat in $include) { if ($f.Name -like $pat) { $files.Add($f.FullName); break } }
      }
    }
    else { $files.Add($item.FullName) }
  }
  return $files
}

# ---- self test -----------------------------------------------------------
if ($SelfTest) {
  $known = $KnownSubcommand
  $allow = @('auth', 'config', 'help', 'version', 'completion', 'extension', 'alias', 'api', 'skills')
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("gh-repo-flag-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Set-Content -LiteralPath (Join-Path $tmp 'good.ps1') -Encoding UTF8 -Value @(
      'gh pr list --repo bobowsh/dsh-bots --state open',
      'gh issue view 1 -R bobowsh/dsh-bots',
      'gh pr list --repo=bobowsh/dsh-bots',
      'gh pr list -R=bobowsh/dsh-bots'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'bad.ps1') -Encoding UTF8 -Value @(
      'gh pr list --state open',
      'gh repo view'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'commented.ps1') -Encoding UTF8 -Value @(
      '# gh pr list --state open',
      '# gh repo view'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'continuation.ps1') -Encoding UTF8 -Value @(
      'gh pr view 196 `',
      '  --json number'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'twocalls.ps1') -Encoding UTF8 -Value @(
      'gh pr list; gh issue list --repo bobowsh/dsh-bots',
      'gh pr list --repo bobowsh/dsh-bots; gh issue list'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'exempt.md') -Encoding UTF8 -Value @(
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
      'when nobody is logged in, gh is missing or the token is too narrow.',
      'A file may opt out with a line saying gh-repo-check: off in it.'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'sub.md') -Encoding UTF8 -Value @(
      'Use `gh pr list --repo bobowsh/dsh-bots` in scripts.',
      'A path line that ends with a backslash does not continue here C:\foo\',
      'gh pr view 1'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'repo.ps1') -Encoding UTF8 -Value @(
      'gh repo view bobowsh/dsh-bots --json nameWithOwner',
      'gh repo list bobowsh --limit 5'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'repobad.ps1') -Encoding UTF8 -Value @(
      'gh repo view',
      'gh repo view --json nameWithOwner'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'comment.ps1') -Encoding UTF8 -Value @(
      'gh pr list --state open  # 记得带 --repo bobowsh/dsh-bots'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'splat.ps1') -Encoding UTF8 -Value @(
      "`$R = @('--repo','bobowsh/dsh-bots')",
      'gh pr list @R --state open'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'repoedge.ps1') -Encoding UTF8 -Value @(
      'gh repo clone -q bobowsh/dsh-bots',
      'gh repo list'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'quotepound.ps1') -Encoding UTF8 -Value @(
      'gh pr list --body "see the #202 thread" --repo bobowsh/dsh-bots'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'repoedge2.ps1') -Encoding UTF8 -Value @(
      'gh repo list  # 见 docs/conventions/gh-cli.md',
      'gh repo view --json x/y'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'repocount.ps1') -Encoding UTF8 -Value @(
      'gh repo list -L 30',
      'gh repo view bobowsh'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'splatraw.ps1') -Encoding UTF8 -Value @(
      "`$R = @('--raw')",
      'gh pr list @R'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'searchhash.ps1') -Encoding UTF8 -Value @(
      'gh pr list --search "#42" --repo bobowsh/dsh-bots'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'pipe.ps1') -Encoding UTF8 -Value @(
      'gh repo list | Select-String bobowsh/dsh-bots'
    )
    # markdown: an apostrophe is prose, not a string delimiter
    Set-Content -LiteralPath (Join-Path $tmp 'mdapos.md') -Encoding UTF8 -Value @(
      'Run `gh pr list` when it''s safe <!-- the usual flag is --repo bobowsh/dsh-bots -->'
    )
    Set-Content -LiteralPath (Join-Path $tmp 'mdapos2.md') -Encoding UTF8 -Value @(
      'Use --repo when it''s unclear <!-- gh pr list --state open -->'
    )
    # a splat defined in a .js file strips // comments before reading the body
    Set-Content -LiteralPath (Join-Path $tmp 'splatjs.js') -Encoding UTF8 -Value @(
      "`$R = @('--repo','bobowsh/dsh-bots') // trailing note",
      'gh pr list @R'
    )
    # the last assignment wins
    Set-Content -LiteralPath (Join-Path $tmp 'splatre.ps1') -Encoding UTF8 -Value @(
      "`$R = @('--repo','bobowsh/dsh-bots')",
      "`$R = @('-q')",
      'gh pr list @R'
    )
    $prose = (Test-File (Join-Path $tmp 'prose.md') $allow $known)
    $bad = (Test-File (Join-Path $tmp 'bad.ps1') $allow $known)
    $commented = (Test-File (Join-Path $tmp 'commented.ps1') $allow $known)
    $good = (Test-File (Join-Path $tmp 'good.ps1') $allow $known)
    $cont = (Test-File (Join-Path $tmp 'continuation.ps1') $allow $known)
    $two = (Test-File (Join-Path $tmp 'twocalls.ps1') $allow $known)
    $ex = (Test-File (Join-Path $tmp 'exempt.md') $allow $known)
    $skip = (Test-File (Join-Path $tmp 'skipped.md') $allow $known)
    $sub = (Test-File (Join-Path $tmp 'sub.md') $allow $known)
    $repoOk = (Test-File (Join-Path $tmp 'repo.ps1') $allow $known)
    $repoBad = (Test-File (Join-Path $tmp 'repobad.ps1') $allow $known)
    $comment = (Test-File (Join-Path $tmp 'comment.ps1') $allow $known)
    $splat = (Test-File (Join-Path $tmp 'splat.ps1') $allow $known)
    $repoEdge = (Test-File (Join-Path $tmp 'repoedge.ps1') $allow $known)
    $quotePound = (Test-File (Join-Path $tmp 'quotepound.ps1') $allow $known)
    $repoEdge2 = (Test-File (Join-Path $tmp 'repoedge2.ps1') $allow $known)
    $repoCount = (Test-File (Join-Path $tmp 'repocount.ps1') $allow $known)
    $splatRaw = (Test-File (Join-Path $tmp 'splatraw.ps1') $allow $known)
    $searchHash = (Test-File (Join-Path $tmp 'searchhash.ps1') $allow $known)
    $pipe = (Test-File (Join-Path $tmp 'pipe.ps1') $allow $known)
    $mdApos = (Test-File (Join-Path $tmp 'mdapos.md') $allow $known)
    $mdApos2 = (Test-File (Join-Path $tmp 'mdapos2.md') $allow $known)
    $splatJs = (Test-File (Join-Path $tmp 'splatjs.js') $allow $known)
    $splatRe = (Test-File (Join-Path $tmp 'splatre.ps1') $allow $known)
    $checks = @(
      @{ Name = 'calls without --repo are caught (2 hits)'; Ok = ($bad.Issues.Count -eq 2); Detail = "got $($bad.Issues.Count)" },
      @{ Name = 'a command written inside a comment is not a call'; Ok = ($commented.Issues.Count -eq 0); Detail = "got $($commented.Issues.Count)" },
      @{ Name = '--repo / -R / --repo= / -R= all count'; Ok = ($good.Issues.Count -eq 0); Detail = "got $($good.Issues.Count)" },
      @{ Name = 'a PowerShell continuation line is joined and caught'; Ok = ($cont.Issues.Count -eq 1); Detail = "got $($cont.Issues.Count)" },
      @{ Name = 'one call does not vouch for its neighbour on the same line'; Ok = ($two.Issues.Count -eq 2); Detail = "got $($two.Issues.Count)" },
      @{ Name = 'exempt subcommands pass'; Ok = ($ex.Issues.Count -eq 0); Detail = "got $($ex.Issues.Count)" },
      @{ Name = 'the gh-no-repo-ok marker exempts the line, and is reported'; Ok = ($ex.Exempt.Count -eq 1); Detail = "got $($ex.Exempt.Count)" },
      @{ Name = 'a file with its own gh-repo-check: off line is skipped'; Ok = ($skip.Skipped -and $skip.Issues.Count -eq 0); Detail = '' },
      @{ Name = 'prose mentioning gh is not flagged'; Ok = ($prose.Issues.Count -eq 0); Detail = "got $($prose.Issues.Count)" },
      @{ Name = 'prose mentioning the marker does not switch the file off'; Ok = (-not $prose.Skipped); Detail = '' },
      @{ Name = 'markdown: a trailing backslash is not a continuation'; Ok = ($sub.Issues.Count -eq 1 -and -not $sub.Skipped); Detail = "got $($sub.Issues.Count)" },
      @{ Name = 'gh repo with a positional owner/repo is accepted (no --repo flag exists)'; Ok = ($repoOk.Issues.Count -eq 0); Detail = "got $($repoOk.Issues.Count)" },
      @{ Name = 'a bare `gh repo view` that falls back to the default is caught'; Ok = ($repoBad.Issues.Count -eq 2); Detail = "got $($repoBad.Issues.Count)" },
      @{ Name = 'a trailing comment saying --repo does not count'; Ok = ($comment.Issues.Count -eq 1); Detail = "got $($comment.Issues.Count)" },
      @{ Name = 'a splat defined in the same file with --repo counts'; Ok = ($splat.Issues.Count -eq 0); Detail = "got $($splat.Issues.Count)" },
      @{ Name = 'gh repo clone/-q with owner/repo counts, a bare gh repo list does not'; Ok = ($repoEdge.Issues.Count -eq 1); Detail = "got $($repoEdge.Issues.Count)" },
      @{ Name = 'a # inside a quoted argument is not a comment (--repo after it still counts)'; Ok = ($quotePound.Issues.Count -eq 0); Detail = "got $($quotePound.Issues.Count)" },
      @{ Name = 'gh repo: a path in a comment or a --json value is not an owner/repo'; Ok = ($repoEdge2.Issues.Count -eq 2); Detail = "got $($repoEdge2.Issues.Count)" },
      @{ Name = 'gh repo: a flag value (`-L 30`) is not an owner, a bare owner first is'; Ok = ($repoCount.Issues.Count -eq 1); Detail = "got $($repoCount.Issues.Count)" },
      @{ Name = 'a splat without --repo (--raw) does not count'; Ok = ($splatRaw.Issues.Count -eq 1); Detail = "got $($splatRaw.Issues.Count)" },
      @{ Name = 'a # inside a quoted --search value does not cut the --repo after it'; Ok = ($searchHash.Issues.Count -eq 0); Detail = "got $($searchHash.Issues.Count)" },
      @{ Name = 'a pipeline target is not an owner/repo (gh repo list | Select-String x/y)'; Ok = ($pipe.Issues.Count -eq 1); Detail = "got $($pipe.Issues.Count)" },
      @{ Name = 'markdown: an apostrophe does not swallow the comment (fail-closed)'; Ok = ($mdApos.Issues.Count -eq 1); Detail = "got $($mdApos.Issues.Count)" },
      @{ Name = 'markdown: a call inside <!-- --> is a comment, not a call'; Ok = ($mdApos2.Issues.Count -eq 0); Detail = "got $($mdApos2.Issues.Count)" },
      @{ Name = 'a .js splat definition strips // before reading --repo'; Ok = ($splatJs.Issues.Count -eq 0); Detail = "got $($splatJs.Issues.Count)" },
      @{ Name = 'a splat reassigned without --repo fails (last assignment wins)'; Ok = ($splatRe.Issues.Count -eq 1); Detail = "got $($splatRe.Issues.Count)" }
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
$missing = New-Object System.Collections.Generic.List[string]
$files = Expand-Targets $Path $Include $ExcludeDir ([ref]$missing)
if ($missing.Count -gt 0) {
  # A typo in -Path must not pass as "clean": exit 0 is this tool's promise.
  Write-Host "[FAIL] path(s) do not exist: $($missing -join ', ')" -ForegroundColor Red
  Write-Host '       check the -Path argument (comma separated); nothing was verified' -ForegroundColor Yellow
  exit 2
}
if ($files.Count -eq 0) {
  Write-Host "[FAIL] nothing to scan under: $($Path -join ', ')" -ForegroundColor Red
  exit 2
}

$allIssues = New-Object System.Collections.Generic.List[object]
$allExempt = New-Object System.Collections.Generic.List[object]
$skipped = New-Object System.Collections.Generic.List[string]
foreach ($f in $files) {
  if ($SelfPath -and ($f -ieq $SelfPath)) { continue }
  $r = Test-File $f $AllowSubcommand $KnownSubcommand
  if ($r.Skipped) { $skipped.Add($f) }
  foreach ($i in $r.Issues) { $allIssues.Add($i) }
  foreach ($e in $r.Exempt) { $allExempt.Add($e) }
}

if (-not $Quiet) {
  Write-Host "scanned files: $($files.Count) ($($skipped.Count) skipped by marker)"
}
foreach ($s in $skipped) { if (-not $Quiet) { Write-Host "  [skip] $s" -ForegroundColor DarkGray } }
if (-not $Quiet -and $SelfPath) { Write-Host "  [skip-self] $SelfPath (its self-test builds unformatted fixtures on purpose)" -ForegroundColor DarkGray }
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
Write-Host 'fix: add `--repo bobowsh/<repo>` (or `-R bobowsh/<repo>`) to that call, or set the fallback once:' -ForegroundColor Yellow
Write-Host '      `gh repo ...` has no --repo flag: write the repo positionally, e.g. `gh repo view bobowsh/dsh-bots`.' -ForegroundColor Yellow
Write-Host '     gh repo set-default bobowsh/<repo>' -ForegroundColor Yellow
Write-Host 'why: see docs/conventions/gh-cli.md' -ForegroundColor Yellow
exit 1
