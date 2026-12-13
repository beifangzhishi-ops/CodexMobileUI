# Single-root, code-only host update. Stop only the verified Gateway and Web Agent
# before Apply; native App Server and private data remain in place.
# Recovery is another verified install of a bundle rebuilt from a Git commit.
param(
  [ValidateSet('Verify','Apply')][string]$Action = 'Verify',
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

function Assert-CodePath([string]$relative) {
  if ($relative -notmatch '^(?:scripts/[A-Za-z0-9_.-]+\.(?:ps1|mjs|yml)|dist/(?:gateway|shared)/[A-Za-z0-9_./-]+\.(?:js|json|map)|node_modules/ws/[A-Za-z0-9_./-]+|(?:Start-CodexMobile|Stop-CodexMobile|Login-CodexMobile|Login-DshMobile)\.cmd|package\.json|HOST-README\.txt|HOST-REVISION\.txt|\.env\.example)$' -or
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
  foreach ($required in @('dist/gateway/main.js','scripts/web-bridge.mjs','scripts/mobile-launcher.ps1','scripts/gateway-only.ps1','scripts/mobile-app-server.ps1','scripts/managed-runtime.mjs','scripts/install-host-bundle.ps1','scripts/install-gateway-task.ps1','scripts/login-dsh.mjs','Start-CodexMobile.cmd','Stop-CodexMobile.cmd','Login-CodexMobile.cmd','Login-DshMobile.cmd','node_modules/ws/package.json','HOST-REVISION.txt')) {
    if (-not $entries.ContainsKey($required)) { throw "Missing required file: $required" }
  }
  # Validate dependency closure from the staged files, not from the installed
  # root (which can hide missing dependencies behind stale code).
  foreach($required in @('node_modules/ws/index.js','node_modules/ws/wrapper.mjs')){
    if(-not $entries.ContainsKey($required)){throw "Missing module: $required"}
  }
  foreach($relative in $entries.Keys){
    if($relative -notmatch '^(?:dist/(?:gateway|shared)/.*\.js|scripts/.*\.mjs|node_modules/ws/.*\.(?:js|mjs))$'){continue}
    $file=Resolve-SafePath $bundle $relative
    $code=Get-Content -LiteralPath $file -Raw
    $dependencies=@()
    foreach($match in [regex]::Matches($code, '(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["''](\.{1,2}/[^"'']+)["'']')){
      $path=[IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $file) $match.Groups[1].Value))
      if(-not $path.StartsWith($bundle+'\',[StringComparison]::OrdinalIgnoreCase)){throw "Module outside bundle: $relative"}
      $dependencies+=$path.Substring($bundle.Length+1).Replace('\','/')
    }
    foreach($match in [regex]::Matches($code, 'pathToFileURL\(resolve\(["''](dist/[^"'']+)["'']\)')){
      $dependencies+=$match.Groups[1].Value
    }
    foreach($dependency in $dependencies){
      if(-not $entries.ContainsKey($dependency) -and -not ($relative.StartsWith('node_modules/ws/') -and $entries.ContainsKey($dependency+'.js'))){throw "Missing module: $dependency (required by $relative)"}
    }
  }
  $revision=(Get-Content -LiteralPath (Resolve-SafePath $bundle 'HOST-REVISION.txt') -Raw).Trim()
  if ($revision -cnotmatch '^[a-f0-9]{40}$') { throw 'Invalid source Git revision.' }
  return $entries
}
$entries=Get-Manifest
$revision=(Get-Content -LiteralPath (Resolve-SafePath $bundle 'HOST-REVISION.txt') -Raw).Trim()
Write-Output "Verified $($entries.Count) host code files from Git $revision."
if ($Action -eq 'Verify') { return }
Assert-ServicesStopped
$changes=@()
# Retired compiled public transport is not part of the current production bundle.
$retired=@('dist/gateway/http.js','dist/gateway/oauth.js') | Where-Object {-not $entries.ContainsKey($_)}
foreach ($relative in @($entries.Keys)+@($retired)) {
  $target=Resolve-SafePath $root $relative; $existed=Test-Path -LiteralPath $target -PathType Leaf
  $before=if($existed){(Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()}else{$null}
  if (($entries.ContainsKey($relative) -and $before -eq $entries[$relative]) -or (-not $entries.ContainsKey($relative) -and -not $existed)) { continue }
  if ((Test-Path -LiteralPath $target) -and -not $existed) { throw "Code target is not a file: $relative" }
  $changes+=$relative
}
# Write the installed revision last, after every code file was verified.
$ordered=@($changes | Where-Object {$_ -ne 'HOST-REVISION.txt'}) + @('HOST-REVISION.txt')
try {
  # An interrupted install must not claim that the previous revision is live.
  $installedRevision=Resolve-SafePath $root 'HOST-REVISION.txt'
  if (Test-Path -LiteralPath $installedRevision -PathType Leaf) { Remove-Item -LiteralPath $installedRevision -Force }
  foreach ($relative in $ordered) {
    $target=Resolve-SafePath $root $relative
    if (-not $entries.ContainsKey($relative)) { Remove-Item -LiteralPath $target -Force; continue }
    $source=Resolve-SafePath $bundle $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    Copy-Item -LiteralPath $source -Destination $target -Force
    if ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant() -ne $entries[$relative]) { throw "Installed hash mismatch: $relative" }
  }
} catch { throw "Install incomplete. Keep services stopped; rerun Apply with this or a known-good Git-built bundle. $($_.Exception.Message)" }
Write-Output "Installed Git $revision ($($changes.Count) changed code files); private state unchanged."
