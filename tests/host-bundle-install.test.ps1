# Exercise the actual installer on a disposable fixture, not a running host.
# The isolated listener probe is controlled by the test; production still calls netstat.exe.
$ErrorActionPreference='Stop'
$repo=Split-Path -Parent $PSScriptRoot
$installer=Join-Path $repo 'scripts/install-host-bundle.ps1'
$root=Join-Path $repo ('.tmp/host-install-test-'+[guid]::NewGuid().ToString('N'))
$env:CODEX_MOBILEUI_TEST_LISTENER='0'
function netstat.exe { $global:LASTEXITCODE=0; if($env:CODEX_MOBILEUI_TEST_LISTENER -eq '1'){'  TCP 127.0.0.1:4191 0.0.0.0:0 LISTENING 1234'} }
function Assert($condition,[string]$message) { if(-not $condition){throw $message} }
function Fixture([string]$name,[string]$revision,[string]$content) {
  $stage=Join-Path $root ('.tmp/'+$name)
  $files=@{'dist/gateway/main.js'=$content;'scripts/web-bridge.mjs'="import './dependency.mjs'";'scripts/dependency.mjs'='export {}';'scripts/mobile-launcher.ps1'='launcher';'scripts/gateway-only.ps1'='gateway';'node_modules/ws/package.json'='{}';'HOST-REVISION.txt'=$revision}
  foreach($required in @('scripts/mobile-app-server.ps1','scripts/managed-runtime.mjs','scripts/install-host-bundle.ps1','scripts/install-gateway-task.ps1','scripts/login-dsh.mjs','Start-CodexMobile.cmd','Stop-CodexMobile.cmd','Login-CodexMobile.cmd','Login-DshMobile.cmd','node_modules/ws/index.js','node_modules/ws/wrapper.mjs')){$files[$required]='// fixture'}
  $manifest=@(foreach($relative in $files.Keys){
    $path=Join-Path $stage $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force | Out-Null
    [IO.File]::WriteAllText($path,$files[$relative],[Text.UTF8Encoding]::new($false))
    (Get-FileHash $path -Algorithm SHA256).Hash.ToLowerInvariant()+'  '+$relative
  })
  $manifest | Set-Content -LiteralPath (Join-Path $stage 'MANIFEST.sha256') -Encoding ascii
  return $stage
}
try {
  New-Item -ItemType Directory -Path (Join-Path $root 'scripts'),(Join-Path $root '.state') -Force | Out-Null
  'launcher' | Set-Content (Join-Path $root 'scripts/mobile-launcher.ps1')
  'private-state' | Set-Content (Join-Path $root '.state/private')
  'private-env' | Set-Content (Join-Path $root '.env')
  $a=Fixture 'a' ('a'*40) 'version A'
  $b=Fixture 'b' ('b'*40) 'version B'
  $private=(Get-FileHash (Join-Path $root '.state/private'),(Join-Path $root '.env')).Hash -join ':'
  & $installer -Action Verify -BundleDirectory $a -Root $root
  $missing=Fixture 'missing' ('c'*40) 'version C'
  Remove-Item -LiteralPath (Join-Path $missing 'scripts/dependency.mjs')
  $manifest=Join-Path $missing 'MANIFEST.sha256'
  @(Get-Content -LiteralPath $manifest | Where-Object {$_ -notmatch 'scripts/dependency.mjs$'}) | Set-Content -LiteralPath $manifest -Encoding ascii
  $blocked=$false
  try{& $installer -Action Verify -BundleDirectory $missing -Root $root}catch{$blocked=$_.Exception.Message -match 'Missing module'}
  Assert $blocked 'Missing imported module was not rejected'
  $env:CODEX_MOBILEUI_TEST_LISTENER='1'
  $blocked=$false
  try{& $installer -Action Apply -BundleDirectory $a -Root $root}catch{$blocked=$_.Exception.Message -match 'still listening';if(-not $blocked){throw}}
  Assert $blocked 'Running host was not rejected'
  $env:CODEX_MOBILEUI_TEST_LISTENER='0'
  foreach($stage in @($a,$b,$a)){
    & $installer -Action Apply -BundleDirectory $stage -Root $root
    Assert ((Get-FileHash (Join-Path $stage 'dist/gateway/main.js')).Hash -eq (Get-FileHash (Join-Path $root 'dist/gateway/main.js')).Hash) 'Installed content mismatch'
    Assert ((Get-Content (Join-Path $stage 'HOST-REVISION.txt') -Raw) -eq (Get-Content (Join-Path $root 'HOST-REVISION.txt') -Raw)) 'Installed Git revision mismatch'
    Assert (-not (Test-Path (Join-Path $stage '.rollback'))) 'Unexpected backup'
  }
  Assert (((Get-FileHash (Join-Path $root '.state/private'),(Join-Path $root '.env')).Hash -join ':') -eq $private) 'Private state changed'
  'tampered' | Set-Content (Join-Path $b 'dist/gateway/main.js')
  $blocked=$false
  try{& $installer -Action Apply -BundleDirectory $b -Root $root}catch{$blocked=$_.Exception.Message -match 'Manifest mismatch'}
  Assert $blocked 'Tampered artifact was not rejected'
  Assert ((Get-Content (Join-Path $root 'HOST-REVISION.txt') -Raw) -eq ('a'*40)) 'Rejected install changed revision'
  Write-Output 'PASS: Git-revision install, forward and prior revision reinstall, active-service refusal, tamper refusal, no backups, private state preserved.'
} finally {Remove-Item Env:CODEX_MOBILEUI_TEST_LISTENER -ErrorAction SilentlyContinue;if(Test-Path -LiteralPath $root){Remove-Item -LiteralPath $root -Recurse -Force}}
