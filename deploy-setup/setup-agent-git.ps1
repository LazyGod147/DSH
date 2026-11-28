#requires -Version 5.1
<#
  Подготовка машины к тому, чтобы агент мог коммитить/пушить/деплоить.
  Идемпотентно, ничего не пушит и не коммитит — только PATH, credential.helper и диагностика.
  Запуск: powershell.exe -File deploy-setup\setup-agent-git.ps1 [-WhatIfOnly]
#>
param([switch]$WhatIfOnly)

$ErrorActionPreference = 'Continue'
$GitDir     = 'C:\Program Files\Git\cmd'
$GitExe     = Join-Path $GitDir 'git.exe'
$ReposRoot  = Join-Path $env:USERPROFILE 'Documents\GitHub'
$Repos      = 'AtolAgent','KKT_Service','lbion-ledger-agent','Maze-Race','Survive','TutorNote','TutorNoteAPK'

function Step([string]$m) { Write-Host "`n== $m" -ForegroundColor Cyan }
function Note([string]$m) { Write-Host "   $m" }

Step '1. PATH: Git в user PATH'
$userPath = [Environment]::GetEnvironmentVariable('PATH','User')
$parts = @($userPath -split ';' | Where-Object { $_ })
if ($parts -contains $GitDir) { Note "уже есть: $GitDir" }
elseif ($WhatIfOnly)          { Note "БУДЕТ добавлено: $GitDir (режим --WhatIfOnly)" }
else {
    [Environment]::SetEnvironmentVariable('PATH', (($parts + $GitDir) -join ';'), 'User')
    Note "добавлено: $GitDir"
    Write-Host "   ВАЖНО: перезапусти DSH, иначе текущая оболочка git не увидит." -ForegroundColor Yellow
}

Step '2. Проверка доступа к GitHub (ничего не меняю)'
if (Test-Path $GitExe) {
    Note ("credential.helper: " + ((& $GitExe config --get-all credential.helper) -join ' -> '))
    Note 'helper=store в ~/.gitconfig перекрывает manager из системного gitconfig — так и должно быть, не меняй.'
    $probe = 'https://github.com/LazyGod147/AtolAgent.git'
    & $GitExe ls-remote $probe HEAD 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Note "доступ к $probe есть — пуш авторизуется" }
    else { Write-Host "   доступа нет (exit $LASTEXITCODE): в режиме workspace-write сеть заблокирована; нужен полный доступ" -ForegroundColor Yellow }
} else { Write-Host "   git.exe не найден: $GitExe" -ForegroundColor Red }

Step '3. Диагностика окружения'
if (Test-Path $GitExe) {
    Note (& $GitExe --version)
    Note ("user.name  = " + (& $GitExe config --global user.name))
    Note ("user.email = " + (& $GitExe config --global user.email))
} else { Note 'git: НЕ НАЙДЕН по ожидаемому пути' }
Note ("ssh.exe    = " + (Get-Command ssh -ErrorAction SilentlyContinue).Source)
$sshDir = Join-Path $env:USERPROFILE '.ssh'
$keys = @(Get-ChildItem $sshDir -Filter '*.pub' -ErrorAction SilentlyContinue)
if ($keys.Count) { Note ("SSH-ключи: " + ($keys.Name -join ', ')) }
else { Write-Host "   SSH-ключей нет в $sshDir — деплой по SSH работать не будет." -ForegroundColor Yellow }

Step '4. Состояние репозиториев (только чтение)'
if (Test-Path $ReposRoot) {
    foreach ($r in $Repos) {
        $p = Join-Path $ReposRoot $r
        if (-not (Test-Path (Join-Path $p '.git'))) { Write-Host "   $r — нет .git, пропуск" -ForegroundColor Yellow; continue }
        $last = (& $GitExe -C $p log --oneline -1) 2>&1
        $dirty = @((& $GitExe -C $p status --short) 2>&1).Count
        $ab = (& $GitExe -C $p rev-list --left-right --count 'HEAD...@{u}' 2>&1)
        Note ("{0}: изменённых={1}; ahead/behind={2}; коммит: {3}" -f $r, $dirty, $ab, $last)
    }
} else { Write-Host "   Каталог не найден: $ReposRoot" -ForegroundColor Yellow }

Step '5. Что осталось сделать'
Write-Host @'
   1) Перезапустить DSH (чтобы подхватился новый PATH).
   2) Перед пушем подтянуть origin: локальные копии отстают (git pull --ff-only).
   3) Для деплоя: создать SSH-ключ (ssh-keygen -t ed25519) и положить публичную часть на сервер.
   4) В GitHub: Settings -> Actions secrets — добавить SSH_HOST, SSH_USER, SSH_KEY для CI-деплоя.
   5) Запускать агента в режиме с полным доступом, иначе сеть заблокирована и пуш не пройдёт.
   6) Держать AGENTS.md в корне каждого репозитория — тогда агент коммитит и пушит сам.
'@
exit 0
