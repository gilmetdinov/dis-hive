/**
 * Спайк 2 (spec 12, этап 0): применить шаблон к тестовому серверу и сверить
 * фактические права с матрицей 9.1. Токен и id сервера — только из окружения:
 *   tsx --env-file=.env packages/discord/scripts/spike-apply.ts --project demo [--dry-run]
 * Ничего не удаляет; повторный запуск должен давать «изменений нет».
 */
import { REST, Routes } from 'discord.js';
import {
  applyGuildPlan,
  ensureMentionableRole,
  expectedMatrix,
  guildTemplate,
  planGuild,
  verifyMatrix,
} from '../src/index';

/** Имена каналов спайка (английские: так создаётся новая установка). */
const names = {
  work: 'chat',
  office: 'office',
  decisions: 'decisions',
  docs: 'docs',
  voice: 'voice',
  journal: 'log',
  limits: 'limits',
};

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const token = process.env['DISCORD_TOKEN'];
const guildId = process.env['DISCORD_SERVER_ID'];
if (!token || !guildId) {
  console.error('нужны DISCORD_TOKEN и DISCORD_SERVER_ID в окружении (--env-file)');
  process.exit(2);
}

const projectId = arg('--project') ?? 'demo';
if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(projectId)) {
  console.error('id проекта: строчные латинские буквы, цифры и дефис (имена каналов Discord)');
  process.exit(2);
}
const departments = (arg('--departments') ?? 'backend,devops').split(',').filter(Boolean);
const dryRun = process.argv.includes('--dry-run');

const rest = new REST({ version: '10' }).setToken(token);
const me = (await rest.get(Routes.user('@me'))) as { id: string; username: string };
console.log(
  `бот ${me.username} · сервер ${guildId} · проект ${projectId}${dryRun ? ' · dry-run' : ''}`,
);

const plan = planGuild(guildTemplate(names), { id: projectId });
const first = await applyGuildPlan(rest, { guildId, botUserId: me.id, plan, dryRun });
console.log(
  first.actions.length > 0 ? first.actions.map((a) => `  ${a}`).join('\n') : '  изменений нет',
);
if (first.diff.untouchedChannels.length > 0 || first.diff.untouchedRoles.length > 0) {
  console.log(
    `  не трогаем: роли [${first.diff.untouchedRoles.join(', ')}], каналы [${first.diff.untouchedChannels.join(', ')}]`,
  );
}
if (dryRun) process.exit(0);

for (const department of departments) {
  const name = `${projectId}-dept-${department}`;
  const role = await ensureMentionableRole(rest, guildId, name);
  console.log(`  департамент ${name}: ${role.created ? 'создан' : 'есть'} (${role.id})`);
}

// Идемпотентность: второй прогон по свежему состоянию не должен ничего менять.
const second = await applyGuildPlan(rest, { guildId, botUserId: me.id, plan, dryRun: true });
console.log(
  second.actions.length === 0
    ? 'идемпотентность: OK (второй прогон — изменений нет)'
    : `идемпотентность: FAIL\n${second.actions.map((a) => `  ${a}`).join('\n')}`,
);

const results = verifyMatrix(second.guild, expectedMatrix(projectId, names));
const failed = results.filter((result) => !result.ok);
console.log(`матрица 9.1: ${results.length - failed.length}/${results.length} OK`);
for (const item of failed) {
  console.log(
    `  FAIL ${item.channel} · ${item.subject} · ${item.permission}: ожидалось ${item.expected}, на сервере ${item.actual}${item.missing ? ` (нет: ${item.missing})` : ''}`,
  );
}

const botRole = second.guild.roles.find((role) => role.tags?.bot_id === me.id);
// Порядок ролей как в Discord (discord.js Role.comparePositions): при равной позиции
// выше роль с меньшим id. Новые роли API создаёт на позиции 1 — ничьи здесь норма.
const isAbove = (
  role: { id: string; position: number },
  other: { id: string; position: number },
) =>
  role.position !== other.position
    ? role.position > other.position
    : BigInt(role.id) < BigInt(other.id);
const above = second.guild.roles.filter(
  (role) => !role.managed && role.id !== guildId && botRole !== undefined && isAbove(role, botRole),
);
console.log(
  above.length === 0
    ? 'иерархия: OK (роль бота выше всех ролей продукта)'
    : `иерархия: FAIL — выше бота: ${above.map((r) => r.name).join(', ')}`,
);

process.exit(failed.length === 0 && second.actions.length === 0 && above.length === 0 ? 0 : 1);
