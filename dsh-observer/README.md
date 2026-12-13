# @local/dsh-observer

Пассивный наблюдатель: сам ничего не делает, но фиксирует сбои и трения в локальный журнал.
Работает только на хуках (`tools/result`, `agent/error`, `agent/request-error`,
`session/created`, `agent/created`, `tools/pre-execute`, `session/flush`).

## Где журнал

**Строго в рабочей области сессии:** `<рабочая-область>/dsh-observations/`
(либо `config.journalDir`, если задан явно — он имеет приоритет всегда).

`cwd` берётся из **объекта Session**, а не из `exec`: у `ToolExecution` поля `cwd` не существует
(был баг: журнал не привязывался ни разу). Порядок:

1. `ctx.workingDirectory.ensure(exec.agent, exec.signal)` — канонический сервис DSH
   (если агента нет или сервис недоступен/бросил — идём дальше);
2. `exec.agent.session.header.cwd` (затем `session.cwd`, `agent.cwd`);
3. `session.header.cwd` из хука `session/created` — он **пинит** каталог;
4. иначе `null`: событие уходит в буфер.

Каталог **пинится один раз за процесс**; все последующие события, включая `agent/error`
и `agent/request-error` без агента, пишутся туда же. `process.cwd()` хоста как fallback
НЕ используется, поэтому журнал не попадает в каталог профиля.

Правила выбора каталога:

1. `config.journalDir` — всегда;
2. уже запиненный каталог;
3. `<cwd из Session>/dsh-observations` — и он пинится;
4. `cwd` внутри `<DSH_HOME>\profiles\` (`DSH_HOME`, иначе `%USERPROFILE%\.dsh`) — **недопустим**:
   берётся `DSH_SESSION_WORKSPACE` или `DSH_WORKSPACE`;
5. иначе каталога нет: событие кладётся в буфер в памяти (до 200 записей, старые отбрасываются)
   и проигрывается при первой успешной привязке. Если рабочая область так и не появилась —
   плагин **молча ничего не пишет** (одно предупреждение в stderr), сессия не ломается.

Файлы:

- `journal.jsonl` — сырые события, append-only; при размере > 5 МБ ротируется в `journal.1.jsonl`;
- `issues.json` — агрегат: одна запись на `dedupeKey`, счётчик `count`, `status`, `firstSeen`/`lastSeen`.
- `recommendations.json` — durable-реестр выданных рекомендаций: на каждую проблему
  `recommendation` (текст, зафиксирован при первом появлении и больше не меняется),
  `tools`, `excerpt` (≤200 символов), `firstSeenSession`, `reportedIn`, `status`;
- `REPORT.md` — ОДИН кумулятивный отчёт, перезаписывается по завершении сессии.
- `notifications.json` — реестр отправленных в чат уведомлений (см. ниже).

## Уведомления прямо в чат

Плагин сам пишет пользователю в чат, не дожидаясь завершения сессии. Ровно два случая:

1. **Новая проблема** — категория сбоя встретилась в журнале ВПЕРВЫЕ за всю историю
   (ключ `issue:<category>`). Текст: категория, серьёзность, инструмент, короткий пример и
   что делать (рекомендация из `classifier.js`). Отправляется сразу при появлении.
2. **Агент буксует** (ключ `stuck:<sessionId>:<reason>`), причины:
   - `too-many-calls` — в сессии больше `stuckToolCalls` (60) вызовов инструментов;
   - `too-long` — от первого вызова инструмента в сессии прошло больше `stuckMinutes` (20) минут;
   - `retry-loop` — один инструмент с одинаковыми аргументами упал `repeatThreshold` (3) раза подряд.

Адресат — выделенная сессия `targetSessionTitle` («Проблемы DSH») в рабочей области
`targetSessionWorkspace`: сбои часто происходят у субагентов, а доклады пользователь читает
в отдельной сессии, не в той, где работает. Сессия ищется через `sessionQuery.filterSessions`
(фильтр `{ kind: 'cwd' }`), заголовок читается из лога — `sessionQuery.readTitle(id)`
(фолбэк `readTitleSnapshot`, затем `sessionTitle.get(живая сессия)`, затем `header.title`):
только лог даёт заголовок и для НЕзагруженной сессии (закрыта, архив, прошлый процесс DSH).
Чтение лога дорогое, поэтому оно ограничено 20 сессиями и только по нужной рабочей области.
Сравнение нормализованное (trim, без учёта регистра и лишних пробелов), из нескольких совпадений
берётся самая свежая (`createdAt`, затем `lastPromptAt`). Найденный id кэшируется; если
`agents.get(id)` вернул `undefined` (сессию закрыли/заархивировали), кэш сбрасывается и поиск
идёт ОДИН раз заново.
Целевой сессии нет или её агент недоступен → доклад уходит в корневую сессию (та, у которой нет
`header.parentSession`), а причина один раз печатается в stderr: доклад не теряется молча.
`targetSessionTitle: ''` выключает поиск (только корневая сессия).

Доставка — `agent.followup(message)` (сообщение видно в чате и будит агента) с источником
`{ kind: 'schedule', form: 'notice', summary }`; `summary` ≤120 символов. Свой `source.kind`
не вводится: формат сессии V4 отвергает незарегистрированные виды.

Один и тот же ключ отправляется ОДИН раз: реестр — `notifications.json` рядом с `issues.json`
(`{ version: 1, updatedAt, sent: { "<key>": { at, kind, severity } } }`, атомарная запись
`.tmp` → `rename`). Любая ошибка доставки глушится в stderr и не ломает сессию.

Отключить: `config.notify: false` в `cordis.patch.yml`. Прочие настройки там же:
`notifyRootOnly` (true), `targetSessionTitle` («Проблемы DSH»), `targetSessionWorkspace`
(пусто = рабочая область текущей сессии), `stuckToolCalls`, `stuckMinutes`, `repeatThreshold`.

## Отчёт по завершении сессии

Строится на `session/flush` (единственный хук, который дожидаются), детерминированно, без LLM.
Любая ошибка глушится в stderr и не ломает выключение DSH.

Дедупликация: проблема, встретившаяся впервые, **анонсируется** в `REPORT.md` полным блоком
(заголовок, серьёзность, счётчики, пример, конкретная рекомендация из `RECOMMENDATIONS`
в `classifier.js`). Проблема, не встречавшаяся 3 завершённые сессии подряд, получает
`status: "resolved"` и попадает в раздел «Похоже исправлено». Если содержимое не изменилось
(кроме отметок времени и блока «Последние сессии»), `REPORT.md` не перезаписывается — mtime не трогается.

Разделы `REPORT.md` (именно в таком порядке):

1. `## Новое в этой сессии` — полные блоки **только** для проблем, впервые увиденных в текущей
   сессии. Это уведомление: повторно проблема как новая не подаётся (если новых нет — строка
   «Новых проблем нет…»).
2. `## Все выданные рекомендации` — **постоянный справочник**, перестраивается из реестра при
   каждом рендере: по каждому пункту в порядке `order` 2 строки — номер, `[severity] category`,
   статус (`open`/`resolved`), сколько раз и в скольких сессиях, когда впервые и в какой сессии,
   инструмент, и строка `Рекомендация: …` с сохранённым текстом. Именно поэтому текст
   рекомендации **не теряется никогда**: он живёт в `recommendations.json` и в этом разделе,
   а не только в разовом анонсе.
3. `## Открыто давно (без повторов)` — только строки-счётчики (`compactLine`) для открытых проблем
   не из текущей сессии: без текста, чтобы не повторять уже выданное.
4. `## Похоже исправлено` — решённые проблемы, тоже строкой-счётчиком (текст остаётся в разделе 2).
5. `## Сводка` — всего/открыто/решено, разбивка по категориям, путь журнала и «Последние сессии»
   (до 5).

Файл на каждую сессию НЕ создаётся: `REPORT.md` один и кумулятивный.

`dedupeKey` = sha256 от `category + tool + нормализованный excerpt` (нижний регистр, без цифр, hex,
путей и длинных id). Запись в `issues.json` атомарная (`.tmp` → `rename`).

## Категории (classifier v2)

**Содержимое текстовых инструментов не классифицируется.** `read`, `read_image`, `glob`, `grep`,
`repo_map`, `session_search`, `todo_write`, `ask_user_question`, `web_search`, `web_fetch`,
`list_agents`, `observer_report`, `observer_log`, `observer_resolve`, `send_message`, `job_output`,
`job_list` возвращают ДАННЫЕ: прочитанный файл, где встречается слово `timeout`, `plugin` или
`Traceback`, сбоем не считается. Для них единственный возможный вердикт — `tool_error` (low) и
только при явном `isError === true` от harness.

Текстовые правила применяются только к исполняющим инструментам (`pwsh`, `bash`, `run_script`,
`run_command`, `shell`, `exec`), к инструментам ожидания (`wait_*`, `delegate*`, `job_*`, `agent_*`
— только правило простоя) и к `closerouter_*` (только правило бюджета). Всё остальное без
`isError` даёт `null`. Правила требуют **жёстких сигнатур**, а не общих слов:

| категория | сигнатуры (жёсткие) | где применяется |
| --------- | ------------------- | --------------- |
| `sandbox_denied` (high) | `sandbox: file access denied`, `permission denied`, `отказано в доступе`, `errno 13`, `EACCES`, `EPERM` | exec |
| `command_missing` (medium) | `CommandNotFoundException`, `не распознано как имя командлета`, `is not recognized as`, `command not found`, `no such file or directory` + имя исполняемого файла | exec |
| `config_error` (high/medium) | `Duplicate agent preset`, `Unknown model`, `MODEL_NOT_FOUND`, `Cannot find module`, `ERR_MODULE_NOT_FOUND`, `Cannot resolve`, `ModuleNotFoundError` | exec |
| `budget` (high) | `insufficient`, `not enough credit`, `quota exceeded`, `402`, `429` | только `closerouter_*` |
| `command_failed` (medium) | ненулевой код (`exit code: N`, `exited with code N`, `exit status N`, `[exit code: N]`) **И** полезная нагрузка (`Traceback (most recent call last)`, `error:`, `fatal:`, `unhandled`, `exception`, `throw`, непустой `--- stderr ---`). Листинги (`=== ` + таблица `---- `) игнорируются | exec |
| `subagent_stall` (medium) | `timed out`, `timeout expired`, `not finished`, `still running`, `всё ещё работает`, `перезапуск`, `restarted`, `did not complete` | только wait/delegate/job/agent |
| `agent_error` (high/medium) | события `agent/error`, `agent/request-error` | хуки |
| `tool_error` (low) | fallback: `isError === true`, ни одно правило не сработало | любой инструмент |

Порядок проверки: исключения по инструменту → `sandbox_denied` → `command_missing` →
`config_error` → `budget` → `command_failed` → `subagent_stall` → `tool_error`.
Убраны общие триггеры `plugin`, `cannot load`, `error`, `balance`, `не найдено`.

## Инструменты

- `observer_report` — `{days?, limit?}`: markdown-сводка (всего / открыто / решено, топ по `count`).
- `observer_log` — `{category, summary, severity?}`: записать проблему, замеченную агентом (`source: 'agent_reported'`).
- `observer_resolve` — `{key}`: пометить проблему решённой (`status: 'resolved'`, `resolvedAt`); принимает и уникальный префикс ключа.

Ключ проблемы берётся из колонки `count`/`excerpt` отчёта — точнее, из `issues.json` (`key`).
Любая ошибка плагина пишется в stderr и никогда не ломает сессию.

Тесты: `node test.mjs` (без зависимостей, всё во временном каталоге).
