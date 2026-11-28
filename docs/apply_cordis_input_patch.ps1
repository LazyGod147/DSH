<#
  Applies the "input: [ text, image ]" patch produced from the CloseRouter
  gateway model list (https://api.closerouter.dev/v1/models).

  Run this from a session that can write to C:\Users\<USER>\.dsh (the sandboxed
  agent could not). It backs up the target first, then copies the patched file,
  then re-validates the YAML.

  Usage:
    pwsh -File apply_cordis_input_patch.ps1            # real run
    pwsh -File apply_cordis_input_patch.ps1 -DryRun    # show what would happen
#>
[CmdletBinding()]
param(
  [string]$Target   = "C:\Users\<USER>\.dsh\profiles\desktop\cordis.patch.yml",
  [string]$Source   = "",
  [string]$Pylibs   = "",
  [string]$Python   = "C:\Python314\python.exe",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if ($Source -eq "") { $Source = Join-Path $PSScriptRoot "cordis.patch.yml.patched" }
if ($Pylibs -eq "") { $Pylibs = Join-Path $PSScriptRoot "_pylibs" }

if (-not (Test-Path -LiteralPath $Source)) { throw "patched file not found: $Source" }
if (-not (Test-Path -LiteralPath $Target)) { throw "target file not found: $Target" }

# 1. backup, never overwrite an existing .bak
$bak = "$Target.bak"
if (Test-Path -LiteralPath $bak) {
  $bak = "$Target.bak." + (Get-Date -Format "yyyyMMdd-HHmmss")
}
Write-Host "target : $Target"
Write-Host "source : $Source"
Write-Host "backup : $bak"
if ($DryRun) { Write-Host "DryRun: no files written"; return }

Copy-Item -LiteralPath $Target -Destination $bak -Force
Copy-Item -LiteralPath $Source -Destination $Target -Force
Write-Host "applied."

# 2. validate result
$validate = Join-Path $PSScriptRoot "_validate.py"
if (-not (Test-Path -LiteralPath $Python)) {
  $found = Get-Command python, python3, py -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $Python = $found.Source }
}
if ((Test-Path $validate) -and (Test-Path -LiteralPath $Python)) {
  $env:PYTHONPATH = $Pylibs
  & $Python $validate $bak $Target
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "validation failed - restoring backup"
    Copy-Item -LiteralPath $bak -Destination $Target -Force
    exit 1
  }
} else {
  Write-Warning "validation skipped (python or _validate.py not found) - patched file is already in place"
}
