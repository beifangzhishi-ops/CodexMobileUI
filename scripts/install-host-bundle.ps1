# Single-root, code-only host update. Stop only the verified Gateway and Web Agent
# before Apply/Rollback; native App Server and private data remain in place.
param(
  [ValidateSet('Verify','Apply','Rollback')][string]$Action = 'Verify',
  [Parameter(Mandatory=$true)][string]$BundleDirectory,
  [string]$Root = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = [IO.Path]::GetFullPath($Root).TrimEnd([char]92)
$bundle = [IO.Path]::GetFullPath($BundleDirectory).TrimEnd([char]92)
$stageRoot = Join-Path $root '.tmp'
if (-not $bundle.StartsWith($stageRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Stage must be under the single host root .tmp.' }
if (-not (Test-Path -LiteralPath (Join-Path $root 'scripts\mobile-launcher.ps1') -PathType Leaf)) { throw 'Not the installed host root.' }
$backup = Join-Path $bundle '.rollback'
$receipt = Join-Path $backup 'receipt.json'

function Assert-CodePath([string]$relative) {
  if ($relative -notmatch '^(?:scripts/[A-Za-z0-9_.-]+\.(?:ps1|mjs|yml)|dist/(?:gateway|shared)/[A-Za-z0-9_./-]+\.(?:js|json|map)|node_modules/ws/[A-Za-z0-9_./-]+|(?:Start-CodexMobile|Stop-CodexMobile|Login-CodexMobile|Login-DshMobile)\.cmd|package\.json|HOST-README\.txt|\.env\.example)$' -or
      $relative.Split('/') -contains '..' -or $relative.Split('/') -contains '.') { throw "Forbidden host bundle path: $relative" }
}
function Resolve-SafePath([string]$base,[string]$relative) {
  Assert-CodePath $relative
  $path = $base
  foreach ($part in $relative.Split('/')) {
    $path = Join-Path $path $part
    if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Linked code path is forbidden.' }
  }
  return $path
}
function Assert-ServicesStopped {
  $lines = & netstat.exe -ano -p tcp
  if ($LASTEXITCODE -ne 0) { throw 'Unable to verify listener state.' }
  if (@($lines | Where-Object { $_ -match '^\s*TCP\s+(?:\S+:48889|(?:127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):4191)\s+\S+\s+LISTENING\s+\d+\s*$' }).Count) { throw 'Gateway or Web Agent is still listening. Stop verified owners before updating.' }
}
function Get-Manifest {
  if (-not (Test-Path -LiteralPath $bundle -PathType Container) -or ((Get-Item -LiteralPath $bundle).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Missing or linked stage.' }
  $manifest = Join-Path $bundle 'MANIFEST.sha256'
  if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw 'Missing manifest.' }
  $entries = @{}
  foreach ($line in (Get-Content -LiteralPath $manifest)) {
    if ($line -cnotmatch '^([a-f0-9]{64})  ([A-Za-z0-9_./-]+)$') { throw 'Invalid manifest entry.' }
    $hash=$Matches[1]; $relative=$Matches[2]; Assert-CodePath $relative
    if ($entries.ContainsKey($relative)) { throw 'Duplicate manifest path.' }
    $path=Resolve-SafePath $bundle $relative
    if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $hash) { throw "Manifest mismatch: $relative" }
    $entries[$relative]=$hash
  }
  foreach ($required in @('dist/gateway/main.js','scripts/web-bridge.mjs','scripts/mobile-launcher.ps1','scripts/gateway-only.ps1','node_modules/ws/package.json')) {
    if (-not $entries.ContainsKey($required)) { throw "Missing required file: $required" }
  }
  return $entries
}
function Restore-Code($changes) {
  foreach ($entry in $changes) {
    $relative=[string]$entry.path; $target=Resolve-SafePath $root $relative
    if ($entry.existed) {
      $source=Resolve-SafePath $backup $relative
      if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant() -ne $entry.before) { throw "Rollback hash mismatch: $relative" }
      New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
      Copy-Item -LiteralPath $source -Destination $target -Force
    } elseif (Test-Path -LiteralPath $target -PathType Leaf) { Remove-Item -LiteralPath $target -Force }
  }
}
if ($Action -eq 'Rollback') {
  Assert-ServicesStopped
  if (-not (Test-Path -LiteralPath $receipt -PathType Leaf)) { throw 'No rollback receipt.' }
  Restore-Code (ConvertFrom-Json -InputObject (Get-Content -LiteralPath $receipt -Raw))
  Write-Output 'Host code restored; private state unchanged.'
  return
}
$entries=Get-Manifest
Write-Output "Verified $($entries.Count) host code files."
if ($Action -eq 'Verify') { return }
Assert-ServicesStopped
if (Test-Path -LiteralPath $backup) { throw 'Existing rollback directory; use a fresh stage.' }
New-Item -ItemType Directory -Path $backup | Out-Null
$changes=@()
# Retired compiled public transport is not part of the current production bundle.
$retired=@('dist/gateway/http.js','dist/gateway/oauth.js') | Where-Object {-not $entries.ContainsKey($_)}
foreach ($relative in @($entries.Keys)+@($retired)) {
  $target=Resolve-SafePath $root $relative; $existed=Test-Path -LiteralPath $target -PathType Leaf
  $before=if($existed){(Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()}else{$null}
  if (($entries.ContainsKey($relative) -and $before -eq $entries[$relative]) -or (-not $entries.ContainsKey($relative) -and -not $existed)) { continue }
  if ($existed) {
    $save=Resolve-SafePath $backup $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $save) -Force | Out-Null
    Copy-Item -LiteralPath $target -Destination $save
  }
  $changes+=@{path=$relative;existed=$existed;before=$before}
}
ConvertTo-Json -InputObject @($changes) -Depth 3 | Set-Content -LiteralPath $receipt -Encoding UTF8
try {
  foreach ($entry in $changes) {
    $target=Resolve-SafePath $root $entry.path
    if (-not $entries.ContainsKey($entry.path)) { Remove-Item -LiteralPath $target -Force; continue }
    $source=Resolve-SafePath $bundle $entry.path
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    Copy-Item -LiteralPath $source -Destination $target -Force
    if ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant() -ne $entries[$entry.path]) { throw 'Installed hash mismatch.' }
  }
} catch { Restore-Code $changes; throw }
Write-Output "Applied $($changes.Count) changed code files in place; private state unchanged. Rollback receipt: $receipt"
