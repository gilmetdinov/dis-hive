#!/usr/bin/env node
/**
 * dis-hive — Hub MVP.
 *   dis-hive setup  --project <id>          роли и каналы проекта на сервере (идемпотентно)
 *   dis-hive hub    --project <id> [--tunnel] [--port 8790]
 *   dis-hive invite --project <id> --user <discordId> --name <имя> [--role operator|reader]
 * Окружение: DISCORD_TOKEN, DISCORD_SERVER_ID; данные — DISHIVE_DATA_DIR (по умолчанию ~/.dis-hive).
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { REST, Routes } from 'discord.js';
import {
  applyGuildPlan,
  defaultGuildTemplate,
  expectedMatrix,
  planGuild,
  verifyMatrix,
} from 'discord';
import { Hub } from './hub.js';
import { Store } from './store.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
function need(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`нужна переменная окружения ${name}`);
    process.exit(2);
  }
  return value;
}

const command = process.argv[2];
const project = arg('--project') ?? process.env['DISHIVE_PROJECT'] ?? '';
if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(project)) {
  console.error('usage: dis-hive <setup|hub|invite> --project <id> …  (id: a-z0-9-)');
  process.exit(2);
}
const dataDir = process.env['DISHIVE_DATA_DIR'] ?? join(homedir(), '.dis-hive');
const stateFile = join(dataDir, `${project}.json`);

if (command === 'setup') {
  const token = need('DISCORD_TOKEN');
  const guildId = need('DISCORD_SERVER_ID');
  const rest = new REST({ version: '10' }).setToken(token);
  const me = (await rest.get(Routes.user('@me'))) as { id: string };
  const result = await applyGuildPlan(rest, {
    guildId,
    botUserId: me.id,
    plan: planGuild(defaultGuildTemplate, { id: project }),
  });
  console.log(result.actions.length ? result.actions.join('\n') : 'изменений нет');
  const failed = verifyMatrix(result.guild, expectedMatrix(project)).filter((r) => !r.ok);
  console.log(failed.length === 0 ? 'права: OK' : `права: ${failed.length} расхождений`);
  process.exit(failed.length === 0 ? 0 : 1);
}

if (command === 'invite') {
  const user = arg('--user');
  const name = arg('--name');
  const role = (arg('--role') ?? 'operator') as 'operator' | 'reader';
  if (!user || !name) {
    console.error(
      'dis-hive invite --project <id> --user <discordId> --name <имя> [--role operator|reader]',
    );
    process.exit(2);
  }
  const token = new Store(stateFile).issue({ userId: user, userName: name, project, role });
  console.log(`DISHIVE_TOKEN=${token}`);
  process.exit(0);
}

if (command === 'hub') {
  const port = Number(arg('--port') ?? '8790');
  let publicUrl: string | undefined = process.env['DISHIVE_PUBLIC_URL'];
  const hub = new Hub({
    token: need('DISCORD_TOKEN'),
    guildId: need('DISCORD_SERVER_ID'),
    project,
    port,
    stateFile,
    publicUrl: () => publicUrl ?? `ws://127.0.0.1:${port}`,
  });
  await hub.start();
  if (process.argv.includes('--tunnel')) {
    // Cloudflare quick tunnel: временный https-адрес без аккаунта; Hub доступен только по токену.
    const tunnel = spawn(
      'cloudflared',
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const onData = (chunk: Buffer) => {
      const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(chunk.toString());
      if (match && !publicUrl) {
        publicUrl = match[0].replace('https://', 'wss://');
        console.log(
          JSON.stringify({ at: new Date().toISOString(), event: 'tunnel', url: publicUrl }),
        );
      }
    };
    tunnel.stdout.on('data', onData);
    tunnel.stderr.on('data', onData);
    tunnel.on('exit', (code) => {
      console.error(`cloudflared завершился (${code}); Hub продолжает работать локально`);
      publicUrl = undefined;
    });
    const stopAll = () => {
      tunnel.kill();
      void hub.stop().then(() => process.exit(0));
    };
    process.on('SIGINT', stopAll);
    process.on('SIGTERM', stopAll);
  }
} else if (command !== 'setup' && command !== 'invite') {
  console.error('usage: dis-hive <setup|hub|invite> --project <id>');
  process.exit(2);
}
