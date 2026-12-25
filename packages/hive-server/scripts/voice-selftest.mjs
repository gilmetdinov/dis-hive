/* global process, console, setTimeout */
// Voice self-check: the bot joins the project voice channel («голос» or voice), says a phrase
// (Silero) and leaves.
// node --env-file=.env scripts/voice-selftest.mjs demo-game [ru|en]
import { ChannelType, Client, Events, GatewayIntentBits } from 'discord.js';
import { VoiceRoom } from '../dist/voice.js';

const project = process.argv[2] ?? 'demo-game';
const language = process.argv[3] === 'en' ? 'en' : 'ru';
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
const log = (event, data) => console.log(JSON.stringify({ event, ...data }));
client.once(Events.ClientReady, async () => {
  const guild = await client.guilds.fetch(process.env.DISCORD_SERVER_ID);
  const all = await guild.channels.fetch();
  const category = all.find((c) => c?.type === ChannelType.GuildCategory && c.name === project);
  const channel = all.find(
    (c) =>
      c?.type === ChannelType.GuildVoice &&
      c.parentId === category?.id &&
      ['голос', 'voice'].includes(c.name),
  );
  const room = new VoiceRoom(channel, {
    sttUrl: 'http://127.0.0.1:8791',
    ttsUrl: 'http://127.0.0.1:8792',
    language: () => language,
    onUtterance: () => undefined,
    log,
  });
  const started = Date.now();
  await room.join();
  log('joined', { ms: Date.now() - started });
  const phrase =
    language === 'en'
      ? 'Dis hive voice check. If you can hear this, speech synthesis works.'
      : 'Проверка голоса дис хайв. Если вы это слышите, синтез речи работает.';
  room.say(phrase, language === 'en' ? 'en_21' : 'aidar', language);
  const t = Date.now();
  while (!room.speaking && Date.now() - t < 3000) await new Promise((r) => setTimeout(r, 50));
  while (room.speaking && Date.now() - t < 30000) await new Promise((r) => setTimeout(r, 100));
  log('spoke', { ms: Date.now() - t });
  room.leave();
  await client.destroy();
  process.exit(0);
});
await client.login(process.env.DISCORD_TOKEN);
