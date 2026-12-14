# dis-hive — код

Слой связи Discord (текст и голос) с локальными сессиями Claude Code и Codex на устройствах пользователей.
Hub живёт на сервере/устройстве владельца, Bridge ставится на каждое устройство и держит коннекторы
сессий. Спецификация и журнал задач — в соседнем каталоге `../docs` (отдельный репозиторий, trk-проект
`dis-hive`).

## Раскладка

```
project/            ← этот репозиторий (код)
  packages/
    protocol/         схемы и типы протоколов (Hub ↔ Bridge, UI-события, гранты)
    core/             чистые политики: адресация, права, шина агентов
    hub/              Hub: хранилище, миграции, роутер, зелёный свет, usage
    bridge/           Bridge: discovery, доставка, локальная политика
    discord/          Discord: шаблон сервера, планы каналов и прав
    voice/            голосовая очередь речи (floor control), без аудио
    connector-claude/ коннектор сессий Claude Code
    connector-codex/  коннектор сессий Codex
    connector-openrig/ коннектор мест OpenRig (режим отладки)
    cli/              dis-hive-hub / dis-hive-bridge (doctor, status)
  fixtures/          синтетические фикстуры; OpenRig-снимки read-only
```

## Команды

```
pnpm install
pnpm -r build
pnpm -r test
pnpm typecheck
pnpm lint
```

Node ≥ 22, pnpm 12. Секреты только в переменных окружения (`DISCORD_TOKEN`, `DISHIVE_BRIDGE_TOKEN` и т. п.),
в репозитории — лишь `.env.example` с именами.
