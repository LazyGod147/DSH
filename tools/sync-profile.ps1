#Requires -Version 5.1
<#
.SYNOPSIS
    Best-effort сверка живого профиля DSH с профилем в репозитории.

.DESCRIPTION
    Без параметров (по умолчанию) — ТОЛЬКО ЧТЕНИЕ: печатает diff между
    живым профилем %USERPROFILE%\.dsh\profiles\desktop\ и репозиторным
    profile-desktop\, а также предупреждает о похожем на секреты в живых файлах.

    -Apply — копирует живой профиль в репозиторий (profile-desktop\),
    заменяя абсолютные пути C:\Users\<кто-угодно>\... на C:\Users\<USER>\...
    и отказываясь писать, если в живом файле найдено похожее на реальный ключ
    (closerouter_..., sk-..., ghp_..., приватный ключ).

    ВНИМАНИЕ: -Apply требует доступа на запись за пределы рабочей директории
    (читает %USERPROFILE%\.dsh\) и в этой сессии НЕ тестировался. Запускай его
    осознанно и проверяй `git diff` перед коммитом.

.EXAMPLE
    pwsh -File tools\sync-profile.ps1
.EXAMPLE
    pwsh -File tools\sync-profile.ps1 -Apply
#>
[CmdletBinding()]
param(
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$repoProfile = Join-Path $repoRoot 'profile-desktop'
$liveProfile = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'

# Мусор и производные файлы, которые в репозиторий не переносятся.
$skipNames = @('node_modules', 'pnpm-lock.yaml', '.credentials.yaml')
$skipPatterns = @('*.bak', '*.bak.*', '*.log', '*.patched', '*.zip')

$secretPatterns = @(
    @{ Name = 'closerouter key'; Regex = 'closerouter_[A-Za-z0-9_\-]{8,}' },
    @{ Name = 'sk- key';         Regex = '\bsk-[A-Za-z0-9_\-]{16,}' },
    @{ Name = 'ghp token';       Regex = '\bghp_[A-Za-z0-9]{20,}' },
    @{ Name = 'private key';     Regex = '-----BEGIN [A-Z ]*PRIVATE KEY-----' },
    @{ Name = 'bearer token';    Regex = '(?i)\bbearer\s+[A-Za-z0-9_\-\.]{20,}' }
)

function Test-Skipped {
    param([System.IO.FileInfo]$File)
    if ($skipNames -contains $File.Name) { return $true }
    foreach ($p in $skipPatterns) { if ($File.Name -like $p) { return $true } }
    return $false
}

function Get-LiveFiles {
    param([string]$Root)
    if (-not (Test-Path -LiteralPath $Root)) { return @() }
    @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force |
        Where-Object { -not (Test-Skipped $_) } |
        Where-Object { $_.FullName -notlike '*\node_modules\*' })
}

function Find-Secrets {
    param([string]$Path)
    $hits = @()
    $lineNo = 0
    foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
        $lineNo++
        foreach ($p in $secretPatterns) {
            if ([regex]::IsMatch($line, $p.Regex)) {
                $hits += [pscustomobject]@{ Line = $lineNo; Kind = $p.Name }
            }
        }
    }
    $hits
}

if (-not (Test-Path -LiteralPath $liveProfile)) {
    Write-Host "Живой профиль не найден: $liveProfile" -ForegroundColor Yellow
    Write-Host 'Сверять нечего. Установи профиль по шагу 1 из README.md.'
    exit 1
}

Write-Host "Репозиторий: $repoProfile"
Write-Host "Живой:       $liveProfile"
Write-Host ''

# ---- Секреты в живом профиле -------------------------------------------------
$secretHits = 0
foreach ($f in (Get-LiveFiles -Root $liveProfile)) {
    $hits = @(Find-Secrets -Path $f.FullName)
    if ($hits.Count -gt 0) {
        $secretHits += $hits.Count
        $rel = $f.FullName.Substring($liveProfile.Length).TrimStart('\')
        foreach ($h in $hits) {
            Write-Host ("!! похоже на секрет: {0}:{1} ({2})" -f $rel, $h.Line, $h.Kind) -ForegroundColor Red
        }
    }
}
if ($secretHits -eq 0) {
    Write-Host 'Секретов в живом профиле не найдено.'
}
Write-Host ''

# ---- Diff ---------------------------------------------------------------------
$repoFiles = @(Get-ChildItem -LiteralPath $repoProfile -Recurse -File -Force | Where-Object { -not (Test-Skipped $_) })
$same = 0; $diff = 0; $missing = 0
foreach ($rf in $repoFiles) {
    $rel = $rf.FullName.Substring($repoProfile.Length).TrimStart('\')
    $lf = Join-Path $liveProfile $rel
    if (-not (Test-Path -LiteralPath $lf)) {
        $missing++
        Write-Host "НЕТ В ЖИВОМ:   $rel" -ForegroundColor Yellow
        continue
    }
    $repoLines = [System.IO.File]::ReadAllLines($rf.FullName)
    $liveLines = [System.IO.File]::ReadAllLines($lf)
    $d = @(Compare-Object -ReferenceObject $repoLines -DifferenceObject $liveLines)
    if ($d.Count -eq 0) {
        $same++
        Write-Host "совпадает:     $rel" -ForegroundColor DarkGray
        continue
    }
    $diff++
    Write-Host ("отличается:    {0}  (строк только в репо: {1}, только в живом: {2})" -f $rel,
        @($d | Where-Object { $_.SideIndicator -eq '<=' }).Count,
        @($d | Where-Object { $_.SideIndicator -eq '=>' }).Count) -ForegroundColor Cyan
    # первые расхождения, значения обрезаем — строки могут быть длинными и с ключами
    $shown = 0
    foreach ($item in $d) {
        if ($shown -ge 10) { Write-Host '    ...'; break }
        $text = [string]$item.InputObject
        if ($text.Length -gt 100) { $text = $text.Substring(0, 100) + '…' }
        $side = if ($item.SideIndicator -eq '<=') { 'repo' } else { 'live' }
        Write-Host ("    {0}: {1}" -f $side, $text)
        $shown++
    }
}

$liveOnly = @()
foreach ($lf in (Get-LiveFiles -Root $liveProfile)) {
    $rel = $lf.FullName.Substring($liveProfile.Length).TrimStart('\')
    if (-not (Test-Path -LiteralPath (Join-Path $repoProfile $rel))) { $liveOnly += $rel }
}

Write-Host ''
Write-Host "Итого: совпало $same, отличается $diff, нет в живом $missing; только в живом: $($liveOnly.Count)"
if ($liveOnly.Count -gt 0) {
    Write-Host 'Только в живом профиле (в репозиторий не входят или новые):'
    $liveOnly | Sort-Object | ForEach-Object { Write-Host "    $_" }
}

if (-not $Apply) {
    Write-Host ''
    Write-Host 'Режим только чтения. Чтобы перенести живой профиль в репозиторий: -Apply'
    exit 0
}

# ---- Apply ---------------------------------------------------------------------
Write-Host ''
Write-Host 'Apply: копирую живой профиль в репозиторий…' -ForegroundColor Yellow
if ($secretHits -gt 0) {
    Write-Host "ОТКАЗ: в живом профиле найдено похожее на реальный ключ ($secretHits совпадений)." -ForegroundColor Red
    Write-Host 'Убери секреты из живых файлов (ключи живут в .credentials.yaml) и повтори.'
    exit 2
}

$pathRegex = [regex]'(?i)C:([\\/])Users\1[^\\/"\s]+'
$written = 0
foreach ($rf in $repoFiles) {
    $rel = $rf.FullName.Substring($repoProfile.Length).TrimStart('\')
    $lf = Join-Path $liveProfile $rel
    if (-not (Test-Path -LiteralPath $lf)) { continue }
    $content = [System.IO.File]::ReadAllText($lf)
    if ($content -match '(?i)closerouter_[A-Za-z0-9_\-]{8,}|\bsk-[A-Za-z0-9_\-]{16,}') {
        Write-Host "ОТКАЗ: $rel содержит похожее на реальный ключ." -ForegroundColor Red
        exit 2
    }
    $new = $pathRegex.Replace($content, 'C:\Users\<USER>')
    [System.IO.File]::WriteAllText($rf.FullName, $new)
    $written++
    Write-Host "  записан $rel"
}
Write-Host "Готово: обновлено файлов $written. Проверь git diff перед коммитом."