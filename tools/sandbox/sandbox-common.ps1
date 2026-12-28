#Requires -Version 5.1
<#
  sandbox-common.ps1  (DBOTS-147③)
  Shared helpers for new-sandbox.ps1 and assert-no-home-writes.ps1.
  Dot-source it; it defines no side effects and touches no files.

  Resolve-SandboxTaskId : keep the id safe to use as a folder name, but be
                          forgiving about what a person types:
                          "t4tu9jnds (2)" -> "t4tu9jnds-(2)" -> "t4tu9jnds-2".
                          A path separator or a bare . / .. is refused, never
                          rewritten (that is how a run could escape the root).
  Get-SandboxBaselineId : the id a guard baseline is filed under. A rerun
                          suffix (-rerun2, -round2, -retry3 ...) is dropped, so
                          "begin" and "end" always meet on the same file.
#>

function Resolve-SandboxTaskId {
  param([string]$TaskId)

  $raw = if ($null -eq $TaskId) { '' } else { [string]$TaskId }
  $raw = $raw.Trim()
  if (-not $raw) { throw "invalid TaskId: empty" }
  if ($raw -match '[\\/:*?"<>|]') {
    throw "invalid TaskId '$raw': contains a path separator or reserved character (never used as a path fragment)"
  }
  if ($raw -eq '.' -or $raw -eq '..') { throw "invalid TaskId '$raw'" }

  # Spaces, parentheses, '#', CJK ... become '-': a folder name, not a path.
  $slug = $raw -replace '[^A-Za-z0-9._-]', '-'
  $slug = $slug -replace '-{2,}', '-'
  $slug = $slug.Trim('-', '.')
  if (-not $slug) {
    throw "invalid TaskId '$raw': nothing usable after normalization (use letters and digits)"
  }
  if ($slug -notmatch '^[A-Za-z0-9]') { $slug = "t$slug" }
  if ($slug.Length -gt 64) { $slug = $slug.Substring(0, 64).TrimEnd('-', '.') }
  return $slug
}

function Get-SandboxBaselineId {
  param([string]$TaskId)
  $base = $TaskId -replace '(?i)-(rerun|round|run|again|retry)[0-9]*$', ''
  if (-not $base) { return $TaskId }
  return $base
}
