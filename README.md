# dis-hive — код

**Живой продукт** — Discord-оркестратор подписочных агентов (Claude Code + Codex) для вайбкодеров:
бот `hive-server` держит Discord (текст, голос, офис, отделы, приёмка, бюджет), плагин `plugin`
(MCP внутри сессии Claude/Codex) подключает сессию к Hub по WebSocket. Позиционирование, дорожная
карта и критерии продаж — в `../docs/TERMS-OF-REFERENCE.md`; навигация по докам — `../docs/README.md`.

## Раскладка

```
project/            ← этот репозиторий (код)
  packages/
    hive-server/      ЖИВОЙ бот: hub.ts (офис/маршрутизация), office, goals, sessions, terminal,
                      usage, voice, wire (протокол v1), store (JSON). Это то, что работает.
    plugin/           ЖИВОЙ MCP-сервер внутри сессии Claude Code/Codex (mcp.ts, host.ts) +
                      установщик Windows (install-codex.ps1) + сборка архивов (bundle.mjs).
    discord/          Шаблон Discord-сервера, план каналов и прав (используется ботом).
    rig-adapter/      Места OpenRig в офисе: отдельный процесс, подключается к Hub как агент.
    connector-openrig/ Чтение журналов OpenRig для rig-adapter.
  fixtures/          синтетические фикстуры; OpenRig-снимки read-only
  scripts/           сбор/скруб фикстур OpenRig
```

## Команды

```
pnpm install
pnpm -r build
pnpm -r test
pnpm typecheck
pnpm lint
pnpm -F plugin bundle     # собрать дистрибутивы dist/dis-hive-{plugin,codex}-*.zip
```

Node ≥ 22, pnpm 12. Секреты только в переменных окружения (`DISCORD_TOKEN`, `DISHIVE_TOKEN`
и т. п.), в репозитории — лишь `.env.example` с именами.

## Как запускается живой MVP (для контекста)

`dis-hive hub [--tunnel]` (бинарник `hive-server`) — бот + WebSocket + голос; адрес туннеля — в лог.
Команда сама запускает Hub дочерним процессом и перезапускает его при падении с нарастающей паузой
(1 с … 60 с, после минуты работы отсчёт заново); туннель cloudflared держит она же, поэтому адрес
переживает перезапуск Hub. Неверный токен или не включённые intents — сообщение и выход без повторов
(код 78). `--no-supervisor` — без присмотра (разработка; с `--tunnel` не совместим). Сервис запуска
(`dis-hive-mcp.mjs --host`) присматривается так же. Токен не передаётся аргументом командной строки:
`--setup` читает его из stdin или `DISHIVE_TOKEN`.
Сервис запуска агентов — `dis-hive-mcp.mjs --host` (tmux `dis-hive-host`), реестр
`~/.dis-hive/departments.json`. Автозапуск — LaunchAgent `com.dis-hive.autostart`.
