/**
 * Спайк 1, часть без человека (spec 12, этап 0; D7, D8): бот входит в голосовой канал
 * проекта с DAVE (E2EE), раз в минуту проигрывает короткую фразу и держит соединение
 * заданное время. Журнал: смены состояний соединения и плеера, пинги, переподключения,
 * события speaking/приём от людей (если кто-то зайдёт).
 *   tsx --env-file=../../.env scripts/spike-voice.ts --channel demo-voice --minutes 30 --log <file>
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EndBehaviorType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from '@discordjs/voice';
import { ChannelType, Client, Events, GatewayIntentBits } from 'discord.js';
import prism from 'prism-media';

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
const channelName = arg('--channel') ?? 'demo-voice';
const minutes = Number(arg('--minutes') ?? '30');
const logFile = arg('--log');
const recordDir = arg('--record');
if (recordDir) mkdirSync(recordDir, { recursive: true });
const startedAt = Date.now();

function log(event: string, data: Record<string, unknown> = {}) {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    t: Math.round((Date.now() - startedAt) / 1000),
    event,
    ...data,
  });
  console.log(line);
  if (logFile) appendFileSync(logFile, `${line}\n`);
}

// Короткая фраза через macOS `say` → WAV; ffmpeg из prism-media кодирует в Opus.
const dir = mkdtempSync(join(tmpdir(), 'dis-hive-voice-'));
const clip = join(dir, 'check.wav');
execFileSync('say', ['-o', clip, '--data-format=LEI16@48000', 'dis hive voice check']);

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
const player = createAudioPlayer();
const counters = { plays: 0, playErrors: 0, disconnects: 0, reconnects: 0, speakingEvents: 0 };

player.on('stateChange', (from, to) => {
  if (from.status !== to.status) log('player', { from: from.status, to: to.status });
});
player.on('error', (error) => {
  counters.playErrors += 1;
  log('player_error', { error: String(error) });
});

function watch(connection: VoiceConnection) {
  connection.on('stateChange', async (from, to) => {
    if (from.status === to.status) return;
    log('connection', { from: from.status, to: to.status });
    if (to.status === VoiceConnectionStatus.Disconnected) {
      counters.disconnects += 1;
      try {
        // Обычный путь @discordjs/voice: смена региона/сервера — ждём сигнал переподключения.
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
        counters.reconnects += 1;
      } catch {
        log('reconnect_manual');
        connection.rejoin();
        counters.reconnects += 1;
      }
    }
  });
  connection.on('error', (error) => log('connection_error', { error: String(error) }));
  connection.on('debug', (message) => {
    // Только строки DAVE: остальной debug несёт токены сессии и ключи шифрования.
    if (message.startsWith('[NW] [DAVE]')) log('dave', { message: message.slice(12, 200) });
  });

  // Приём: кто начал говорить — подписка на поток до тишины, считаем пакеты.
  // receiver.subscribe отдаёт уже открытый поток, если он есть: без этого повторный
  // 'start' до тишины вешал второй декодер на тот же поток (дубли записей в спайке).
  const active = new Set<string>();
  connection.receiver.speaking.on('start', (userId) => {
    counters.speakingEvents += 1;
    if (active.has(userId)) return;
    active.add(userId);
    const stream = connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 800 },
    });
    const started = Date.now();
    let packets = 0;
    let bytes = 0;
    stream.on('data', (chunk: Buffer) => {
      packets += 1;
      bytes += chunk.length;
    });
    stream.on('error', (error) => log('receive_error', { userId, error: String(error) }));

    // Opus → PCM s16le 48 кГц стерео: если DAVE не расшифровал, декодер падает или даёт тишину.
    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    const pcm: Buffer[] = [];
    let decodeErrors = 0;
    decoder.on('data', (chunk: Buffer) => pcm.push(chunk));
    decoder.on('error', () => {
      decodeErrors += 1;
    });
    stream.pipe(decoder);
    stream.on('end', () => {
      active.delete(userId);
      const audio = Buffer.concat(pcm);
      const samples = audio.length / 2;
      let sumSquares = 0;
      let peak = 0;
      for (let i = 0; i < samples; i += 1) {
        const value = audio.readInt16LE(i * 2);
        sumSquares += value * value;
        peak = Math.max(peak, Math.abs(value));
      }
      const rms = samples > 0 ? Math.round(Math.sqrt(sumSquares / samples)) : 0;
      let file: string | null = null;
      if (recordDir && audio.length > 0) {
        file = join(recordDir, `${userId}-${started}.wav`);
        writeFileSync(file, Buffer.concat([wavHeader(audio.length), audio]));
      }
      log('received', {
        userId,
        packets,
        bytes,
        seconds: Math.round((audio.length / (48_000 * 4)) * 10) / 10,
        rms,
        peak,
        decodeErrors,
        file,
      });
    });
  });
}

client.once(Events.ClientReady, async (ready) => {
  const guild = await ready.guilds.fetch(guildId);
  const channels = await guild.channels.fetch();
  const channel = channels.find(
    (candidate) => candidate?.type === ChannelType.GuildVoice && candidate.name === channelName,
  );
  if (!channel) {
    log('fatal', { error: `голосовой канал не найден: ${channelName}` });
    process.exit(1);
  }

  const joinStarted = Date.now();
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
    debug: true,
  });
  watch(connection);
  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  } catch (error) {
    log('fatal', { error: `не вошли в Ready за 30 с: ${String(error)}` });
    process.exit(1);
  }
  log('ready', {
    channel: channel.name,
    joinMs: Date.now() - joinStarted,
    dave: connection.state.status === VoiceConnectionStatus.Ready ? daveInfo(connection) : null,
  });
  connection.subscribe(player);

  const tick = () => {
    player.play(createAudioResource(clip));
    counters.plays += 1;
    log('heartbeat', {
      ping: connection.ping,
      status: connection.state.status,
      dave: daveInfo(connection),
      ...counters,
    });
  };
  tick();
  const interval = setInterval(tick, 60_000);

  setTimeout(() => {
    clearInterval(interval);
    log('done', { minutes, ...counters, finalStatus: connection.state.status });
    connection.destroy();
    void client.destroy().then(() => process.exit(0));
  }, minutes * 60_000);
});

/** Что видно о DAVE из состояния соединения (поля внутренние — читаем осторожно). */
function daveInfo(connection: VoiceConnection): Record<string, unknown> | null {
  const state = connection.state as unknown as {
    networking?: {
      state?: { code?: number; dave?: { protocolVersion?: number; session?: unknown } };
    };
  };
  const dave = state.networking?.state?.dave;
  if (!dave) return { present: false };
  return { present: true, protocolVersion: dave.protocolVersion ?? null };
}

function wavHeader(dataLength: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(48_000 * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataLength, 40);
  return header;
}

process.on('unhandledRejection', (error) => log('unhandled', { error: String(error) }));
await client.login(token);
