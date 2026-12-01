$ErrorActionPreference = 'Stop'

$BridgePackage = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cursor-bridge-build-" + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $TempRoot -Force | Out-Null

try {
  $ByokRepo = if ($env:CURSOR_BYOK_REPO) { $env:CURSOR_BYOK_REPO } else { 'https://github.com/leookun/cursor-byok.git' }
  $SourceDir = Join-Path $TempRoot 'source'

  git clone --branch v1.0.1 --depth 1 $ByokRepo $SourceDir
  if ($LASTEXITCODE -ne 0) { throw "git clone failed" }

  $HeadRev = (git -C $SourceDir rev-parse HEAD).Trim()
  if ($HeadRev -ne '2068ab20513288e6a0289d33febe872a30608610') {
    throw "Unexpected upstream revision: $HeadRev"
  }

  git -C $SourceDir apply (Join-Path $BridgePackage 'source.patch')
  if ($LASTEXITCODE -ne 0) { throw "git apply source.patch failed" }

  Write-Host '==> Running Cargo unit tests for patched engine...'
  cargo test --manifest-path (Join-Path $SourceDir 'Cargo.toml') -p cursor-server --lib --bins
  if ($LASTEXITCODE -ne 0) { throw "cargo test failed" }

  $Jobs = if ($env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS } else { '2' }
  $env:CARGO_BUILD_JOBS = $Jobs
  cargo build --manifest-path (Join-Path $SourceDir 'Cargo.toml') --release --locked -p cursor-server --bin cursor-magpie-bridge
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }

  $BinDir = Join-Path $BridgePackage 'bin'
  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
  # The Rust crate still produces cursor-magpie-bridge.exe; only the installed
  # file name follows the package, so the patch and engine digest stay put.
  $BuiltExe = Join-Path $SourceDir 'target\release\cursor-magpie-bridge.exe'
  $DestExe = Join-Path $BinDir 'grok-build-magpie-bridge.exe'
  Copy-Item -Path $BuiltExe -Destination $DestExe -Force

  $Pkg = Get-Content -Raw (Join-Path $BridgePackage 'package.json') | ConvertFrom-Json
  $IntegrityPath = Join-Path $BridgePackage 'integrity.json'
  $Existing = if (Test-Path $IntegrityPath) { Get-Content -Raw $IntegrityPath | ConvertFrom-Json } else { [PSCustomObject]@{} }
  $EngineVer = (& $DestExe --version).Trim()
  $PinnedVer = if ($Existing.engine_version) { $Existing.engine_version } else { '0.3.0' }
  if ($EngineVer -ne $PinnedVer) {
    throw "Expected engine version $PinnedVer, got $EngineVer"
  }

  $Digest = (Get-FileHash -Path $DestExe -Algorithm SHA256).Hash.ToLowerInvariant()
  $Arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $Existing | Add-Member -NotePropertyName 'version' -NotePropertyValue $Pkg.version -Force
  $Existing | Add-Member -NotePropertyName 'engine_version' -NotePropertyValue $EngineVer -Force
  $Existing | Add-Member -NotePropertyName "engine_win32_$Arch" -NotePropertyValue $Digest -Force
  $Existing | Add-Member -NotePropertyName 'engine' -NotePropertyValue $Digest -Force
  ($Existing | ConvertTo-Json -Depth 4) + "`n" | Set-Content -Path $IntegrityPath -Encoding UTF8
} finally {
  if (Test-Path $TempRoot) {
    Remove-Item -Path $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
