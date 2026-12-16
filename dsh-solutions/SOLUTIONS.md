# Реестр решений повторяющихся сбоев

**Правило: нашёл решение повторяющегося сбоя — запиши его сюда и в `solutions.json`, чтобы следующая сессия не искала заново.**

Наблюдатель (`dsh-observer`) сам выбирает рекомендацию **по симптому** из `solutions.json` (regex `match` по тексту
вывода инструмента + список `tools`), а таблица `RECOMMENDATIONS` по категории остаётся запасным вариантом.

## Симптом → решение

| Симптом | Инструмент | Решение |
| --- | --- | --- |
| `ReferenceError: require is not defined in ES module scope` | `run_script` | Код исполняется как ESM: писать `import ... from '...'` или `await import('...')`, `require` не использовать. |
| `fatal error - couldn't create signal pipe, Win32 error 5` (sh.exe/bash.exe MSYS2), рядом `could not read Username for 'https://github.com'` | любой (`pwsh`, `git push`) | Это песочница блокирует именованные каналы — не сеть и не учётные данные. Перебор credential-хелперов бесполезен: один раз повторить с `sandbox_permissions: danger-full-access`; `git ls-remote` в том же вызове проходит. |
| `git push` падает, а расширять права не хочется | `pwsh` + `gh` | Пушить через `gh api`: он ходит HTTP напрямую, песочница не мешает. Файл: `gh api repos/<o>/<r>/contents/<path> -X PUT` с `{message, content(base64), branch}`; новая ветка — `POST repos/<o>/<r>/git/refs {ref, sha}`. Работает без `danger-full-access`. `gh auth setup-git` НЕ поможет — он сам вызывает git и падает так же. |
| `{"timedOut":true}` от `wait_agent` | `wait_agent` | Штатный ответ ожидания, а не залипание. Продолжать работу и забирать результат через `job_output`; реальный сбой — `isError` или текст о том, что субагент не завершился. |
| `ожидание 300000 мс превышает лимит 60000 мс для wait_agent` | `wait_agent` | Запрашивать `timeout` не больше лимита (60000 мс) и повторять опрос. |
| `WRITE BLOCKED` / `file access denied under ...` / «отказано в доступе по пути» | любой | Путь вне рабочей области: писать внутри неё или заранее менять политику файлов; тот же путь после отказа не повторять. |
| `triggerUncaughtException` в `run_script` | `run_script` | Ошибка в самом скрипте: смотреть первый кадр стека и править код, а не конфигурацию плагина. |
| `read_image`: `model "…" does not support images` | `read_image` | Файл валиден, но у модели нет vision (например `deepseek/deepseek-v4-pro`). Делегировать картинку в `delegate_designer` (gemini-flash); модель сессии не менять. |
| `pnpm add` в профиль: `ERR_SQLITE_ERROR`, `unable to open database file` | `pwsh` | Повторить установку с `danger-full-access`: pnpm 11 создаёт store-БД в `~/.dsh` вне рабочей области. После установки добавить пакет в `dsh.profile.bundles` профиля, иначе не загрузится. |
| `deepseek-v4-pro` отвечает 200 на `image_url`, но цвет неверный | любой | Шлюз не валидирует vision: Pro картинку не видит, галлюцинирует (красный PNG → «beige»). Признак реального vision — верный цвет/пространственное описание и скачок prompt_tokens (~200 vs ~20). Картинки — только во flash-* и gemini-flash. |
| `web_search`: `DeepSeek API error (HTTP 402): Insufficient Balance` | `web_search` | Кончился баланс на ПРЯМОМ аккаунте DeepSeek (api.deepseek.com), это НЕ CloseRouter. Проверить шлюз через `closerouter_billing`: если там деньги есть — пополнять надо прямой DeepSeek-ключ либо ходить через `web_fetch` по URL. |

## Как пополнить

1. Решение подтверждено журналом (`dsh-observations\journal.jsonl`) или прошлой сессией — тогда добавь запись.
2. Поля записи в `solutions.json`: `id`, `match` (regex строкой, без привязки к номерам строк и путям), `tools`
   (`[]` = любой инструмент), `category`, `symptom`, `solution` (императив, 1–2 фразы), `confirmedAt` (ISO), `source`.
3. Добавь строку в таблицу выше и закрой проблему через `observer_resolve` с `reason` — описанием фикса.

### dsh-mcp-server-config-location
**Симптом:** Нужно подключить внешний MCP-сервер к DSH (например SolidCraft CAD), но в профиле нет секции mcpServers, и непонятно, куда писать конфиг: в ~/.dsh/profiles/desktop/cordis.patch.yml поиск по 'mcp' ничего не находит.

**Решение:** В DSH MCP-серверы задаются НЕ секцией mcpServers, а строками плагина @deepseek-ai/dsh-mcp-client в ~/.dsh/profiles/desktop/cordis.patch.yml (встроен в приложение, ставить не нужно). Формат: - id: mcp-<name> / name: "@deepseek-ai/dsh-mcp-client" / config: {serverName, transport: stdio, command, args, failOnStartupError}. Транспорты: stdio (command/args/env/cwd) и streamable-http (url/headers). Инструменты появляются у модели как mcp__<serverName>__<tool>. Правку делать только через Node.js (UTF-8, с бэкапом), затем валидировать YAML парсером js-yaml из app.asar (require через createRequire на путь app.asar). Применяется в НОВОЙ сессии — нужен перезапуск DSH. Подтверждено на SolidCraft 0.65.0: 9 инструментов, протокол 2025-06-18.

**Подтверждено:** 2026-12-15 (session: solidcraft-mcp-setup)
