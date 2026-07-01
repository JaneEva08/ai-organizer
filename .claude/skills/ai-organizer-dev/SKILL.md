---
name: ai-organizer-dev
description: Работа с репозиторием AI Органайзер (Electron-приложение — виджет-панель, задачи по сферам, Помодоро, напоминания, AI-ассистент). Используй, когда нужно понять структуру проекта, запустить его локально, внести изменения, обновить README или подготовить проект к публикации/сборке.
user-invocable: true
---

# AI Органайзер — скилл разработки

Десктопное приложение на Electron для Windows: задачи по сферам жизни,
напоминания, «Помодоро», погода, часы городов и AI-ассистент через любой
Anthropic-совместимый API. Полное описание — в README.md и
`final-project/README.md` (структура MVP: проблема, пользователь, функции,
технологии).

## Структура репозитория

```
src/
├── main/          # Electron main process: index.js (IPC, окна, таймеры), appbar.js (резервирование места на экране)
└── renderer/      # HTML-окна: index.html (главное), panel.html (виджет-панель),
                    # agent-window.html (задачи сферы), agent-settings.html (настройки API),
                    # pomodoro-popup.html / pomo-done.html, launcher-manager.html / launcher-group.html
assets/            # Иконки, звуки
build/             # Иконки для electron-builder (icon.ico/.png/.svg)
docs/              # brief.md, design.md, architecture.md, dev-log.md, next-steps.md, screenshots/
data/              # Локальные данные пользователя (не в git) — задачи, память ассистента, настройки
final-project/     # README.md с полным описанием проекта по структуре курса (для сдачи ДЗ)
scripts/           # build-icons.mjs, take-release-screenshots.mjs
```

Данные пользователя (`data/agent-settings.json`, `data/agent-memory.json` и т.д.)
не хранятся в git — при первом запуске приложение создаёт пустой профиль.

## Запуск локально

```bash
npm install
npm start        # обычный запуск
npm run dev       # запуск с флагом --dev
```

Ассистент отвечает только при настроенном API-профиле. Профиль берётся из
`.env` при первом запуске (см. `.env.example`: `ANTHROPIC_BASE_URL`,
`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_MODEL`), либо задаётся позже через `⚙️ API`
в самом приложении.

## Сборка установщика для Windows

```bash
npm run build:win           # NSIS-установщик + portable .exe
npm run build:win:portable  # только portable
npm run build:win:dir       # только распакованная папка (для тестов)
```

Артефакты появляются в `dist/`. Иконки для сборки генерируются из
`assets/icons/*.svg` через `npm run build:icons` (запускается автоматически
перед `build:win`).

## Внесение изменений

- Логика IPC и таймеров — `src/main/index.js`. Любой новый инструмент
  ассистента (`create_task`, `set_reminder` и т.д.) регистрируется здесь и
  описывается в системном промпте ассистента.
- Каждое окно рендерера — самостоятельный HTML-файл в `src/renderer/`, без
  общего фреймворка (ванильный HTML/CSS/JS).
- После изменения интерфейса или функциональности — обнови соответствующий
  раздел `README.md` (и при необходимости `final-project/README.md`, если
  меняется MVP-описание) и, если менялся внешний вид, пересними скриншоты в
  `docs/screenshots/` (см. `scripts/take-release-screenshots.mjs`).

## Проверка ошибок

- `npm start` — если ассистент не отвечает, проверь строку статуса чата
  («⚠️ Нет API-профиля») и содержимое `.env` / `data/agent-settings.json`.
- Playwright-скрипты в `scripts/` используются для ручной проверки экранов
  перед релизом (скриншоты, дымовые проверки UI).
- Перед коммитом убедись, что `data/`, `node_modules/`, `dist/` не попадают
  в git — они уже перечислены в `.gitignore`.

## Подготовка к публикации на GitHub

1. Проверить `git status` — не должно быть личных данных (`data/`), сборок
   (`dist/`) или посторонних файлов (методички, черновики).
2. Обновить `package.json` → `homepage`, если меняется GitHub username.
3. Обновить в `final-project/README.md` разделы «12. GitHub-репозиторий»
   (ссылка на репозиторий) и «3. Ссылка на скилл проекта» после публикации.
4. Публиковать через `gh repo create <name> --public --source=. --push`
   (после `gh auth login`), либо создать репозиторий на github.com и
   добавить его как remote (`git remote add origin <url>`).
