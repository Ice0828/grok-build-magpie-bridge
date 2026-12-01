param(
  [Parameter(Position = 0)]
  [string]$Command = 'setup',
  [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
  [string[]]$ExtraArgs
)

$ErrorActionPreference = 'Stop'
$PackageDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Find-Runtime {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node) { return $node.Source }
  $bun = Get-Command bun -ErrorAction SilentlyContinue
  if ($bun) { return $bun.Source }
  $magpieBun = Get-ChildItem -Path "$env:LOCALAPPDATA\magpie\bun\*\*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($magpieBun) { return $magpieBun.FullName }
  throw 'Error: Neither node nor bun runtime was found.'
}

$Runtime = Find-Runtime
$InstallJs = Join-Path $PackageDir 'install.js'

switch ($Command.ToLowerInvariant()) {
  { $_ -in 'setup', 'install' } { & $Runtime $InstallJs setup }
  'status' { & $Runtime $InstallJs status }
  'doctor' { & $Runtime $InstallJs doctor @ExtraArgs }
  { $_ -in 'uninstall', 'remove' } { & $Runtime $InstallJs uninstall }
  default {
    Write-Host 'Usage: .\setup.ps1 [setup|status|doctor|uninstall]'
    exit 1
  }
}
