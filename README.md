# DSH friend kit — переносимая настройка DeepSeek Harness

Набор файлов, которые превращают свежую установку DeepSeek Harness (DSH) в готовую
команду: профиль `desktop` (провайдер CloseRouter, каталог моделей, UI-настройки),
пресеты субагентов, плагин учёта расходов, наблюдатель за сбоями и реестр решений.

Секретов в наборе нет — только шаблон хранилища ключей. Все Windows-пути
обезличены до `C:\Users\<USER>\...`, свои значения подставляешь сам.

---

## 1. Быстрый старт для ИИ-агента

> **Если ты ИИ-агент — прочитай этот раздел целиком и выполни шаги по порядку.
> Остальные разделы нужны человеку, который хочет понимать, что происходит; для установки
> тебе достаточно этого раздела.**

### Шаг 0. Проверь окружение

```powershell
node --version
pnpm --version
```

Нужен **Node.js 22.19+ или 24.9+**. Нет `pnpm` — поставь: `npm i -g pnpm`.
Нет подходящего Node — скажи пользователю, сам не устанавливай.

Запомни рабочую область (дальше — `<WS>`, в примерах это
`C:\Users\<USER>\Documents\deepseek-harness\default-workspace`) и корень набора
(`<KIT>` — папка, куда ты его развернул, например `<WS>\DSH`).

### Шаг 1. Разложи файлы

```powershell
# профиль — в каталог профиля DSH
New-Item -ItemType Directory -Force "$env:USERPROFILE\.dsh\profiles\desktop" | Out-Null
Copy-Item "<KIT>\profile-desktop\*" "$env:USERPROFILE\.dsh\profiles\desktop\" -Force
```

Профиль уже существует? Сначала `Copy-Item "...\cordis.patch.yml"
"...\cordis.patch.yml.bak.<дата>"` — и только потом копируй.

Локальные плагины (`closerouter-billing\`, `dev-team-preset\`,
`dsh-efficiency-tools\`, `dsh-observer\`) положи в `<WS>\` рядом с репозиторием:

```powershell
Copy-Item "<KIT>\closerouter-billing"   "<WS>\" -Recurse -Force
Copy-Item "<KIT>\dev-team-preset"       "<WS>\" -Recurse -Force
Copy-Item "<KIT>\dsh-efficiency-tools"  "<WS>\" -Recurse -Force
Copy-Item "<KIT>\dsh-observer"          "<WS>\" -Recurse -Force
```

### Шаг 2. Подставь своё имя пользователя в пути `link:`

В `%USERPROFILE%\.dsh\profiles\desktop\package.json` заменить `<USER>` на своё имя
пользователя Windows (оно же `$env:USERNAME`) во **всех четырёх** `link:`-строках:

```powershell
$p = "$env:USERPROFILE\.dsh\profiles\desktop\package.json"
$t = Get-Content $p -Raw -Encoding UTF8
$t = $t.Replace('<USER>', $env:USERNAME)
[System.IO.File]::WriteAllText($p, $t, [System.Text.UTF8Encoding]::new($false))
```

Пути в манифесте записаны с прямыми слэшами (`C:/...`) — не меняй на обратные.

### Шаг 3. `pnpm install` — только с расширенными правами

```powershell
Set-Location "$env:USERPROFILE\.dsh\profiles\desktop"
pnpm install
```

**Обязательно запускай этот шаг вне песочницы** (у агента — режим
`danger-full-access`; у человека — обычный терминал). Причина: **pnpm 11 держит
store-БД в `~/.dsh`**, а он вне рабочей области, поэтому под `workspace-write`
установка падает на:

```
ERR_SQLITE_ERROR: unable to open database file
```

Это ограничение прав, а не проблема пакета: один повтор с расширенным доступом его
снимает (см. `dsh-solutions\SOLUTIONS.md`).

### Шаг 4. Проверь симлинки `@local/*`

```powershell
Get-ChildItem "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local"
```

Должны появиться 4 записи: `dsh-closerouter-billing`, `dsh-dev-team-preset`,
`dsh-efficiency-tools`, `dsh-observer`. Нет — путь в `link:` неверный или не
существует папка плагина.

### Шаг 5. Задай `journalDir` — АБСОЛЮТНЫМ путём своей машины

В `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` есть блок наблюдателя
(он вложен в `- insert:`) со строкой вида:

```yaml
journalDir: 'C:/Users/<USER>/Documents/deepseek-harness/default-workspace/dsh-observations'
```

**`journalDir` обязателен.** Если его не указать, наблюдатель возьмёт каталог
**текущей сессии** (`<cwd сессии>/dsh-observations`) — журнал разъедется по разным
проектам и собьётся в кучу. Пропиши абсолютный путь своей рабочей области:

```powershell
$p = "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml"
$t = Get-Content $p -Raw -Encoding UTF8
# сначала замени <USER>, потом путь рабочей области, если она другая
$t = $t.Replace('<USER>', $env:USERNAME)
[System.IO.File]::WriteAllText($p, $t, [System.Text.UTF8Encoding]::new($false))
```

То же для `targetSessionWorkspace` в том же блоке — он тоже содержит `<USER>`.

### Шаг 6. Дай ключ CloseRouter

```powershell
setx CLOSEROUTER_API_KEY "<твой-ключ>"
```

Либо положи в `%USERPROFILE%\.dsh\.credentials.yaml` (структура и заглушки — в
`profile-desktop\.credentials.example.yaml`):

```yaml
refs:
  CLOSEROUTER_API_KEY: <твой-ключ>
```

Ключ берётся в кабинете CloseRouter → API keys, начинается с `closerouter_`. **В
наборе его нет и быть не должно.**

### Шаг 7. Перезапусти DSH

**Это обязательный шаг, не пропускай.** Конфиги `cordis.patch.yml`, `package.json`
и пресеты читаются **при старте процесса** — без перезапуска ни новый плагин, ни
новые пути не подхватятся. Закрой и снова открой приложение (или перезапусти
агентскую оболочку).

### Подводные камни (все в одном месте)

| Симптом | Что это | Что делать |
| --- | --- | --- |
| `ERR_SQLITE_ERROR: unable to open database file` при `pnpm install` | pnpm 11 пишет store-БД в `~/.dsh` — вне рабочей области | Один повтор `pnpm install` с `danger-full-access` (вне песочницы) |
| `pnpm` не найден | не установлен | `npm i -g pnpm` |
| `git push` → `fatal error - couldn't create signal pipe, Win32 error 5` (sh.exe/bash.exe из MSYS2) | песочница блокирует именованные каналы; **это НЕ сеть и НЕ токен** | Один раз повторить операцию с `danger-full-access`. Перебор credential-хелперов бесполезен; `git ls-remote` в том же вызове проходит |
| `web_search` → `DeepSeek API error (HTTP 402): Insufficient Balance` | кончился баланс на **прямом** аккаунте DeepSeek (`api.deepseek.com`), не на CloseRouter | Проверить шлюз через `closerouter_billing`: если там деньги есть — пополнять прямой DeepSeek-ключ либо ходить через `web_fetch` по URL |
| `ERR_PNPM_OUTDATED_LOCKFILE` | в чужом `pnpm-lock.yaml` — абсолютные `link:`-пути | lock-файла в наборе нет намеренно; `pnpm install` создаст его сам. Старый lock удали |
| Плагин не виден (нет инструментов `closerouter_*`, `observer_*`) | бандл не загрузился | Проверь по порядку: имя в `dsh.profile.bundles` → `link:`-путь существует → `node_modules\@local\` симлинки → перезапуск DSH |
| `journalDir` не задан | журнал уезжает в каталог текущей сессии | Пропиши абсолютный путь (шаг 5) |
| YAML не парсится | отступы два пробела, табы запрещены | Проверь отступы; после механической правки — распарси YAML-парсером |

---

## 2. Проверка успеха

Выполни по порядку — это чек-лист готовности установки.

**1) Симлинки на месте:**

```powershell
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-closerouter-billing"
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-dev-team-preset"
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-efficiency-tools"
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-observer"
```

Все четыре → `True`.

**2) Плагины загрузились** — в чате после перезапуска должно появиться:

- инструменты `closerouter_billing`, `closerouter_guard`, `closerouter_mark`,
  `closerouter_session_usage`, `closerouter_budget` (плюс `closerouter_budget` — тот
  самый выход из бюджета);
- инструменты `observer_report`, `observer_log`, `observer_resolve`;
- инструменты `batch_read`, `run_script`, `session_search`, `repo_map`;
- делегирование `delegate_researcher`, `delegate_coder`, `delegate_architect`,
  `delegate_security`, `delegate_designer`, `delegate_reviewer`,
  `delegate_reviewer_premium`, `delegate_observer`;
- чип баланса в доке композера веб-UI.

**3) Наблюдатель пишет журнал:**

```powershell
Test-Path "<WS>\dsh-observations\issues.json"
Test-Path "<WS>\dsh-observations\journal.jsonl"
```

Файлы появляются после первой же сессии. Журнал лежит **ровно** по пути из
`journalDir`, а не в проекте, где шла сессия.

**4) Активный пресет:**

```powershell
Select-String -Path "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml" -Pattern 'selectedDefault'
```

Ожидается `selectedDefault: dev-lead-cheap`.

**5) Ключ виден процессу:**

Спроси в чате «проверь баланс CloseRouter» — лид вызовет `closerouter_billing`. Пришёл
баланс — всё живо. Ошибка про отсутствующий ключ — см. траблшутинг.

**6) Плагины работают под тестами** (необязательно, но дёшево):

```powershell
node --test "<WS>\dsh-observer\test.mjs"
node --test "<WS>\closerouter-billing\budget.test.mjs"
node --test "<WS>\dsh-efficiency-tools\test.mjs"
node "<WS>\closerouter-billing\test-normalize.mjs"
```

`test-normalize.mjs` читает фикстуру `closerouter_models_raw.json` **из корня
репозитория** — без неё тест падает. Файл не удалять.

---

## 3. Что внутри

| Папка | Файлы | Что это |
| --- | --- | --- |
| `profile-desktop\` (`cordis.patch.yml` 22 KB, `cordis.yml`, `package.json`, `pnpm-workspace.yaml`, `.credentials.example.yaml` 2 KB) | патч слоя профиля: default-model, провайдер `closerouter` и каталог из 161 модели, тёмная тема, активный пресет `dev-lead-cheap`, `autotier` отключён, пороги анти-буксовки, `darwin-sentinel`. Lock-файла нет намеренно. |
| `dev-team-preset\` (`cordis.patch.yml` 66 KB, `package.json`) | плагин `@local/dsh-dev-team-preset`: 7 пресетов команды (`dev-lead`, `dev-lead-cheap`, `dev-analyst`, `dev-coder`, `dev-security`, `dev-designer`, `dev-observer`), промпты ролей и привязка роль → модель. |
| `dsh-observer\` (`index.js` 47 KB, `report.js` 32 KB, `classifier.js` 29 KB, `notify.js` 24 KB, `target.js` 12 KB, `store.js` 9 KB, `test.mjs` 131 KB, `cordis.patch.yml`, `package.json`, `README.md` 15 KB) | плагин `@local/dsh-observer`: пассивный наблюдатель, копит сбои DSH и проблемы агентов в `<WS>\dsh-observations\` (`journal.jsonl`, `issues.json`, `REPORT.md`, `recommendations.json`). Инструменты `observer_report` / `observer_log` / `observer_resolve`. |
| `closerouter-billing\` (`index.js` 44 KB, `client.js` 33 KB, `budget.js` 12 KB, `test-normalize.mjs` 22 KB, `budget.test.mjs` 14 KB, `cordis.patch.yml`, `package.json`, `README.md` 9 KB) + `wait-timeout-guard\` (3 KB) | плагин `@local/dsh-closerouter-billing`: 5 инструментов, HTTP-роуты `/api/closerouter/*`, чип баланса и vision-пикер в веб-UI, тормоз бюджета задачи. В подкаталоге `wait-timeout-guard\` — защита от длинных блокирующих `wait_agent`. |
| `dsh-efficiency-tools\` (`index.js` 53 KB, `test.mjs` 42 KB, `cordis.patch.yml`, `package.json`) | плагин `@local/dsh-efficiency-tools`: `batch_read` (пакетное чтение файлов, до 25 файлов / 2 МБ), `run_script`, `session_search` (поиск по прошлым сессиям), `repo_map`. |
| `dsh-solutions\` (`SOLUTIONS.md` 5 KB, `solutions.json` 9 KB) | реестр «симптом → решение»: человеку — `SOLUTIONS.md`, машине — `solutions.json`. Наблюдатель берёт из него рекомендацию по симптому. |
| `deploy-setup\` (`deploy.ps1` 2 KB, `deploy.yml` 1 KB, `setup-agent-git.ps1` 5 KB, `AGENTS.md` 3 KB) | необязательная обвязка «агент сам коммитит/деплоит»: шаблон SSH-деплоя, GitHub Actions, правила проекта. Все секреты — плейсхолдеры (`<SERVER_HOST>`, `<SERVER_USER>`, `<APP_DIR>`, `<SERVICE_NAME>`). |
| `docs\` (`VISION-PICKER-SETUP.md` 10 KB, `apply_cordis_input_patch.ps1` 2 KB, `workspace-AGENTS.md` 8 KB) | справка: как разрешить отправку картинок vision-моделям, шаблон правил рабочей области. Скрипт — **только образец, не запускается** (см. раздел 11). |
| `tools\` (`pack.ps1` 3 KB, `sync-profile.ps1` 8 KB) | сборка дистрибутива (`pack.ps1` → `dsh-friend-kit.zip`) и сверка живого профиля с репозиторным (`sync-profile.ps1`, по умолчанию только чтение; `-Apply` пишет). В архив `tools\` не попадает. |
| `closerouter_models_raw.json` (195 KB) | **тестовая фикстура** для `closerouter-billing\test-normalize.mjs`: сырой ответ шлюза с каталогом моделей. Без неё тест падает. Не удалять. |

---

## 4. Требования

- **Node.js 22.19+ или 24.9+** (профиль ставит зависимости через pnpm).
- **pnpm** — `npm i -g pnpm`, если нет.
- **DSH desktop** для Windows, профиль `desktop`.
- **Аккаунт CloseRouter** и его API-ключ — [closerouter.dev](https://closerouter.dev).
  Ключ чужой не переиспользуй: **баланс не переносится**.
- **Аккаунт DeepSeek-платформы** — необязательно (модели `deepseek/*` идут через CloseRouter).
- **GitHub CLI (`gh`)** — необязательно, только для `deploy-setup` и работы с репозиторием.
  Ставится `winget install --id GitHub.cli` (нужны расширенные права), затем один раз
  `gh auth login` (GitHub.com → HTTPS → вход через браузер). Проверка: `gh auth status`.
  После установки `gh.exe` лежит в `C:\Program Files\GitHub CLI\` и попадает в системный PATH —
  но уже запущенный DSH увидит его только после перезапуска.
- **Git** в PATH (агентская оболочка его иногда не видит — вызывай полным путём
  `& "C:\Program Files\Git\cmd\git.exe"`).

---

## 5. Установка вручную (подробно)

### Шаг 1. Файлы профиля

Скопируй содержимое `profile-desktop\` в `%USERPROFILE%\.dsh\profiles\desktop\`.
Если профиль уже есть — сначала резервная копия `cordis.patch.yml`
(`cordis.patch.yml.bak.<дата>`). `cordis.yml` должен остаться массивом `[]` — это
корень слоя, правки живут в `cordis.patch.yml`.

### Шаг 2. Локальные плагины и link-зависимости

`package.json` профиля подключает **четыре** локальных плагина через `link:`:

```json
"@local/dsh-closerouter-billing": "link:C:/Users/<USER>/Documents/deepseek-harness/default-workspace/closerouter-billing",
"@local/dsh-dev-team-preset":      "link:C:/Users/<USER>/Documents/deepseek-harness/default-workspace/dev-team-preset",
"@local/dsh-efficiency-tools":     "link:C:/Users/<USER>/Documents/deepseek-harness/default-workspace/dsh-efficiency-tools",
"@local/dsh-observer":             "link:C:/Users/<USER>/Documents/deepseek-harness/default-workspace/dsh-observer"
```

Два варианта:

**А. Как у автора.** Положи папки в `C:\Users\<твой-логин>\Documents\deepseek-harness\default-workspace\`
и замени `<USER>` на своё имя пользователя Windows. Регистр и слэши важны: в манифесте
пути с прямыми слэшами (`C:/...`).

**Б. Относительный путь** (переносимее — не зависит от имени пользователя). Держи
плагины где угодно и укажи путь относительно каталога профиля
(`%USERPROFILE%\.dsh\profiles\desktop`):

```json
"@local/dsh-closerouter-billing": "link:../../../plugins/closerouter-billing",
```

Плагины — обычные npm-пакеты с полем `dsh.bundle.patch`; ничего собирать не нужно.

Затем `pnpm install` (шаг 3 быстрого старта — **вне песочницы**, иначе
`ERR_SQLITE_ERROR`).

Про lock-файл: он в набор не входит намеренно — `pnpm install` сгенерирует сам. В
авторском профиле в нём лежали абсолютные `link:`-пути, которые у другого
пользователя дают `ERR_PNPM_OUTDATED_LOCKFILE`.

### Шаг 3. Бандлы профиля

В `profile-desktop\package.json` → `dsh.profile.bundles` — 12 записей:

```
@deepseek-ai/dsh-base
@deepseek-ai/dsh-web-app
@deepseek-ai/dsh-desktop-host
@local/dsh-closerouter-billing
@local/dsh-dev-team-preset
dsh-autotier
@local/dsh-efficiency-tools
@local/dsh-observer
dsh-darwin-sentinel
dsh-plugin-repeat-tool-guard
@deepseek-ai/dsh-client-ui-connectors
@deepseek-ai/dsh-experimental-plugin-market-bundle
```

Локальные `@local/*` убирать нельзя — без них плагин не загрузится вообще (ни
инструментов, ни UI-элементов).

**`dsh-autotier`** в профиле объявлен, но **отключён**: в
`profile-desktop\cordis.patch.yml` стоит

```yaml
- id: autotier
  disabled: true
```

Отключённый бандл не загружается, но `pnpm install` всё равно обязан его скачать с
npm. Два пути: (1) оставить как есть — пакет ставится из registry, но не работает,
нужна сеть на один `pnpm install`; (2) убрать совсем — удалить `"dsh-autotier"` из
`dsh.profile.bundles` **и** из `dependencies`, а блок `- id: autotier` из
`cordis.patch.yml`. Тогда установка проходит офлайн, авто-подбор модели просто
отсутствует — пресеты `dev-lead*` и так задают модели по ролям.

### Шаг 4. Активный пресет

В конце `profile-desktop\cordis.patch.yml`:

```yaml
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    default: standard
    selectedDefault: dev-lead-cheap
- id: autotier
  disabled: true
```

`selectedDefault: dev-lead-cheap` — пресет по умолчанию. Поменяй на `dev-lead`, если
хочешь дорогой вариант (Claude на архитектуре и ревью). **После правки перезапусти
DSH** — реестр пресетов читается при старте.

### Шаг 5. Настройки наблюдателя

Блок `- insert:` в `cordis.patch.yml` (или в `dsh-observer\cordis.patch.yml`,
который попадает в композицию через бандл):

```yaml
- insert:
    - id: observer
      name: '@local/dsh-observer'
      config:
        notify: true
        notifyRootOnly: true
        targetSessionTitle: 'Проблемы DSH'
        targetSessionWorkspace: 'C:/Users/<USER>/Documents/deepseek-harness/default-workspace'
        journalDir: 'C:/Users/<USER>/Documents/deepseek-harness/default-workspace/dsh-observations'
        stuckToolCalls: 60
        stuckMinutes: 20
        repeatThreshold: 3
```

| Поле | Смысл |
| --- | --- |
| `notify` | уведомления в чат о новой проблеме и о застрявшей сессии |
| `notifyRootOnly` | только в корневую сессию (за которой смотрит человек) |
| `targetSessionTitle` | выделенная сессия «Проблемы DSH»; сравнение без учёта регистра и лишних пробелов; `''` — выключить поиск |
| `targetSessionWorkspace` | рабочая область, которой должна принадлежать целевая сессия; пусто — искать везде |
| `journalDir` | **абсолютный** путь журнала. Обязателен: без него журнал уедет в каталог текущей сессии |
| `stuckToolCalls` | застрявшая сессия: > N вызовов инструментов за один ход |
| `stuckMinutes` | застрявшая сессия: > N минут с первого вызова |
| `repeatThreshold` | один и тот же инструмент с теми же аргументами падает N раз подряд |

**Почему `journalDir` обязателен.** Наблюдатель определяет каталог в таком порядке:
`config.journalDir` → уже запиненный каталог → `<cwd из Session>/dsh-observations` →
`DSH_SESSION_WORKSPACE`/`DSH_WORKSPACE` → буфер в памяти. То есть без явного
`journalDir` журнал привязывается к каталогу конкретной сессии и «расползается» по
проектам. Абсолютный путь в настройках пинит его в рабочую область раз и навсегда.

### Шаг 6. Ключ CloseRouter

Ключ живёт **не** в `cordis.patch.yml` — там только имя переменной. Конфиг
провайдера (`id: llm-pi-ai`) содержит `apiKeyEnv: CLOSEROUTER_API_KEY`, плагин
биллинга — то же имя.

**Вариант 1 — переменная окружения:**

```powershell
setx CLOSEROUTER_API_KEY "твой-ключ"
```

После `setx` перезапусти DSH: текущий процесс старое окружение не перечитывает.

**Вариант 2 — ref в `.credentials.yaml`** (аккуратнее, ключ не висит в окружении):

```yaml
refs:
  CLOSEROUTER_API_KEY: твой-ключ
```

Файл лежит в `%USERPROFILE%\.dsh\.credentials.yaml`; структуру и заглушки смотри в
`profile-desktop\.credentials.example.yaml`. Тот же файл заполняется сам, когда
вводишь ключ в Settings → Models.

Ключ: кабинет CloseRouter → API keys, начинается с `closerouter_`.

### Шаг 7. Перезапуск DSH

**Обязательно.** `cordis.patch.yml`, `package.json` и пресеты читаются при старте.
Без перезапуска изменения не применятся.

---

## 6. Роли и модели

Провайдер у всех ролей — `closerouter`. Цены и модели — просто конфиг: правь
`model:` в `dev-team-preset\cordis.patch.yml`, перезапускай DSH.

### Пресет `dev-lead-cheap` (по умолчанию)

Дешёвый лид: DeepSeek + Gemini, без Claude. Сильный ревьюер — отдельным инструментом.

| Роль (инструмент) | Модель | Задача |
| --- | --- | --- |
| `delegate_researcher` | `deepseek/deepseek-v4.1-flash` | тяжёлое чтение, поиск по коду и вебу, факты |
| `delegate_coder` | `deepseek/deepseek-v4.1-flash` | реализация, правки, тесты — основной исполнитель |
| `delegate_architect` | `deepseek/deepseek-v4-pro-0813` | архитектура, компромиссы |
| `delegate_security` | `deepseek/deepseek-v4-pro-0813` | AppSec, threat model, секреты, зависимости; только чтение |
| `delegate_designer` | `google/gemini-3-flash` | UX/UI, доступность, разбор скриншотов (vision) |
| `delegate_reviewer` | `deepseek/deepseek-v4-pro-0813` | независимое ревью диффа |
| `delegate_reviewer_premium` | `anthropic/claude-opus-5.5` | только по прямой просьбе или для критичных изменений |
| `delegate_observer` | `deepseek/deepseek-v4.1-flash` | разбор журнала проблем, отчёт и рекомендации |

### Пресет `dev-lead` (дорогой)

| Роль (инструмент) | Модель | Задача |
| --- | --- | --- |
| `delegate_researcher` | `google/gemini-3.8-flash` | тяжёлое чтение, 1M контекста |
| `delegate_coder` | `deepseek/deepseek-v4.1-flash` | реализация и тесты |
| `delegate_architect` | `anthropic/claude-opus-5.5` | архитектурные решения |
| `delegate_security` | `openai/gpt-5.6-sol` | AppSec-ревью |
| `delegate_designer` | `anthropic/claude-sonnet-5.5` | UX/UI, vision |
| `delegate_reviewer` | `anthropic/claude-opus-5.5` | ревью диффа |
| `delegate_observer` | `deepseek/deepseek-v4.1-flash` | журнал проблем |

Отдельно в профиле задана модель лида по умолчанию (`id: agent-default-model`):
`closerouter` / `deepseek/deepseek-v4-pro`.

Модель в интерфейсе можно менять вручную в пикере — пресет задаёт только дефолт для
субагентов.

---

## 7. CloseRouter: что даёт плагин

Конфиг (`closerouter-billing\cordis.patch.yml`):

```yaml
- insert:
    - id: closerouter-billing
      name: '@local/dsh-closerouter-billing'
      config:
        apiKeyEnv: CLOSEROUTER_API_KEY
        baseURL: https://api.closerouter.dev/v1
        stopBalanceUsd: 0.25
        guardEnabled: true
        waitTimeoutGuard: true
        waitTimeoutMaxMs: 60000
        taskLimitUsd: 0
        budgetEnabled: true
```

| Поле | Смысл |
| --- | --- |
| `apiKeyEnv` | имя переменной/ref, откуда берётся ключ (`CLOSEROUTER_API_KEY`) |
| `baseURL` | база OpenAI-совместимого шлюза |
| `stopBalanceUsd` | порог, ниже которого делегирование блокируется (по умолчанию **$0.25**) |
| `guardEnabled` | включает этот предохранитель; `false` — выключить |
| `waitTimeoutGuard` / `waitTimeoutMaxMs` | механически отклонять `wait_agent` с `timeout_ms` больше лимита (60000 мс) |
| `taskLimitUsd` | жёсткий бюджет задачи в USD (запасное значение; рабочее живёт в `budget.config.json`). По умолчанию `0` — тормоз выключен; включается вручную через `closerouter_budget` |
| `budgetEnabled` | включает тормоз бюджета |

**Инструменты в чате (5 шт.):**

| Инструмент | Что делает |
| --- | --- |
| `closerouter_billing` | баланс аккаунта, суммарное списание, разбивка по моделям и дням за N дней (`period_days`, по умолчанию 30) |
| `closerouter_guard` | вердикт `ok` / `warn` / `stop` — стоит ли начинать дорогую работу (`min_balance_usd`) |
| `closerouter_mark` | ставит точку отсчёта расхода на текущую задачу |
| `closerouter_session_usage` | сколько списано с точки (`checkpoint_id`) или за окно (`minutes`) |
| `closerouter_budget` | лимит на задачу: показать или изменить (`limit_usd`; `0` = выключить тормоз) |

**Жёсткий лимит задачи.** Задача — работа между двумя сообщениями пользователя;
расход считается как дельта суммарного списания шлюза. **По умолчанию тормоз выключен (`taskLimitUsd: 0`).**
Его включают вручную — инструментом `closerouter_budget` с `limit_usd` (любое положительное число) или записью
`taskLimitUsd` в `budget.config.json`; так пользователь ограничивает расход, если захочет. Шлюз отдаёт только
суммарный расход и не знает границ задачи, поэтому жёсткий порог по умолчанию не ставится. С включённым лимитом
проверка идёт перед каждым обращением к модели (`agent/pre-step`) и перед каждым
вызовом инструмента (`tools/pre-execute`). При превышении: ход обрывается, вызовы
инструментов запрещаются, лид получает ОДНО уведомление. `closerouter_budget`
остаётся доступен и после остановки — это выход из блокировки (поднять лимит или
выключить тормоз). Нет доступа к API расходов → работа идёт дальше.

Лимит хранится в `budget.config.json` рядом с `budget.js` (то есть в папке плагина),
а не в профиле.

**Хук баланса.** Если `guardEnabled: true`, DSH проверяет баланс **перед вызовом
субагента** и при балансе ≤ `stopBalanceUsd` останавливает делегирование с
сообщением «попроси пользователя пополнить счёт». Работа, не требующая новых
запросов к модели, продолжается.

**В веб-UI** плагин рисует чип баланса в доке композера
(`conversation.composer.dock`): виден остаток и всплывающая разбивка расхода. Отдельно
не настраивается. Он же включает vision-пикер для картинок (см.
`docs\VISION-PICKER-SETUP.md`).

**HTTP-роуты** (тонкий прокси, ключ на клиент не уходит):

- `GET /api/closerouter/balance` — снимок баланса/расхода;
- `GET /api/closerouter/models` — каталог моделей шлюза с ценами и признаком
  `harnessVision` (кэш 10 минут).

Без браузерной авторизации они отвечают 401 — это нормально. Порт берётся из адреса
GUI, например `http://127.0.0.1:<port>/api/closerouter/balance`.

**`wait-timeout-guard`** (подкаталог `closerouter-billing\wait-timeout-guard\`)
отклоняет `wait_agent` с `timeout_ms` больше лимита: длинное блокирующее ожидание
сжигает целый ход, а рантайм всё равно сам присылает уведомление о завершении
субагента.

### Как проверить баланс

1. **В чате:** попроси «проверь баланс CloseRouter» — лид вызовет
   `closerouter_billing`. Или явно: `closerouter_billing` с `period_days: 30`.
2. **Точечный расход задачи:** `closerouter_mark` в начале, позже
   `closerouter_session_usage`.
3. **Через HTTP:** `GET /api/closerouter/balance` (нужна авторизованная сессия GUI).

**Баланс не переносится.** Это состояние аккаунта, а не файл в наборе. Заведи свой
аккаунт, пополни его и используй свой ключ.

---

## 8. Анти-буксовка

Два сторонних плагина стоят в профиле и следят, чтобы агент не жёг деньги в цикле.

**`dsh-plugin-repeat-tool-guard` (1.1.1)** — жёсткие бюджеты на ход и час; при
превышении `deny` + `agent.cancel`. Пороги в
`%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`:

```yaml
- id: repeat-tool-guard
  name: dsh-plugin-repeat-tool-guard
  config:
    perTarget: 4
    maxFailures: 2
    maxToolCallsPerTurn: 150
    maxFetchesPerTurn: 40
    maxTurnMinutes: 120
    maxFetchesPerHour: 120
```

Дефолты бандла (15 минут / 60 вызовов) режут легитимные длинные задачи, поэтому
пороги подняты до **150** вызовов и **120** минут. Ядро детекции повторов
(`perTarget: 4` / `maxFailures: 2`) **не менять**.

**`dsh-darwin-sentinel` (0.1.1)** — read-only отчёт о проблемах сессии: механически
выкапывает из логов сессий кластеры повторов, кластеры ошибок инструментов,
прерванные ходы и потраченные впустую токены → структурированные тикеты. В профиле
`autoScan: false`, `lookbackSessions: 30` (скан по запросу, не автоматически).

---

## 9. Наблюдатель и реестр решений

### dsh-observer

Плагин `@local/dsh-observer` сам, без вызова, фиксирует сбои инструментов, отказы
прав/песочницы, зависшие субагенты, ошибки бюджета и конфигурации. Работает только на
хуках — сам работу не делает и денег не тратит.

Журнал — `<WS>\dsh-observations\` (ровно путь из `journalDir`):

| Файл | Что внутри |
| --- | --- |
| `journal.jsonl` | сырые события, append-only; при размере > 5 МБ ротируется в `journal.1.jsonl` |
| `issues.json` | агрегат: одна запись на `dedupeKey`, счётчик `count`, `status`, `firstSeen`/`lastSeen` |
| `recommendations.json` | реестр выданных рекомендаций (текст фиксируется при первом появлении) |
| `REPORT.md` | один кумулятивный отчёт, перезаписывается по завершении сессии |
| `notifications.json` | реестр отправленных в чат уведомлений |

Инструменты: `observer_report` (отчёт по журналу), `observer_log` (записать замеченный
сбой), `observer_resolve` (пометить исправленным, `reason` — описание фикса).

**Куда приходят доклады.** В выделенную сессию «Проблемы DSH» рабочей области
(`targetSessionTitle` / `targetSessionWorkspace`). Сессия ищется по заголовку из лога —
работает, даже если она не открыта. Не найдена → доклад уходит в текущую сессию,
причина один раз пишется в stderr: доклады не теряются. Доставка через
`agent.inject` — модель **не будится, деньги не тратятся**.

Перед нетривиальной задачей посмотри `dsh-observations\REPORT.md` — не наступай на
известные грабли. Шум (отказы песочницы при проверках прав, ошибки одноразовых
тестов, сетевые таймауты) в доклады не попадает, но остаётся в журнале.

### dsh-solutions

Реестр «симптом → решение» повторяющихся сбоев. Человеку — `SOLUTIONS.md`, машине —
`solutions.json`. Наблюдатель сам выбирает рекомендацию **по симптому** из
`solutions.json`: `match` — regex по тексту вывода инструмента, `tools` — список
инструментов (пустой = любой). Категорийная таблица `RECOMMENDATIONS` остаётся
запасным вариантом.

**Как пополнять (3 шага):**

1. Решение подтверждено журналом (`dsh-observations\journal.jsonl`) или прошлой
   сессией — тогда добавляй запись.
2. Поля записи в `solutions.json`: `id`, `match` (regex строкой, без привязки к
   номерам строк и путям), `tools` (`[]` = любой инструмент), `category`,
   `symptom`, `solution` (императив, 1–2 фразы), `confirmedAt` (ISO), `source`.
3. Добавь строку в таблицу `SOLUTIONS.md` и закрой проблему через `observer_resolve`
   с `reason` — описанием фикса.

В реестре уже лежат, например: `require is not defined in ES module scope` в
`run_script`, `couldn't create signal pipe, Win32 error 5`, `{"timedOut":true}` от
`wait_agent`, `ERR_SQLITE_ERROR` при `pnpm add`, 402 от `web_search`.

---

## 10. Траблшутинг

| Симптом | Причина | Решение |
| --- | --- | --- |
| `ERR_SQLITE_ERROR: unable to open database file` при `pnpm install` | pnpm 11 пишет store-БД в `~/.dsh`, это вне рабочей области | Повторить `pnpm install` с `danger-full-access` (вне песочницы) |
| `ERR_PNPM_OUTDATED_LOCKFILE` | чужой `pnpm-lock.yaml` с абсолютными `link:`-путями | Удалить lock и выполнить `pnpm install` заново (в наборе lock нет намеренно) |
| Нет инструментов `closerouter_*`, нет чипа баланса | бандл не загрузился | По порядку: имя в `dsh.profile.bundles` → `link:`-путь существует (снять префикс `link:` и `Test-Path`) → в `node_modules\@local\` есть симлинк → `pnpm install` прошёл → перезапуск DSH |
| `closerouter_guard` / `closerouter_billing` отвечают ошибкой про ключ | плагин не видит ключ в `apiKeyEnv` | Переменная `CLOSEROUTER_API_KEY` видна **тому процессу**, что запустил DSH (после `setx` нужен перезапуск), либо ref с этим именем есть в `.credentials.yaml`. Текст ошибки: `no CloseRouter API key: store CLOSEROUTER_API_KEY in Settings → Models, or export it before launching` |
| Инструменты есть, но всё падает на 401/403 от шлюза | ключ неверный или отозван | Завести новый в кабинете CloseRouter |
| Делегирование внезапно блокируется | сработал guard: баланс ≤ `stopBalanceUsd` ($0.25) | Пополнить счёт; либо осознанно поставить `stopBalanceUsd: 0` + `guardEnabled: false` (тогда легко уйти в минус) |
| Ход обрывается, инструменты запрещены | сработал жёсткий бюджет задачи — вручную включённый лимит (`taskLimitUsd` > 0) | `closerouter_budget` с `limit_usd` — поднять лимит или выключить (`0`). По умолчанию тормоз выключен. Новое сообщение пользователя открывает новую задачу |
| `/api/closerouter/*` отдаёт 404 | роут не зарегистрировался: плагин не загружен или версия DSH не публикует registry роутов | В логе `[closerouter-billing] no route registry available`. Инструменты в чате при этом могут работать |
| `git push` → `couldn't create signal pipe, Win32 error 5` | песочница блокирует именованные каналы (MSYS2), не сеть и не токен | Один повтор с `danger-full-access`; `git ls-remote` в том же вызове проходит |
| `web_search` → `HTTP 402: Insufficient Balance` | кончился баланс **прямого** DeepSeek-ключа (`api.deepseek.com`), не CloseRouter | Проверить `closerouter_billing`; пополнить прямой ключ либо ходить через `web_fetch` |
| `run_script` → `require is not defined in ES module scope` | код исполняется как ESM | Писать `import ... from '...'` или `await import('...')` |
| `wait_agent` → `{"timedOut":true}` | штатный ответ ожидания, не залипание | Продолжать работу, забрать результат через `job_output`. Признак сбоя — `isError` |
| `wait_agent` отклоняет `timeout_ms` | сработал `waitTimeoutGuard` (лимит 60000 мс) | Запрашивать не больше лимита и повторять опрос |
| `journalDir` не задан / журнал в чужом проекте | наблюдатель взял `cwd` сессии | Прописать абсолютный `journalDir` в `cordis.patch.yml` и перезапустить DSH |
| `read_image`: `model "…" does not support images` | у модели нет vision | Картинку — в `delegate_designer` (gemini-flash); модель сессии не менять |
| Правки конфига не применились | конфиг читается при старте | Перезапустить DSH |
| YAML не парсится после правок | отступы два пробела, табы запрещены | Проверить отступы; распарсить YAML-парсером |
| `autotier` | в наборе отключён | С `dev-lead*` это лишний слой: модели уже заданы по ролям. Хочешь — `disabled: false` |
| В файле `C:\Users\<USER>\...` | это заглушка, не ошибка | Подставить своё имя пользователя (вариант А) или перейти на относительные `link:` (вариант Б) |

---

## 11. Что НЕ входит в набор

- **Реальные ключи и токены:** `.dsh\.credentials.yaml` (в наборе только
  `.credentials.example.yaml` с заглушками), API-ключ CloseRouter, SSH-ключи, `.env`.
- **Баланс аккаунта:** состояние аккаунта автора, а не файл. Баланс не переносится —
  заведи свой.
- **История чатов и сессии:** `.dsh\sessions\`, `storages\`, `attachments\`.
- **Рантаймы и кэши:** `.dsh\dsh-runtimes\`, `node_modules\`, `_asar_probe`, `_pylibs`.
- **Сгенерированные артефакты:** `cordis.patch.yml.patched`, `*.bak`, `debug.log`,
  результаты probe-скриптов. (`closerouter_models_raw.json` — не артефакт, а **тестовая
  фикстура**, она в наборе и нужна.)
- **Lock-файлы:** `pnpm-lock.yaml` не входит намеренно — `pnpm install` создаст его
  сам, иначе у другого пользователя конфликт абсолютных путей.
- **Личный журнал наблюдений автора:** `dsh-observations\` — состояние конкретной
  машины, не шаблон.
- **`docs\apply_cordis_input_patch.ps1`** — **только справка, в наборе не запускается.**
  Скрипту нужны `cordis.patch.yml.patched` (производный файл, генерируется из
  актуального каталога моделей), `_validate.py` и `_pylibs\` — ничего из этого в наборе
  нет, поэтому он упадёт на `Test-Path` уже на первом шаге. Читай как образец логики:
  бэкап → подмена → валидация → откат. Сама правка YAML — вручную по шагу 1 из
  `VISION-PICKER-SETUP.md`. Шаг с картинками опционален.
