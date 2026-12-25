/**
 * Spike 2: apply the template to a test server and compare actual permissions with the
 * permission matrix. Token and server id come from the environment only:
 *   tsx --env-file=.env packages/discord/scripts/spike-apply.ts --project demo [--dry-run]
 * Deletes nothing; a second run must report "no changes".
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

/** Spike channel names (English: that is how a new installation is created). */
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
  console.error('DISCORD_TOKEN and DISCORD_SERVER_ID are required in the environment (--env-file)');
  process.exit(2);
}

const projectId = arg('--project') ?? 'demo';
if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(projectId)) {
  console.error('project id: lowercase Latin letters, digits and hyphen (Discord channel names)');
  process.exit(2);
}
const departments = (arg('--departments') ?? 'backend,devops').split(',').filter(Boolean);
const dryRun = process.argv.includes('--dry-run');

const rest = new REST({ version: '10' }).setToken(token);
const me = (await rest.get(Routes.user('@me'))) as { id: string; username: string };
console.log(
  `bot ${me.username} · server ${guildId} · project ${projectId}${dryRun ? ' · dry-run' : ''}`,
);

const plan = planGuild(guildTemplate(names), { id: projectId });
const first = await applyGuildPlan(rest, { guildId, botUserId: me.id, plan, dryRun });
console.log(
  first.actions.length > 0 ? first.actions.map((a) => `  ${a}`).join('\n') : '  no changes',
);
if (first.diff.untouchedChannels.length > 0 || first.diff.untouchedRoles.length > 0) {
  console.log(
    `  left alone: roles [${first.diff.untouchedRoles.join(', ')}], channels [${first.diff.untouchedChannels.join(', ')}]`,
  );
}
if (dryRun) process.exit(0);

for (const department of departments) {
  const name = `${projectId}-dept-${department}`;
  const role = await ensureMentionableRole(rest, guildId, name);
  console.log(`  department ${name}: ${role.created ? 'created' : 'exists'} (${role.id})`);
}

// Idempotency: a second run on the fresh state must change nothing.
const second = await applyGuildPlan(rest, { guildId, botUserId: me.id, plan, dryRun: true });
console.log(
  second.actions.length === 0
    ? 'idempotency: OK (second run: no changes)'
    : `idempotency: FAIL\n${second.actions.map((a) => `  ${a}`).join('\n')}`,
);

const results = verifyMatrix(second.guild, expectedMatrix(projectId, names));
const failed = results.filter((result) => !result.ok);
console.log(`permission matrix: ${results.length - failed.length}/${results.length} OK`);
for (const item of failed) {
  console.log(
    `  FAIL ${item.channel} · ${item.subject} · ${item.permission}: expected ${item.expected}, on server ${item.actual}${item.missing ? ` (missing: ${item.missing})` : ''}`,
  );
}

const botRole = second.guild.roles.find((role) => role.tags?.bot_id === me.id);
// Role order as in Discord (discord.js Role.comparePositions): at equal position the role with
// the smaller id is higher. The API creates new roles at position 1, so ties are normal here.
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
    ? 'hierarchy: OK (bot role is above all product roles)'
    : `hierarchy: FAIL, above the bot: ${above.map((r) => r.name).join(', ')}`,
);

process.exit(failed.length === 0 && second.actions.length === 0 && above.length === 0 ? 0 : 1);
