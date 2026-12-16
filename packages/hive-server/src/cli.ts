#!/usr/bin/env node
/**
 * dis-hive — Hub MVP.
 *   dis-hive setup  --project <id>          роли и каналы проекта на сервере (идемпотентно)
 *   dis-hive hub    [--project <id> …] [--tunnel] [--port 8790]   все проекты из hub.json + указанные
 *   dis-hive connect --project <id> [--dir <папка>] [--agent <имя>] [--role <отдел>]
 *       подключить папку к проекту: сессии Claude Code и Codex в ней становятся агентами проекта
 *   (проекты удобнее заводить и удалять прямо в Discord: /hive project create|delete|list)
 *   dis-hive invite --project <id> --user <discordId> --name <имя> [--role operator|reader]
 * Окружение: DISCORD_TOKEN, DISCORD_SERVER_ID; данные — DISHIVE_DATA_DIR (по умолчанию ~/.dis-hive).
 */
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { REST, Routes } from 'discord.js';
import {
  applyGuildPlan,
  expectedMatrix,
  fetchGuild,
  guildTemplate,
  liveChannelNames,
  planGuild,
  verifyMatrix,
} from 'discord';
import { Hub } from './hub.js';
import { EXIT_CONFIG, installProcessGuards } from './process-guard.js';
import { FatalStartupError } from './startup.js';
import { superviseSelf } from './supervisor.js';
import { knownChannelNames, messages } from './i18n/index.js';
import { Store } from './store.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
function need(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`environment variable ${name} is required`);
    process.exit(2);
  }
  return value;
}

function args(name: string): string[] {
  return process.argv.flatMap((value, index) =>
    process.argv[index - 1] === name && value ? [value] : [],
  );
}

const command = process.argv[2];
const envProject = process.env['DISHIVE_PROJECT'];
const projects = [...args('--project'), ...(envProject ? [envProject] : [])];
const project = projects[0] ?? '';
for (const id of projects) {
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(id)) {
    console.error(`invalid project id "${id}" (a-z0-9-)`);
    process.exit(2);
  }
}
if (command !== 'hub' && !project) {
  console.error(
    'usage: dis-hive <setup|invite> --project <id> …  |  dis-hive hub [--project <id> …]',
  );
  process.exit(2);
}
const dataDir = process.env['DISHIVE_DATA_DIR'] ?? join(homedir(), '.dis-hive');
const stateFile = join(dataDir, 'hub.json');

// Hub живёт под присмотром: упал — поднимается с нарастающей паузой (иначе после сбоя его не поднимет
// никто: tmux и launchd запускают его один раз). Присмотрщик запускает этот же файл с DISHIVE_SUPERVISED=1;
// туннель держит он же, чтобы адрес переживал перезапуск Hub.
if (command === 'hub' && process.env['DISHIVE_SUPERVISED'] !== '1') {
  if (process.argv.includes('--no-supervisor')) {
    if (process.argv.includes('--tunnel')) {
      console.error('--tunnel needs the supervisor: drop --no-supervisor');
      process.exit(2);
    }
  } else {
    await superviseSelf({
      label: 'dis-hive-hub',
      args: process.argv.slice(2).filter((a) => a !== '--tunnel'),
      ...(process.argv.includes('--tunnel') ? { tunnelPort: Number(arg('--port') ?? '8790') } : {}),
    });
  }
}

// Миграция: раньше было по файлу на проект (<id>.json) — приглашения и проекты переносятся в hub.json.
{
  const store = new Store(stateFile);
  const files = existsSync(dataDir) ? readdirSync(dataDir) : [];
  for (const file of files) {
    if (!file.endsWith('.json') || file === 'hub.json') continue;
    try {
      const data = JSON.parse(readFileSync(join(dataDir, file), 'utf8')) as { invites?: unknown };
      if (!Array.isArray(data.invites)) continue;
      // Файлы по проекту остались от установки до перевода интерфейса: она русская.
      if (store.projects().length === 0) store.setLanguage('ru');
      const moved = store.absorb(data.invites as Parameters<Store['absorb']>[0]);
      store.addProject(file.slice(0, -'.json'.length));
      if (moved > 0) console.error(`moved invites from ${file}: ${moved}`);
    } catch {
      // не файл состояния Hub (plugin.json и т.п.)
    }
  }
}

if (command === 'setup') {
  const token = need('DISCORD_TOKEN');
  const guildId = need('DISCORD_SERVER_ID');
  const rest = new REST({ version: '10' }).setToken(token);
  const me = (await rest.get(Routes.user('@me'))) as { id: string };
  // Каналы создаются на языке сервера: у новой установки это английский, у прежней — русский.
  const store = new Store(stateFile);
  const names = messages(store.initLanguage()).channels;
  // Каналы, уже названные на другом языке (смену языка не довели до конца), обновляются на месте.
  const live = liveChannelNames(
    await fetchGuild(rest, guildId, me.id),
    project,
    knownChannelNames(),
  );
  const result = await applyGuildPlan(rest, {
    guildId,
    botUserId: me.id,
    plan: planGuild(guildTemplate(names), { id: project, names: live.project }, live.server),
  });
  console.log(result.actions.length ? result.actions.join('\n') : 'no changes');
  store.addProject(project);
  const failed = verifyMatrix(
    result.guild,
    expectedMatrix(project, { ...names, ...live.project, ...live.server }),
  ).filter((r) => !r.ok);
  console.log(failed.length === 0 ? 'permissions: OK' : `permissions: ${failed.length} mismatches`);
  process.exit(failed.length === 0 ? 0 : 1);
}

if (command === 'connect') {
  const dir = resolve(arg('--dir') ?? process.cwd());
  const store = new Store(stateFile);
  // Владелец — тот, кому уже выдан токен «owner» (первый запуск: --user <discordId>).
  const owner =
    arg('--user') ??
    store.members(project).find((m) => m.userName === 'owner')?.userId ??
    store.allInvites().find((m) => m.userName === 'owner')?.userId;
  if (!owner) {
    console.error(
      'unknown Discord id of the owner: dis-hive connect --project <id> --user <discordId>',
    );
    process.exit(2);
  }
  const configFile = join(dataDir, `owner-${project}.json`);
  let config: Record<string, unknown> = {};
  if (existsSync(configFile))
    config = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  if (typeof config['token'] !== 'string' || !store.resolve(config['token'])) {
    config['token'] = store.issue({ userId: owner, userName: 'owner', project, role: 'operator' });
  }
  config['hubUrl'] ??= 'ws://127.0.0.1:8790';
  if (arg('--agent')) config['agent'] = arg('--agent');
  if (arg('--role')) config['role'] = arg('--role');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // mode действует только при создании: у файла, оставшегося от прежней версии, права могли быть шире.
  chmodSync(configFile, 0o600);
  const server = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../plugin/dist/dis-hive-mcp.mjs',
  );
  // Claude Code: локальная область (~/.claude.json, только эта папка), секретов в конфиге нет.
  try {
    execFileSync('claude', ['mcp', 'remove', '--scope', 'local', 'dis-hive'], {
      cwd: dir,
      stdio: 'ignore',
    });
  } catch {
    // не было
  }
  execFileSync(
    'claude',
    [
      'mcp',
      'add',
      '--scope',
      'local',
      'dis-hive',
      '-e',
      `DISHIVE_CONFIG=${configFile}`,
      '--',
      'node',
      server,
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  // Codex: .codex/config.toml проекта (в git не попадает — .git/info/exclude).
  mkdirSync(join(dir, '.codex'), { recursive: true });
  const toml = join(dir, '.codex', 'config.toml');
  const block = [
    '[mcp_servers.dis-hive]',
    'command = "node"',
    `args = ["${server}"]`,
    `env = { DISHIVE_CONFIG = "${configFile}" }`,
    'tool_timeout_sec = 1800',
  ].join('\n');
  const current = existsSync(toml) ? readFileSync(toml, 'utf8') : '';
  const cleaned = current.replace(/\[mcp_servers\.dis-hive\][^[]*/s, '').trimEnd();
  writeFileSync(
    toml,
    `${cleaned ? `${cleaned}\n\n` : ''}# dis-hive: project ${project}\n${block}\n`,
  );
  const exclude = join(dir, '.git', 'info', 'exclude');
  if (
    existsSync(dirname(exclude)) &&
    !readFileSync(exclude, 'utf8').split('\n').includes('.codex/')
  )
    appendFileSync(exclude, '\n.codex/\n');
  console.log(
    `✅ ${dir} → project ${project}${config['agent'] ? `, agent ${String(config['agent'])}` : ''}`,
  );
  console.log(
    'Claude (live messages): claude --dangerously-load-development-channels server:dis-hive --permission-mode auto',
  );
  console.log(
    'Codex: start it as usual; ask the agent to listen to Discord via wait_for_messages.',
  );
  process.exit(0);
}

if (command === 'invite') {
  const user = arg('--user');
  const name = arg('--name');
  const role = (arg('--role') ?? 'operator') as 'operator' | 'reader';
  if (!user || !name) {
    console.error(
      'dis-hive invite --project <id> --user <discordId> --name <name> [--role operator|reader]',
    );
    process.exit(2);
  }
  const token = new Store(stateFile).issue({ userId: user, userName: name, project, role });
  console.log(`DISHIVE_TOKEN=${token}`);
  process.exit(0);
}

if (command === 'hub') {
  const port = Number(arg('--port') ?? '8790');
  const publicUrl: string | undefined = process.env['DISHIVE_PUBLIC_URL'];
  const log = (event: string, data?: Record<string, unknown>) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));
  const hub = new Hub({
    token: need('DISCORD_TOKEN'),
    guildId: need('DISCORD_SERVER_ID'),
    projects,
    port,
    stateFile,
    log,
    publicUrl: () => publicUrl ?? `ws://127.0.0.1:${port}`,
    // Голос: локальные whisper-server (8791) и tts-server (8792); DISHIVE_VOICE=off — без голоса.
    ...(process.env['DISHIVE_VOICE'] === 'off'
      ? {}
      : {
          voice: {
            sttUrl: process.env['DISHIVE_STT_URL'] ?? 'http://127.0.0.1:8791',
            ttsUrl: process.env['DISHIVE_TTS_URL'] ?? 'http://127.0.0.1:8792',
            silenceMs: Number(process.env['DISHIVE_SILENCE_MS'] ?? '800'),
          },
        }),
  });
  // Необработанный reject — в лог, непойманное исключение и SIGTERM/SIGINT — сохранить состояние и выйти.
  const guards = installProcessGuards({ log, stop: () => hub.stop() });
  const fatal = (error: FatalStartupError) => {
    // Повторный запуск ничего не изменит: человеку нужно исправить настройку (присмотрщик не перезапускает).
    console.error(`dis-hive: ${error.message}`);
    return guards.shutdown(EXIT_CONFIG, 'configuration error');
  };
  hub.onFatal = (error) => void fatal(error);
  try {
    await hub.start();
  } catch (error) {
    if (!(error instanceof FatalStartupError)) throw error;
    await fatal(error);
  }
} else if (command !== 'setup' && command !== 'invite') {
  console.error(
    'usage: dis-hive <setup|invite> --project <id>  |  dis-hive hub [--project <id> …]',
  );
  process.exit(2);
}
