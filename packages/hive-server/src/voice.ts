import { Readable } from 'node:stream';
import {
  AudioPlayerStatus,
  EndBehaviorType,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import prism from 'prism-media';

/**
 * Голос проекта (MVP, всё локально на машине Hub):
 *   Discord (Opus, по говорящему) → PCM → конец реплики по тишине → Whisper (whisper-server)
 *   → текст агенту; ответ агента → Silero (tts-server) → PCM → голосовой канал.
 * Перебивание: человек заговорил, пока агент говорит, — озвучка обрывается, очередь сбрасывается.
 * Нагрузка: распознавание и синтез идут строго по одному (очереди), тишина не распознаётся.
 */

export interface VoiceOptions {
  sttUrl: string;
  ttsUrl: string;
  /** Пауза, после которой реплика считается законченной, мс. */
  silenceMs?: number;
  /** Сколько мс настоящей речи нужно, чтобы перебить агента. */
  bargeInMs?: number;
  onUtterance: (userId: string, text: string) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
}

const SPEAKERS = ['aidar', 'eugene', 'baya', 'kseniya', 'xenia'];
/** Частые «галлюцинации» Whisper на шуме и тишине. */
const HALLUCINATION =
  /^(продолжение следует|субтитры|редактор субтитров|спасибо за просмотр|подписывайтесь|до новых встреч)/i;

/** Голос агента: стабильный по имени (лид и отделы звучат по-разному). */
export function speakerFor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return SPEAKERS[hash % SPEAKERS.length] ?? 'aidar';
}

export function isNoise(text: string): boolean {
  const clean = text.replace(/[\s.,!?…«»"'-]+/g, ' ').trim();
  return clean.length < 2 || HALLUCINATION.test(clean) || /^\[.*\]$/.test(text.trim());
}

/** Хвост, который Whisper дописывает на тишине после фразы («…Спасибо.»). */
const TAIL =
  /(?:^|[.!?…]\s+)(?:спасибо(?: за внимание| за просмотр)?|продолжение следует|субтитры[^.!?]*)[.!?…]*\s*$/i;
/** Чистая благодарность без речи вокруг — почти всегда галлюцинация на шуме. */
const THANKS_ONLY = /^(?:спасибо|благодарю)(?: (?:за внимание|большое))?$/i;

/**
 * Текст реплики без галлюцинаций Whisper; пустая строка — реплики не было.
 * `voicedSec` — сколько в записи было реальной речи по энергии.
 */
export function cleanTranscript(text: string, voicedSec: number): string {
  let out = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 2; i += 1) {
    const cut = out
      .replace(TAIL, (match) => (/^[.!?…]/.test(match) ? (match[0] ?? '') : ''))
      .trim();
    if (cut === out || cut.length === 0) break;
    out = cut;
  }
  const bare = out.replace(/[\s.,!?…«»"'-]+/g, ' ').trim();
  if (THANKS_ONLY.test(bare) && voicedSec < 0.8) return '';
  return isNoise(out) ? '' : out;
}

/** Сколько секунд в PCM (48 кГц стерео) настоящей речи: кадры 20 мс с RMS выше порога. */
export function voicedSeconds(pcm: Buffer, threshold = 700): number {
  const frame = 960 * 4;
  let voiced = 0;
  for (let start = 0; start + frame <= pcm.length; start += frame) {
    let sum = 0;
    for (let i = start; i < start + frame; i += 8) {
      const v = pcm.readInt16LE(i);
      sum += v * v;
    }
    if (Math.sqrt(sum / (frame / 8)) > threshold) voiced += 1;
  }
  return voiced * 0.02;
}

/** PCM s16le 48 кГц стерео → 16 кГц моно (Whisper). */
export function to16kMono(pcm: Buffer): Buffer {
  const frames = Math.floor(pcm.length / 4);
  const out = Buffer.alloc(Math.floor(frames / 3) * 2);
  for (let i = 0, o = 0; o < out.length; i += 3, o += 2) {
    const left = pcm.readInt16LE(i * 4);
    const right = pcm.readInt16LE(i * 4 + 2);
    out.writeInt16LE((left + right) >> 1, o);
  }
  return out;
}

/** Моно 48 кГц → стерео 48 кГц (вход плеера Discord: StreamType.Raw). */
export function monoToStereo(pcm: Buffer): Buffer {
  const samples = Math.floor(pcm.length / 2);
  const out = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i += 1) {
    const value = pcm.readInt16LE(i * 2);
    out.writeInt16LE(value, i * 4);
    out.writeInt16LE(value, i * 4 + 2);
  }
  return out;
}

export function wav(pcm: Buffer, rate: number, channels: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Общие для всех комнат очереди: одно распознавание и один синтез за раз.
let sttChain: Promise<unknown> = Promise.resolve();
let ttsChain: Promise<unknown> = Promise.resolve();
function serial<T>(which: 'stt' | 'tts', job: () => Promise<T>): Promise<T> {
  const run = (which === 'stt' ? sttChain : ttsChain).then(job, job);
  if (which === 'stt') sttChain = run.catch(() => undefined);
  else ttsChain = run.catch(() => undefined);
  return run;
}

export class VoiceRoom {
  private connection?: VoiceConnection;
  private readonly player: AudioPlayer = createAudioPlayer();
  private readonly listening = new Set<string>();
  private queue: Array<{ text: string; speaker: string }> = [];
  private generation = 0;
  private playing = false;

  constructor(
    readonly channel: VoiceBasedChannel,
    private readonly options: VoiceOptions,
  ) {
    this.player.on('error', (error) => options.log('voice_player_error', { error: String(error) }));
    this.player.on(AudioPlayerStatus.Idle, () => {
      this.playing = false;
      void this.next();
    });
  }

  async join(): Promise<void> {
    const connection = joinVoiceChannel({
      channelId: this.channel.id,
      guildId: this.channel.guild.id,
      adapterCreator: this.channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    this.connection = connection;
    connection.on('stateChange', (from, to) => {
      if (to.status === VoiceConnectionStatus.Disconnected) {
        void Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]).catch(() => connection.rejoin());
      }
      if (from.status !== to.status)
        this.options.log('voice_state', { from: from.status, to: to.status });
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
    connection.subscribe(this.player);
    connection.receiver.speaking.on('start', (userId) => this.onSpeaking(userId));
    this.options.log('voice_join', { channel: this.channel.name });
  }

  leave(): void {
    this.stopSpeaking();
    this.connection?.destroy();
    delete this.connection;
    this.options.log('voice_leave', { channel: this.channel.name });
  }

  get speaking(): boolean {
    return this.playing || this.queue.length > 0;
  }

  /** Озвучить текст (в очередь). */
  say(text: string, speaker: string): void {
    this.queue.push({ text, speaker });
    if (!this.playing) void this.next();
  }

  /** Перебили: оборвать озвучку и всё, что ждало. */
  stopSpeaking(): void {
    this.generation += 1;
    this.queue = [];
    if (this.playing) this.player.stop(true);
    this.playing = false;
  }

  private async next(): Promise<void> {
    const item = this.queue.shift();
    if (!item || !this.connection) return;
    this.playing = true;
    const generation = this.generation;
    try {
      const pcm = await serial('tts', () => this.synth(item.text, item.speaker));
      if (generation !== this.generation) return;
      this.player.play(
        createAudioResource(Readable.from([monoToStereo(pcm)]), { inputType: StreamType.Raw }),
      );
    } catch (error) {
      this.playing = false;
      this.options.log('voice_tts_error', { error: String(error) });
      void this.next();
    }
  }

  private async synth(text: string, speaker: string): Promise<Buffer> {
    const response = await fetch(`${this.options.ttsUrl}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, speaker }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`tts ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  private onSpeaking(userId: string): void {
    const connection = this.connection;
    if (!connection || this.listening.has(userId)) return;
    if (userId === this.channel.client.user.id) return;
    this.listening.add(userId);
    const stream = connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: this.options.silenceMs ?? 800 },
    });
    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];
    // Перебивание: агент замолкает, только когда человек набрал ~0.4 с настоящей речи
    // (дыхание, щелчки и эхо самого бота сигнал «говорит» дают, а речи в них нет).
    let voicedMs = 0;
    let bargedIn = false;
    decoder.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (bargedIn || !this.speaking) return;
      voicedMs += voicedSeconds(chunk) * 1000;
      if (voicedMs >= (this.options.bargeInMs ?? 400)) {
        bargedIn = true;
        this.stopSpeaking();
        this.options.log('voice_barge_in', { userId, voicedMs: Math.round(voicedMs) });
      }
    });
    decoder.on('error', () => undefined);
    stream.on('error', () => undefined);
    stream.pipe(decoder);
    stream.on('end', () => {
      this.listening.delete(userId);
      const pcm = Buffer.concat(chunks);
      const seconds = pcm.length / (48_000 * 4);
      const voiced = voicedSeconds(pcm);
      if (seconds < 0.5 || voiced < 0.3) {
        this.options.log('voice_skip', { userId, seconds: round(seconds), voiced: round(voiced) });
        return;
      }
      void serial('stt', () => this.transcribe(pcm))
        .then((raw) => {
          const text = cleanTranscript(raw, voiced);
          this.options.log('voice_heard', {
            userId,
            seconds: round(seconds),
            voiced: round(voiced),
            chars: text.length,
            dropped: raw.length - text.length,
          });
          if (text) this.options.onUtterance(userId, text);
        })
        .catch((error: unknown) => this.options.log('voice_stt_error', { error: String(error) }));
    });
  }

  private async transcribe(pcm: Buffer): Promise<string> {
    const form = new FormData();
    form.append(
      'file',
      new Blob([wav(to16kMono(pcm), 16_000, 1)], { type: 'audio/wav' }),
      'speech.wav',
    );
    form.append('response_format', 'json');
    form.append('language', 'ru');
    form.append('temperature', '0');
    const response = await fetch(`${this.options.sttUrl}/inference`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`stt ${response.status}`);
    const data = (await response.json()) as { text?: string };
    return (data.text ?? '').replace(/\s+/g, ' ').trim();
  }
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
