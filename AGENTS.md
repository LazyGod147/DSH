# AGENTS.md — правила для сессий в этом репозитории

## Что это
Переносимая настройка DeepSeek Harness (DSH): профиль `desktop` (провайдер CloseRouter,
каталог моделей, UI-настройки), пресеты субагентов (`dev-team-preset`), плагин
CloseRouter billing/guard (`closerouter-billing`), необязательная деплой-обвязка
(`deploy-setup`) и справка (`docs`). Подробности — в `README.md`.

## Структура
Папки в корне повторяют то, что кладётся в `%USERPROFILE%\.dsh\`:
- `profile-desktop\` → `%USERPROFILE%\.dsh\profiles\desktop\`
- `dev-team-preset\`, `closerouter-billing\` → локальные плагины, подключаются через `link:` из `profile-desktop\package.json`
- `deploy-setup\`, `docs\` — справочные материалы, не для `pnpm install`

## Жёсткое правило: никаких секретов
- В репозитории нет и не должно быть реальных ключей и токенов. Только имя переменной
  `${CLOSEROUTER_API_KEY}` и плейсхолдеры вида `<USER>`, `<SERVER_HOST>`, `<SERVER_USER>`,
  `<APP_DIR>`, `<SERVICE_NAME>`.
- `.credentials.yaml` сюда не копируется — только `profile-desktop\.credentials.example.yaml`
  с заглушками. Ключи живут в `%USERPROFILE%\.dsh\.credentials.yaml` или в переменной окружения.
- **Перед каждым коммитом прогонять проверку на секреты**: сравнивать значения из
  `%USERPROFILE%\.dsh\.credentials.yaml` с содержимым файлов репозитория (подстрока ≥8 символов)
  и глазами искать `closerouter_`, `sk-`, `ghp_`, приватные ключи. Ожидаемый результат — 0 совпадений.
  Есть совпадение — не коммитить, сначала убрать секрет.

## Дистрибутив
Набор для передачи собирается скриптом `tools\pack.ps1` из корня репозитория:
`pwsh -File tools\pack.ps1` → `dsh-friend-kit.zip` в родительской папке.
`tools\` и `.git` в архив не попадают. Архив в репозиторий не коммитится (см. `.gitignore`).

## Сверка с живым профилем
`pwsh -File tools\sync-profile.ps1` — только чтение: показывает diff живого профиля с
`profile-desktop\`. `-Apply` пишет в репозиторий и требует доступа за пределы рабочей директории.