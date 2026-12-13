# DSH friend kit — переносимые настройки DeepSeek Harness

Набор для передачи другому человеку: рабочий профиль DSH (провайдер CloseRouter,
каталог моделей, UI-настройки), два локальных плагина и dev-команда из субагентов.

Секретов в наборе нет — только шаблон хранилища ключей. Все Windows-пути
обезличены до `C:\Users\<USER>\...`, свои значения подставляешь сам.

---

## Что внутри

| Папка | Файлы | Что это |
| --- | --- | --- |
| `profile-desktop\` | `cordis.patch.yml` (22 KB), `cordis.yml`, `package.json`, `pnpm-workspace.yaml`, `.credentials.example.yaml` | Патч слоя профиля DSH: default-model, провайдер `closerouter`, каталог из 161 модели, тёмная тема, активный пресет `dev-lead-cheap`, `autotier` отключён. Плюс манифест профиля и шаблон ключей. Lock-файла в наборе нет — его создаст `pnpm install`. |
| `dev-team-preset\` | `cordis.patch.yml` (~59 KB), `package.json` | Плагин `@local/dsh-dev-team-preset`: 7 пресетов команды (`dev-lead`, `dev-lead-cheap`, `dev-analyst`, `dev-coder`, `dev-security`, `dev-designer`, `dev-observer`), промпты ролей и привязка роли → модель. Лид-пресеты умеют вызывать наблюдателя через `delegate_observer`. |
| `dsh-observer\` | `index.js` (~20 KB), `classifier.js`, `store.js`, `test.mjs` (~27 KB), `cordis.patch.yml`, `package.json` | Плагин `@local/dsh-observer`: агент-наблюдатель, который сам работу не делает, а пассивно копит сбои DSH и проблемы агентов в `<рабочая-область>\dsh-observations\` (`journal.jsonl` + `issues.json` с дедупликацией и счётчиком повторов). Инструменты `observer_report` / `observer_log` / `observer_resolve`. |
| `closerouter-billing\` | `cordis.patch.yml`, `index.js` (30 KB), `client.js` (33 KB), `package.json` | Плагин `@local/dsh-closerouter-billing`: 4 инструмента (баланс, guard, mark, session_usage), HTTP-роуты `/api/closerouter/*`, чип баланса и vision-пикер в веб-UI. |
| `dsh-efficiency-tools\` | `index.js` (51 KB), `test.mjs` (41 KB), `cordis.patch.yml`, `package.json` | Плагин `@local/dsh-efficiency-tools`: инструменты эффективности сессий и своя тестовая батарея. Плюс подкаталог `closerouter-billing\wait-timeout-guard\` — плагин `wait-timeout-guard`, защита от преждевременных таймаутов ожидания субагентов. |
| `deploy-setup\` | `deploy.ps1`, `deploy.yml`, `setup-agent-git.ps1`, `AGENTS.md` | Необязательная обвязка «агент сам коммитит/деплоит»: шаблон SSH-деплоя, GitHub Actions, подготовка git в PATH, правила проекта. Все секреты уже плейсхолдеры (`<SERVER_HOST>`, `<SERVER_USER>`, `<APP_DIR>`, `<SERVICE_NAME>`). |
| `docs\` | `VISION-PICKER-SETUP.md`, `apply_cordis_input_patch.ps1` | Инструкция и скрипт разовой правки: разрешить отправку картинок vision-моделям (`input: [ text, image ]`). |

Размер набора без ZIP — около 180 KB.

---

## Требования

- **DSH desktop** для Windows (профиль `desktop`).
- **Node.js** 22.19+ или 24.9+ и **pnpm** (профиль ставит зависимости через pnpm).
- **Аккаунт CloseRouter** и его API-ключ — [closerouter.dev](https://closerouter.dev). Ключ чужой не переиспользуй: баланс не переносится.
- Аккаунт DeepSeek-платформы, если хочешь пользоваться моделями `deepseek/*` через прямой вход (необязательно, всё идёт через CloseRouter).

---

## Установка

### Шаг 1. Файлы профиля

Скопируй содержимое `profile-desktop\` в:

```
%USERPROFILE%\.dsh\profiles\desktop\
```

Если профиль уже есть — сначала сделай резервную копию `cordis.patch.yml`
(у DSH принято `cordis.patch.yml.bak.<дата>`). `cordis.yml` должен остаться
массивом `[]` — это корень слоя, правки живут в `cordis.patch.yml`.

### Шаг 2. Локальные плагины и link-зависимости

`package.json` профиля подключает два локальных плагина через `link:`:

```json
"@local/dsh-closerouter-billing": "link:C:/Users/<USER>/Documents/deepseek-harness/default-workspace/closerouter-billing",
"@local/dsh-dev-team-preset":     "link:C:/Users/<USER>/Documents/deepseek-harness/default-workspace/dev-team-preset"
```

Здесь `<USER>` — заглушка. Выбери один из двух вариантов.

**Вариант А (как у автора набора).** Положи папки `closerouter-billing\` и
`dev-team-preset\` в `C:\Users\<твой-логин>\Documents\deepseek-harness\default-workspace\`
и замени `<USER>` на своё имя пользователя Windows. Регистр и слэши важны:
в манифесте пути записаны с прямыми слэшами (`C:/...`).

**Вариант Б (относительный путь).** Держи плагины где угодно и укажи путь
относительно каталога профиля (`%USERPROFILE%\.dsh\profiles\desktop`):

```json
"@local/dsh-closerouter-billing": "link:../../plugins/closerouter-billing",
"@local/dsh-dev-team-preset":     "link:../../plugins/dev-team-preset"
```

Относительный вариант переносимее: путь не зависит от имени пользователя.
Плагины — обычные npm-пакеты с полем `dsh.bundle.patch`; ничего собирать не нужно.

Затем поставь зависимости профиля:

```powershell
cd "$env:USERPROFILE\.dsh\profiles\desktop"
pnpm install
```

Нужна сеть: `pnpm install` тянет из npm пакет `dsh-autotier` (см. шаг 3) —
без доступа к registry установка падает на нём.

Про lock-файл: lock-файл не входит в набор намеренно — `pnpm install`
сгенерирует его сам. В авторском профиле в нём лежали абсолютные `link:`-пути,
которые у другого пользователя дают `ERR_PNPM_OUTDATED_LOCKFILE`.

### Шаг 3. Включить бандлы

В `profile-desktop\package.json` → `dsh.profile.bundles` две локальные записи:

```json
"@local/dsh-closerouter-billing",
"@local/dsh-dev-team-preset"
```

и третья — `dsh-autotier` (обычная npm-зависимость `^0.2.25`, не локальный плагин;
в `dependencies` у неё peer-range DSH `>=0.2.0-0 <0.4.0-0`).

```json
"dsh-autotier"
```

**Важно про `dsh-autotier`.** В текущем профиле он объявлен, но **отключён**:
в конце `profile-desktop\cordis.patch.yml` стоит

```yaml
- id: autotier
  disabled: true
```

Отключённый бандл не загружается, но `pnpm install` всё равно обязан его скачать —
именно на нём установка падает без сети. Чтобы не тянуть лишнее, есть два пути:

1. **Ничего не делать** (поведение по умолчанию автора): `disabled: true` остаётся,
   пакет ставится из registry, но не работает. Нужна сеть на один `pnpm install`.
2. **Убрать совсем:** удали `"dsh-autotier"` из `dsh.profile.bundles` **и** из
   `dependencies`, а блок `- id: autotier` / `disabled: true` из `cordis.patch.yml`
   тоже удали (иначе останется ссылка на незагруженный бандл). Тогда установка
   проходит офлайн, авто-подбор модели просто отсутствует — пресеты `dev-lead*`
   и так задают модели по ролям.

Первые два бандла (`@local/...`) убирать нельзя — без них плагин не загрузится
вообще (ни инструментов, ни UI-элементов).
Проверить, что DSH видит бандл, можно через `dsh plugin list` в свежей версии
(если твоя сборка такой команды не имеет — ориентируйся на появление инструментов
`closerouter_*` в чате и чипа баланса в UI).

### Шаг 4. Активный пресет

В `profile-desktop\cordis.patch.yml`, в самом конце:

```yaml
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    default: standard
    selectedDefault: dev-lead-cheap
- id: autotier
  disabled: true
```

`selectedDefault: dev-lead-cheap` — тот пресет, который стартует по умолчанию.
Поменяй на `dev-lead`, если хочешь дорогой вариант (Claude на архитектуре
и ревью). После правки перезапусти DSH: реестр пресетов читается при старте.

`autotier` здесь выключен намеренно: пресеты уже задают модель на каждую роль,
авто-подбор модели только путает. Хочешь вернуть — поставь `disabled: false`
или удали этот блок.

### Шаг 5. Ключ CloseRouter

Ключ живёт **не** в `cordis.patch.yml`: там только имя переменной.
Конфиг провайдера (`id: llm-pi-ai`) содержит `apiKeyEnv: CLOSEROUTER_API_KEY`,
плагин биллинга — то же имя. Задать значение можно двумя способами:

1. **Переменная окружения** (проще для одного человека):
   ```powershell
   setx CLOSEROUTER_API_KEY "твой-ключ"
   ```
   После `setx` перезапусти DSH (и приложение, и агентскую оболочку) — текущий процесс
   старое окружение не перечитывает.
2. **Ref в `.credentials.yaml`** (аккуратнее, ключ не висит в окружении):
   ```yaml
   refs:
     CLOSEROUTER_API_KEY: твой-ключ
   ```
   Файл лежит в `%USERPROFILE%\.dsh\.credentials.yaml`; структуру и заглушки смотри
   в `profile-desktop\.credentials.example.yaml`. Тот же файл заполняется сам,
   когда вводишь ключ в Settings → Models.

Где взять ключ: личный кабинет CloseRouter → API keys. Ключ начинается с
`closerouter_` — в наборе его нет и быть не должно.

---

## Роли и модели

Провайдер у всех ролей — `closerouter`. Цены и модели — просто конфиг: правь
`model:` в `dev-team-preset\cordis.patch.yml`, перезапускай DSH, всё.

Пресет **`dev-lead-cheap`** (по умолчанию; дешёвый лид, сам почти не думает,
только ставит задачи и проверяет):

| Роль (инструмент) | Модель | Задача |
| --- | --- | --- |
| `delegate_researcher` | `deepseek/deepseek-v4-pro` | тяжёлое чтение, поиск по коду и вебу, факты |
| `delegate_coder` | `deepseek/deepseek-v4.1-flash` | реализация, правки, тесты — основной исполнитель |
| `delegate_architect` | `deepseek/deepseek-v4-pro` | архитектура, компромиссы — только когда решение неочевидно |
| `delegate_security` | `deepseek/deepseek-v4-pro` | AppSec, threat model, секреты, зависимости; только чтение |
| `delegate_designer` | `google/gemini-3-flash` | UX/UI, доступность, разбор скриншотов (vision) |
| `delegate_reviewer` | `deepseek/deepseek-v4-pro` | независимое ревью диффа |
| `delegate_reviewer_premium` | `anthropic/claude-opus-5.5` | только по прямой просьбе или для критичных изменений |

Пресет **`dev-lead`** (дорогой: Claude на архитектуре и ревью, дешёвые модели на массовой работе):

| Роль (инструмент) | Модель | Задача |
| --- | --- | --- |
| `delegate_researcher` | `google/gemini-3.8-flash` | тяжёлое чтение, 1M контекста |
| `delegate_coder` | `deepseek/deepseek-v4.1-flash` | реализация и тесты |
| `delegate_architect` | `anthropic/claude-opus-5.5` | архитектурные решения |
| `delegate_security` | `openai/gpt-5.6-sol` | AppSec-ревью |
| `delegate_designer` | `anthropic/claude-sonnet-5.5` | UX/UI, vision |
| `delegate_reviewer` | `anthropic/claude-opus-5.5` | ревью диффа |

Отдельно в профиле задана модель лида по умолчанию (`id: agent-default-model`):
`closerouter` / `deepseek/deepseek-v4-pro`.

Модель в интерфейсе можно менять и вручную в пикере — пресет задаёт только
дефолт для субагентов.

---

## CloseRouter: что даёт плагин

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
```

| Поле | Смысл |
| --- | --- |
| `apiKeyEnv` | имя переменной/ref, откуда берётся ключ (`CLOSEROUTER_API_KEY`) |
| `baseURL` | база OpenAI-совместимого шлюза |
| `stopBalanceUsd` | порог, ниже которого делегирование блокируется (по умолчанию **$0.25**) |
| `guardEnabled` | включает этот предохранитель; `false` — выключить совсем |

**Инструменты в чате (4 шт.):**

| Инструмент | Что делает |
| --- | --- |
| `closerouter_billing` | текущий баланс аккаунта, суммарное списание, разбивка по моделям и дням за N дней (по умолчанию 30) |
| `closerouter_guard` | вердикт `ok` / `warn` / `stop` — стоит ли начинать дорогую работу; тот же порог, что `stopBalanceUsd` |
| `closerouter_mark` | ставит точку отсчёта расхода на текущую задачу |
| `closerouter_session_usage` | сколько списано с этой точки (или за последние N минут) |

Плюс хук: если `guardEnabled: true`, DSH проверяет баланс **перед вызовом
субагента** и при балансе ≤ `stopBalanceUsd` останавливает делегирование с
сообщением «попроси пользователя пополнить счёт». Работа, не требующая новых
запросов к модели, при этом продолжается.

**В веб-UI** плагин рисует чип баланса в доке композера (`conversation.composer.dock`):
виден остаток и всплывающая разбивка расхода, отдельно не настраивается.
Он же включает vision-пикер для картинок (см. `docs\VISION-PICKER-SETUP.md`).

**HTTP-роуты** (тонкий прокси, ключ на клиент не уходит):

- `GET /api/closerouter/balance` — снимок баланса/расхода;
- `GET /api/closerouter/models` — каталог моделей шлюза с ценами и признаком
  `harnessVision` (кэш 10 минут).

Без браузерной авторизации они отвечают 401 — это нормально. Порт берётся из
адреса GUI, например `http://127.0.0.1:<port>/api/closerouter/balance`.

### Как проверить баланс

1. **В чате:** попроси «проверь баланс CloseRouter» — лид вызовет
   `closerouter_billing`. Или явно: `closerouter_billing` с `period_days: 30`.
   Один вызов, весь отчёт по моделям и дням.
2. **Точечный расход задачи:** `closerouter_mark` в начале, позже
   `closerouter_session_usage` — покажет, сколько стоила именно эта задача.
3. **Через HTTP:** `GET /api/closerouter/balance` (нужна авторизованная сессия GUI).

---

## Баланс автора набора (снимок)

```
Снимок: 29.11.2026, 00:0x МСК
Баланс: $2.96
За 30 дней: потрачено $16.74 · 4526 запросов · 336.81M токенов
```

**Это снимок на конкретный момент, а не константа.** Баланс и расход меняются
каждую минуту: любой запрос к модели уменьшает остаток, поэтому цифры выше
устаревают сразу после отправки набора. Актуальные значения смотрит инструмент
`closerouter_billing` — спроси в чате «проверь баланс» или вызови его напрямую
(см. раздел «Как проверить баланс» выше); он читает шлюз живьём.

**Баланс не переносится.** Это состояние аккаунта автора, а не файл в наборе.
Заведи свой аккаунт, пополни его и используй свой ключ — тогда цифры будут твои.
Ключ из набора не работает и в наборе отсутствует.

---

## Что НЕ входит в набор

- Реальные ключи и токены: `.dsh\.credentials.yaml` (в наборе только `.credentials.example.yaml` с заглушками), API-ключ CloseRouter, SSH-ключи, `.env`.
- История чатов и сессии: `.dsh\sessions\`, `storages\`, `attachments\`.
- Рантаймы и кэши: `.dsh\dsh-runtimes\`, `node_modules\`, `_asar_probe`, `_pylibs`.
- Сгенерированные артефакты: `cordis.patch.yml.patched`, `*.bak`, `debug.log`, `closerouter_models_raw.json`, результаты probe-скриптов.
- `docs\apply_cordis_input_patch.ps1` и `docs\VISION-PICKER-SETUP.md` — **только справка, в наборе не запускаются.** Скрипту нужны `cordis.patch.yml.patched` (производный файл, генерируется из актуального каталога моделей), `_validate.py` и `_pylibs\` (локальная проверка YAML) — ничего из этого в наборе нет, поэтому он упадёт на `Test-Path` уже на первом шаге. Читай его как образец логики: бэкап → подмена → валидация → откат. Сама правка YAML делается вручную по шагу 1 из `VISION-PICKER-SETUP.md`. Шаг с картинками опционален — без него просто нельзя отправлять скриншоты большинству моделей.

---

## Траблшутинг

**Плагин не виден (нет инструментов `closerouter_*`, нет чипа баланса).**
Проверь по порядку:
1. `package.json` профиля — имя бандла в `dsh.profile.bundles` присутствует;
2. `link:`-путь реально существует и ведёт на папку с `package.json`, где есть `dsh.bundle.patch` (быстрая проверка: `Test-Path` по пути из `link:`, из него убрать префикс `link:`);
3. `pnpm install` в каталоге профиля прошёл, в `%USERPROFILE%\.dsh\profiles\desktop\node_modules\@local\` появились симлинки;
4. `dsh plugin list` (если у сборки есть команда) показывает `@local/dsh-closerouter-billing`;
5. в логе DSH при старте есть строка `[closerouter-billing] GET /api/closerouter/models registered on ...` — если есть, серверная часть жива и дело в клиенте (F5).

**`closerouter_guard` / `closerouter_billing` отвечают ошибкой про ключ.**
Плагин получает ключ из `apiKeyEnv`. Проверь: переменная `CLOSEROUTER_API_KEY` видна **тому процессу**, который запустил DSH (после `setx` нужен перезапуск), либо ref с этим именем есть в `.credentials.yaml`. Текст ошибки прямо говорит: `no CloseRouter API key: store CLOSEROUTER_API_KEY in Settings → Models, or export it before launching`. Ещё вариант — ключ введён, но провайдер в Settings → Models добавлен с другим именем переменной.

**Инструменты есть, но всё падает на 401/403 от шлюза.** Ключ неверный или отозван — заведи новый в кабинете CloseRouter.

**Делегирование внезапно блокируется.** Сработал guard: баланс ≤ `stopBalanceUsd` ($0.25). Пополни счёт либо, если осознанно, поставь `stopBalanceUsd: 0` (+ `guardEnabled: false`), но тогда легко уйти в минус.

**`/api/closerouter/*` отдаёт 404.** Серверный роут не зарегистрировался: плагин не загружен (см. выше) или версия DSH не публикует registry роутов — в логе будет `[closerouter-billing] no route registry available`. Инструменты в чате при этом могут работать.

**`autotier`.** В наборе он отключён (`- id: autotier` / `disabled: true`). Если хочешь авто-подбор модели — включи; но с пресетами `dev-lead*` это лишний слой, модели уже заданы по ролям.

**YAML не парсится после правок.** Отступы в `cordis.patch.yml` — два пробела, табы запрещены. Проверка: любой YAML-парсер (`node -e "..."` с `yaml`) или `python -c "import yaml,sys;yaml.safe_load(open(sys.argv[1],encoding='utf-8'))" cordis.patch.yml`.

**Пути.** Если видишь `C:\Users\<USER>\...` в файле — это заглушка, а не ошибка набора: подставь своё имя пользователя (вариант А) или перейди на относительные `link:` (вариант Б).
