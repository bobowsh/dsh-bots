#Requires -Version 5.1
<#
  sandbox-common.ps1  (DBOTS-147)
  One place for everything the sandbox scripts must agree on. Dot-source it:

      . (Join-Path $PSScriptRoot 'sandbox-common.ps1')

  Why a shared file: the first version of this toolchain wrote the baseline folder twice
  (new-sandbox built <Root>\_guard, assert-no-home-writes hard-coded E:\dsbot-work\sandbox\_guard),
  so a non-default -Root produced a baseline that cleanup could not find. Any constant that two
  scripts need lives here and nowhere else.

  1. Norm                  - absolute path, no trailing backslash
  2. Test-SandboxRoot      - -Root must be E:\dsbot-work\sandbox or a directory below it; the drive
                             root, D:\Users, D:\LinkBots and every repository folder are refused
  3. Get-NormalizedTaskId  - the id used for the folder AND the baseline name (one helper, both sides)
  4. Get-GuardBaselineDir / Get-GuardBaselinePath - where the begin/end baseline lives
#>

$script:SANDBOX_ALLOWED_ROOT = 'E:\dsbot-work\sandbox'
$script:SANDBOX_FORBIDDEN_ROOTS = @('D:\Users\bobowsh', 'C:\Users', 'D:\LinkBots', 'D:\LinkBot')

function Norm([string]$p) {
  return [System.IO.Path]::GetFullPath($p).TrimEnd('\')
}

function Get-SandboxAllowedRoot { return $script:SANDBOX_ALLOWED_ROOT }

function Get-SandboxForbiddenRoots { return @($script:SANDBOX_FORBIDDEN_ROOTS) }

# Returns $true when -Root is the allowed sandbox base or a directory below it.
# Everything else ($Reason gets the message) is refused: E:\ root, D:\Users\bobowsh,
# D:\LinkBots, a repository checkout, any other drive or folder.
function Test-SandboxRoot([string]$Root, [ref]$Reason) {
  $allowed = Norm $script:SANDBOX_ALLOWED_ROOT
  $r = $null
  try { $r = Norm $Root }
  catch { $Reason.Value = "refused -Root '$Root': not a valid path"; return $false }
  if ($r -ieq $allowed -or $r.StartsWith($allowed + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
  $Reason.Value = ("refused -Root '{0}': every sandbox must live under '{1}' (the drive root, D:\Users\bobowsh, D:\LinkBots and repository folders are rejected)" -f $r, $allowed)
  return $false
}

# Normalizes a task id instead of rejecting it (DBOTS-147): separators / whitespace / illegal
# characters become '-', so 't4tu9jnds (2)' -> 't4tu9jnds-2' and -Round N -> '<id>-rerunN'.
# Returns @{ id; raw; changed; error }: id is $null when nothing safe is left.
function Get-NormalizedTaskId([string]$Raw, [int]$Round = 0) {
  $incoming = [string]$Raw
  $id = $incoming.Trim()
  $id = $id -replace '[\\/:*?"<>|\s]+', '-'
  $id = $id -replace '[^A-Za-z0-9._-]', '-'
  $id = $id -replace '-{2,}', '-'
  $id = $id.Trim('-', '.', '_')
  if ($Round -gt 0) {
    $id = ($id -replace '-rerun\d+$', '') + "-rerun$Round"
  }
  if ([string]::IsNullOrWhiteSpace($id)) {
    return [pscustomobject]@{ id = $null; raw = $incoming; changed = $false; error = "invalid TaskId '$incoming': nothing usable after normalization" }
  }
  if ($id.Length -gt 64) { $id = $id.Substring(0, 64).TrimEnd('-', '.', '_') }
  if ($id -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') {
    return [pscustomobject]@{ id = $null; raw = $incoming; changed = $false; error = "invalid TaskId '$incoming' -> '$id' (still not a safe folder name)" }
  }
  return [pscustomobject]@{ id = $id; raw = $incoming; changed = ($id -ne $incoming); error = $null }
}

# <Root>\_guard holds home-baseline.json (and the -Deep sibling <baseline>.deep.json).
function Get-GuardBaselineDir([string]$Root) {
  return (Join-Path (Norm $Root) '_guard')
}

function Get-GuardBaselinePath([string]$Root, [string]$Id) {
  $name = if ($Id) { "$Id.home-baseline.json" } else { 'home-baseline.json' }
  return (Join-Path (Get-GuardBaselineDir $Root) $name)
}
