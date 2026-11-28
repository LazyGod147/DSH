#Requires -Version 5.1
<#
.SYNOPSIS
    Собирает дистрибутив набора DSH из корня репозитория в dsh-friend-kit.zip.

.DESCRIPTION
    Запуск из корня репозитория:  pwsh -File tools\pack.ps1
    Архив кладётся в родительскую папку (рядом с репозиторием).
    Исключаются: .git, tools, .gitignore, AGENTS.md, *.zip, _tmp.
    Сам архив в репозиторий не коммитится (см. .gitignore).

.PARAMETER OutputPath
    Необязательный путь к архиву. По умолчанию <родитель репозитория>\dsh-friend-kit.zip.
#>
[CmdletBinding()]
param(
    [string]$OutputPath
)

$ErrorActionPreference = 'Stop'

# tools\ лежит в корне репозитория, поэтому корень — родитель каталога скрипта.
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputPath) {
    $OutputPath = Join-Path (Split-Path -Parent $repoRoot) 'dsh-friend-kit.zip'
}
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)

$excludeNames = @('.git', 'tools', '.gitignore', 'AGENTS.md', '_tmp')

$items = @(Get-ChildItem -LiteralPath $repoRoot -Force | Where-Object {
        ($excludeNames -notcontains $_.Name) -and
        ($_.Extension -ne '.zip') -and
        ($_.Name -notlike '*.log')
    })

if (-not $items -or $items.Count -eq 0) {
    throw "В $repoRoot нечего паковать: все элементы исключены."
}

if (Test-Path -LiteralPath $OutputPath) {
    Remove-Item -LiteralPath $OutputPath -Force
}

Compress-Archive -Path ($items | ForEach-Object { $_.FullName }) -DestinationPath $OutputPath -CompressionLevel Optimal

# В Windows PowerShell 5.1 ZipFile не загружен по умолчанию.
try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop } catch { }
$archive = [System.IO.Compression.ZipFile]::OpenRead($OutputPath)
try {
    $entries = @($archive.Entries | ForEach-Object { $_.FullName })
}
finally {
    $archive.Dispose()
}

$sizeKb = [math]::Round((Get-Item -LiteralPath $OutputPath).Length / 1KB, 1)

Write-Host "Архив: $OutputPath"
Write-Host "Размер: $sizeKb KB, записей: $($entries.Count)"
Write-Host 'Содержимое:'
$entries | Sort-Object | ForEach-Object { Write-Host "  $_" }

$leaked = @($entries | Where-Object { $_ -like 'tools/*' -or $_ -like '*/.git/*' -or $_ -like '.git/*' -or $_ -like '*.zip' })
if ($leaked.Count -gt 0) {
    throw "В архив попали исключённые элементы: $($leaked -join ', ')"
}

Write-Host 'OK: tools\, .git\, *.zip внутрь не попали.'
