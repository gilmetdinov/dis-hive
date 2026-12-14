/**
 * Спайк 2, живая часть (spec 12, этап 0; D6, D9, D15). Бот слушает каналы проекта:
 * - каждое сообщение человека пишет в журнал: длина текста, упоминания ролей и людей
 *   (видно, что приходит с MESSAGE_CONTENT и без него — флаг --no-content);
 * - на упоминание роли-департамента отвечает через вебхук под её именем в треде;
 * - публикует кнопку «Стоп проекта» и логирует нажатие (без реального стопа).
 *   tsx --env-file=.env packages/discord/scripts/spike-listen.ts --project demo --log <file>
 */
import { appendFileSync } from 'node:fs';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  MessageReferenceType,
  SlashCommandBuilder,
  type TextChannel,
  type Webhook,
} from 'discord.js';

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
const logFile = arg('--log');
const withContent = !process.argv.includes('--no-content');
const minutes = Number(arg('--minutes') ?? '15');

function log(event: string, data: Record<string, unknown>) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...data });
  console.log(line);
  if (logFile) appendFileSync(logFile, `${line}\n`);
}

const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages];
if (withContent) intents.push(GatewayIntentBits.MessageContent);
const client = new Client({ intents });

const webhooks = new Map<string, Webhook>();
async function webhookFor(channel: TextChannel): Promise<Webhook> {
  const cached = webhooks.get(channel.id);
  if (cached) return cached;
  const existing = (await channel.fetchWebhooks()).find(
    (hook) => hook.owner?.id === client.user?.id && hook.name === 'dis-hive',
  );
  const hook = existing ?? (await channel.createWebhook({ name: 'dis-hive' }));
  webhooks.set(channel.id, hook);
  return hook;
}

client.once(Events.ClientReady, async (ready) => {
  const guild = await ready.guilds.fetch(guildId);
  const channels = await guild.channels.fetch();
  const work = channels.find(
    (channel) => channel?.type === ChannelType.GuildText && channel.name === `${projectId}-work`,
  ) as TextChannel | undefined;
  log('ready', { bot: ready.user.tag, withContent, work: work?.id ?? null });

  // /stop scope:project|all — детерминированный стоп (9.2), регистрируется на сервер.
  const stop = new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Аварийный стоп (спайк: ничего не останавливает)')
    .addStringOption((option) =>
      option
        .setName('scope')
        .setDescription('Что останавливать')
        .setRequired(true)
        .addChoices({ name: 'проект', value: 'project' }, { name: 'всё', value: 'all' }),
    );
  await guild.commands.set([stop.toJSON()]);
  log('commands', { registered: ['stop'] });
  if (!work) return;

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`stop:project:${projectId}`)
      .setLabel(`Стоп проекта ${projectId}`)
      .setStyle(ButtonStyle.Danger),
  );
  await work.send({
    content: `Спайк 2: упомяните роль департамента (например <@&…> ${projectId}-dept-backend) — ответ придёт в треде от её имени. Кнопка ниже — проверка стопа (ничего не останавливает).`,
    components: [row],
    allowedMentions: { parse: [] },
  });
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || message.webhookId) return;
  if (message.guildId !== guildId) return;
  const channel = message.channel;
  const channelName = 'name' in channel ? channel.name : null;

  const roleMentions = [...message.mentions.roles.values()].map((role) => role.name);
  log('message', {
    channel: channelName,
    inThread: channel.isThread(),
    contentLength: message.content.length,
    contentEmpty: message.content.length === 0,
    roleMentions,
    userMentions: message.mentions.users.size,
    botMentioned: client.user ? message.mentions.users.has(client.user.id) : false,
    everyone: message.mentions.everyone,
    reference: message.reference
      ? {
          type: message.reference.type === MessageReferenceType.Forward ? 'forward' : 'reply',
          toWebhook: await referencedIsWebhook(message),
          snapshots: message.messageSnapshots.size,
          snapshotContentLength: [...message.messageSnapshots.values()][0]?.content.length ?? null,
          snapshotRoleMentions:
            [...message.messageSnapshots.values()][0]?.mentions.roles.size ?? null,
        }
      : null,
    repliedUser: message.mentions.repliedUser?.id ?? null,
  });

  const department = roleMentions.find((name) => name.startsWith(`${projectId}-dept-`));
  if (!department || channel.type !== ChannelType.GuildText) return;

  try {
    const thread =
      message.thread ??
      (await message.startThread({ name: `${department} · ${message.id.slice(-4)}` }));
    const hook = await webhookFor(channel);
    await hook.send({
      threadId: thread.id,
      username: department.replace(`${projectId}-dept-`, ''),
      content: `Принято (спайк): ответ роли **${department}** в треде. Текст вопроса ${
        message.content ? `виден (${message.content.length} симв.)` : 'НЕ виден'
      }.`,
      allowedMentions: { parse: [] },
    });
    log('webhook_reply', { department, thread: thread.id });
  } catch (error) {
    log('webhook_error', { department, error: String(error) });
  }
});

async function referencedIsWebhook(message: import('discord.js').Message): Promise<boolean | null> {
  if (!message.reference?.messageId || message.reference.type === MessageReferenceType.Forward) {
    return null;
  }
  try {
    const referenced = await message.fetchReference();
    return referenced.webhookId !== null;
  } catch {
    return null;
  }
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isChatInputCommand() && interaction.commandName === 'stop') {
    const scope = interaction.options.getString('scope', true);
    const channelName =
      interaction.channel && 'name' in interaction.channel ? interaction.channel.name : null;
    log('slash', {
      command: 'stop',
      scope,
      channel: channelName,
      isOwner: interaction.guild?.ownerId === interaction.user.id,
    });
    await interaction.reply({
      content: `/stop ${scope} принят в #${channelName ?? '?'} (спайк: ничего не остановлено).`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!interaction.isButton()) return;
  const roles =
    interaction.member && 'cache' in interaction.member.roles
      ? [...interaction.member.roles.cache.values()].map((role) => role.name)
      : [];
  const isOwner = interaction.guild?.ownerId === interaction.user.id;
  const allowed =
    isOwner || roles.includes('hive-owner') || roles.includes(`${projectId}-operator-text`);
  log('button', { customId: interaction.customId, roles, isOwner, allowed });
  await interaction.reply({
    content: allowed
      ? `Стоп ${interaction.customId} принят (спайк: ничего не остановлено).`
      : 'Нет права на стоп этого проекта.',
    flags: MessageFlags.Ephemeral,
  });
});

setTimeout(() => {
  log('timeout', { minutes });
  void client.destroy().then(() => process.exit(0));
}, minutes * 60_000);

await client.login(token);
