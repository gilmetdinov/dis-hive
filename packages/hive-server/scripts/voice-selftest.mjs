/* global process, console, setTimeout */
// Самопроверка голоса: бот входит в <project>-voice, озвучивает фразу (Silero), выходит.
// node --env-file=.env scripts/voice-selftest.mjs demo-game
import { ChannelType, Client, Events, GatewayIntentBits } from 'discord.js';
import { VoiceRoom } from '../dist/voice.js';

const project = process.argv[2] ?? 'demo-game';
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
const log = (event, data) => console.log(JSON.stringify({ event, ...data }));
client.once(Events.ClientReady, async () => {
  const guild = await client.guilds.fetch(process.env.DISCORD_SERVER_ID);
  const channel = (await guild.channels.fetch()).find(
    (c) => c?.type === ChannelType.GuildVoice && c.name === `${project}-voice`,
  );
  const room = new VoiceRoom(channel, {
    sttUrl: 'http://127.0.0.1:8791',
    ttsUrl: 'http://127.0.0.1:8792',
    onUtterance: () => undefined,
    log,
  });
  const started = Date.now();
  await room.join();
  log('joined', { ms: Date.now() - started });
  room.say('Проверка голоса дис хайв. Если вы это слышите, синтез речи работает.', 'aidar');
  const t = Date.now();
  while (!room.speaking && Date.now() - t < 3000) await new Promise((r) => setTimeout(r, 50));
  while (room.speaking && Date.now() - t < 30000) await new Promise((r) => setTimeout(r, 100));
  log('spoke', { ms: Date.now() - t });
  room.leave();
  await client.destroy();
  process.exit(0);
});
await client.login(process.env.DISCORD_TOKEN);
