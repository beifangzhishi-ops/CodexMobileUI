# Assemble a deployable Windows host bundle without any Android / Expo source.
# Build the gateway first with `npm.cmd run build:gateway`.
param(
  [string]$OutputDirectory = '.tmp\mobile-host-release',
  [string]$SourceRoot = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = [IO.Path]::GetFullPath($SourceRoot)
$revision = (& git -C $root rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $revision -cnotmatch '^[a-f0-9]{40}$') { throw 'Host bundle requires a Git source revision.' }
if ((& git -C $root status --porcelain --untracked-files=normal) -or $LASTEXITCODE -ne 0) { throw 'Host bundle requires a clean source checkout.' }
$destination = if ([IO.Path]::IsPathRooted($OutputDirectory)) {
  [IO.Path]::GetFullPath($OutputDirectory)
} else {
  [IO.Path]::GetFullPath((Join-Path $root $OutputDirectory))
}
$rootPrefix = [IO.Path]::GetFullPath((Join-Path $root '.tmp')).TrimEnd([char]92) + [char]92
if (-not $destination.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Host bundle output must be inside this checkout .tmp.'
}
if (Test-Path -LiteralPath $destination) {
  throw "Refusing to overwrite existing host bundle: $destination"
}

$sourceFiles = @(
  'Start-CodexMobile.cmd',
  'Stop-CodexMobile.cmd',
  'Login-CodexMobile.cmd',
  'Login-DshMobile.cmd',
  'scripts\login-dsh.mjs',
  'scripts\mobile-app-server.ps1',
  'scripts\mobile-launcher.ps1',
  'scripts\managed-runtime.mjs',
  'scripts\gateway-only.ps1',
  'scripts\install-gateway-task.ps1',
  '.env.example'
)
$gatewayDir = Join-Path $root 'dist\gateway'
$sharedDir = Join-Path $root 'dist\shared'
$installer = Join-Path $PSScriptRoot 'install-host-bundle.ps1'
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw 'Missing deployment installer.' }
if (-not (Test-Path -LiteralPath $sharedDir -PathType Container)) { throw 'Missing compiled shared modules.' }
$wsDir = Join-Path $root 'node_modules\ws'
if (-not (Test-Path -LiteralPath (Join-Path $gatewayDir 'main.js'))) {
  throw 'Missing compiled Gateway. Run npm.cmd run build:gateway first.'
}
if (-not (Test-Path -LiteralPath (Join-Path $wsDir 'package.json'))) {
  throw 'Missing ws runtime module. Restore local npm dependencies first.'
}
foreach ($file in $sourceFiles) {
  if (-not (Test-Path -LiteralPath (Join-Path $root $file))) {
    throw "Missing host runtime file: $file"
  }
}

New-Item -ItemType Directory -Path $destination -Force | Out-Null
foreach ($file in $sourceFiles) {
  $target = Join-Path $destination $file
  New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $root $file) -Destination $target -ErrorAction Stop
}
Copy-Item -LiteralPath $installer -Destination (Join-Path $destination 'scripts\install-host-bundle.ps1')
# The Agent and its imported server modules run directly in scripts/ on
# host-only deployments. Browser assets belong solely to the Coordinator.
$agentDir = Join-Path $root 'web\server'
Get-ChildItem -LiteralPath $agentDir -File | Where-Object {
  $_.Extension -eq '.mjs' -or $_.Name -eq 'dsh-search.patch.yml'
} | ForEach-Object {
  $name = if ($_.Name -eq 'bridge.mjs') { 'web-bridge.mjs' } else { $_.Name }
  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $destination "scripts\$name")
}
New-Item -ItemType Directory -Path (Join-Path $destination 'dist') -Force | Out-Null
Copy-Item -LiteralPath $gatewayDir -Destination (Join-Path $destination 'dist\gateway') -Recurse
# A previous local TypeScript build may have left retired test-only modules.
foreach ($retired in @('http.js','oauth.js')) {
  $stale = Join-Path $destination "dist\gateway\$retired"
  # Old source revisions may import these files. Only omit test-only outputs.
  if ((Test-Path -LiteralPath $stale -PathType Leaf) -and -not (Select-String -LiteralPath (Join-Path $gatewayDir 'main.js') -SimpleMatch ('./'+$retired) -Quiet)) { Remove-Item -LiteralPath $stale -Force }
}
Copy-Item -LiteralPath $sharedDir -Destination (Join-Path $destination 'dist\shared') -Recurse
New-Item -ItemType Directory -Path (Join-Path $destination 'node_modules') -Force | Out-Null
Copy-Item -LiteralPath $wsDir -Destination (Join-Path $destination 'node_modules\ws') -Recurse

$wsVersion = (Get-Content (Join-Path $wsDir 'package.json') -Raw | ConvertFrom-Json).version
$appVersion = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$package = [ordered]@{
  name = 'codex-mobile-host'
  version = $appVersion
  private = $true
  description = 'Standalone App Server and HTTPS Gateway host bundle; no mobile application sources.'
  dependencies = @{ ws = $wsVersion }
}
$package | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $destination 'package.json') -Encoding utf8
$revision | Set-Content -LiteralPath (Join-Path $destination 'HOST-REVISION.txt') -Encoding ascii
@'
CodexMobileUI Windows Host Runtime

This is a deployment-only bundle. It contains no React Native/Expo/Android source.
Install Node.js 24.9 or later, npm, PowerShell and private Tailscale access.
Each host downloads the two kernels from the official npm registry.

1. Configure a private .env, Web Agent identity and peer credential on the target host.
2. For this dedicated App Server, CODEX_APP_SERVER_WS=ws://127.0.0.1:45891.
3. Run scripts\install-gateway-task.ps1 from this bundle to validate/migrate the
   on-demand Gateway task and the user-logon Startup task. Installation does not
   start them. Startup waits for one manifest-matched Tailscale IPv4 before it
   asks the Gateway task to run.
4. Start-CodexMobile.cmd remains the explicit manual start entry.
   Check ownership and existing listeners before switching a live Gateway.
5. Login-CodexMobile.cmd and Login-DshMobile.cmd authenticate each private profile.
6. Stop-CodexMobile.cmd stops only processes owned by this bundle.

The host's .env, .state, .runtime and CODEX_HOME are NOT part of the bundle.
Never copy the Android source tree, authentication data or runtime caches.
'@ | Set-Content -LiteralPath (Join-Path $destination 'HOST-README.txt') -Encoding utf8

$manifest = Get-ChildItem -LiteralPath $destination -Recurse -File | Where-Object {
  $_.Name -ne 'MANIFEST.sha256'
} | Sort-Object FullName | ForEach-Object {
  $relative = $_.FullName.Substring($destination.Length + 1).Replace('\', '/')
  $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  "$hash  $relative"
}
$manifest | Set-Content -LiteralPath (Join-Path $destination 'MANIFEST.sha256') -Encoding ascii
& $installer -Action Verify -BundleDirectory $destination -Root $root
Write-Output "Standalone host bundle created: $destination"
Write-Output "Files: $(@($manifest).Count); ws: $wsVersion"
