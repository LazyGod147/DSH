#requires -Version 5.1
<#
  Шаблон деплоя на сервер по SSH. Заполни $targets своими значениями.
  Запуск: powershell.exe -File deploy-setup\deploy.ps1 -Target app
  Альтернатива без SSH: GitHub Actions (.github/workflows/deploy.yml) — пуш в main сам дёргает деплой.
#>
param(
    [Parameter(Mandatory)][string]$Target,
    [string]$ServerHost,
    [string]$ServerUser,
    [string]$AppDir,
    [string]$ServiceName,
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'

$targets = @{
    app = @{ Host = '<SERVER_HOST>'; User = '<SERVER_USER>'; AppDir = '<APP_DIR>'; Service = '<SERVICE_NAME>'; Build = 'npm ci && npm run build' }
}

if (-not $targets.ContainsKey($Target)) {
    Write-Error "Неизвестная цель '$Target'. Доступно: $($targets.Keys -join ', ')"
}
$t = $targets[$Target]
if ($ServerHost) { $t.Host = $ServerHost }
if ($ServerUser) { $t.User = $ServerUser }
if ($AppDir)     { $t.AppDir = $AppDir }
if ($ServiceName){ $t.Service = $ServiceName }

if ($t.Host -like '<*') { Write-Error "Цель '$Target': не заполнен хост. Укажи -ServerHost или правь `$targets в deploy.ps1." }

function Invoke-Step([string]$What, [scriptblock]$Action) {
    Write-Host "== $What" -ForegroundColor Cyan
    & $Action
    if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { throw "Шаг провален ($LASTEXITCODE): $What" }
}

if (-not $SkipTests) {
    Invoke-Step 'Тесты локально' { & "C:\Program Files\Git\cmd\git.exe" status --short }
}

$remote = "$($t.User)@$($t.Host)"
$cmd = "set -e; cd '$($t.AppDir)'; git pull --ff-only; if [ -n '$($t.Build)' ]; then $($t.Build); fi; sudo systemctl restart $($t.Service); sudo systemctl is-active $($t.Service)"

Invoke-Step "Деплой на $remote" { & ssh -o BatchMode=yes $remote $cmd }

Write-Host "`nГотово: $Target задеплоен на $remote" -ForegroundColor Green
exit 0
