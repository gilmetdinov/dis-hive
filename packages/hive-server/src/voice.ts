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
  type AudioResource,
  type VoiceConnection,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import prism from 'prism-media';
import type { Language, Messages } from './i18n/index.js';

/**
 * Project voice (MVP, all local on the Hub machine):
 *   Discord (Opus, per speaker) → PCM → end of utterance by silence → Whisper (whisper-server)
 *   → text to the agent; agent answer → Silero (tts-server) → PCM → voice channel.
 * Barge-in: a person speaks while the agent talks: speech stops, the queue is cleared.
 * Load: recognition and synthesis run strictly one at a time (queues), silence isn't recognised.
 */

export interface VoiceOptions {
  sttUrl: string;
  ttsUrl: string;
  /** Pause after which an utterance counts as finished, ms. */
  silenceMs?: number;
  /** How many ms of real speech it takes to barge in on the agent. */
  bargeInMs?: number;
  /** Fade-out length on barge-in, ms. */
  fadeMs?: number;
  /**
   * Current server language: used to recognise speech and pick the voice. Read on every utterance.
   */
  language: () => Language;
  /** Whisper vocabulary: agent names, project, terms — it stops mangling them. */
  vocabulary?: () => string;
  onUtterance: (userId: string, text: string) => void;
  /**
   * Whether to listen to this person: if not, their speech isn't transcribed and can't barge in.
   */
  listens?: (userId: string) => boolean;
  log: (event: string, data?: Record<string, unknown>) => void;
}

/** Voices by language: Russian — Silero v4, English — Silero v3 (en_N). */
const SPEAKERS: Record<Language, string[]> = {
  ru: ['aidar', 'eugene', 'baya', 'kseniya', 'xenia'],
  en: ['en_0', 'en_5', 'en_21', 'en_41', 'en_56', 'en_73', 'en_89', 'en_99'],
};
/** Speech model files by language: shown to people when a model is missing. */
export const TTS_MODEL_FILE: Record<Language, string> = {
  ru: '~/.dis-hive/models/silero_v4_ru.pt',
  en: '~/.dis-hive/models/silero_v3_en.pt',
};

/** Voice of bot announcements (greeting, "agent is offline"). */
export const ANNOUNCER: Record<Language, string> = { ru: 'baya', en: 'en_21' };

/**
 * Frequent Whisper "hallucinations" on noise and silence — in both languages: it hears as it may.
 */
const HALLUCINATION =
  /^(продолжение следует|субтитры|редактор субтитров|спасибо за просмотр|подписывайтесь|до новых встреч|thanks for watching|thank you for watching|subtitles by|please subscribe|see you (?:next time|in the next))/i;

/**
 * Whisper hint (initial prompt): conversation style and vocabulary. Agent names are written both as
 * is and in words (it already knows "level-design" → «левел-дизайн», but not "orch-lead.tl").
 */
export function voiceVocabulary(project: string, agents: string[], m: Messages): string {
  const names = agents.map((a) => a.replace(/\.[a-z0-9-]+$/, '').replace(/-/g, ' '));
  return [
    m.voice.vocabulary.call(project.replace(/-/g, ' ')),
    names.length ? m.voice.vocabulary.agents([...new Set(names)].join(', ')) : '',
    m.voice.vocabulary.terms,
  ]
    .filter(Boolean)
    .join(' ');
}

/** Agent's voice: stable by name (lead and departments sound different). */
export function speakerFor(name: string, language: Language): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const voices = SPEAKERS[language];
  return voices[hash % voices.length] ?? ANNOUNCER[language];
}

/**
 * Which languages tts-server can speak: its `/health` lists languages with a model.
 * An old server lists none: it knows only Russian. No response: `undefined`.
 */
export async function ttsLanguages(ttsUrl: string): Promise<Set<string> | undefined> {
  try {
    const response = await fetch(`${ttsUrl}/health`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return undefined;
    const data = (await response.json()) as { languages?: Record<string, unknown> };
    return new Set(data.languages ? Object.keys(data.languages) : ['ru']);
  } catch {
    return undefined;
  }
}

export function isNoise(text: string): boolean {
  const clean = text.replace(/[\s.,!?…«»"'-]+/g, ' ').trim();
  return clean.length < 2 || HALLUCINATION.test(clean) || /^\[.*\]$/.test(text.trim());
}

/** The tail Whisper appends on silence after a phrase («…Спасибо.», "thank you"). */
const TAIL =
  /(?:^|[.!?…]\s+)(?:спасибо(?: за внимание| за просмотр)?|продолжение следует|субтитры[^.!?]*|thank you(?: for watching)?|thanks for watching|subtitles by[^.!?]*)[.!?…]*\s*$/i;
/** A bare thank-you with no speech around is almost always a noise hallucination. */
const THANKS_ONLY =
  /^(?:спасибо|благодарю)(?: (?:за внимание|большое))?$|^(?:thank you|thanks)(?: (?:so much|very much))?$/i;

/**
 * Utterance text without Whisper hallucinations; empty string: there was no utterance.
 * `voicedSec`: how much real speech (by energy) the recording held.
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

/** Seconds of real speech in PCM (48 kHz stereo): 20 ms frames with RMS above the threshold. */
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

/** PCM s16le 48 kHz stereo → 16 kHz mono (Whisper). */
export function to16kMono(pcm: Buffer): Buffer {
  const frames = Math.floor(pcm.length / 4);
  const out = Buffer.alloc(Math.floor(frames / 3) * 2);
  // Averaging 3 frames of both channels is a simple anti-aliasing filter
  // (bare decimation gives a "ringing" that makes Whisper confuse words).
  for (let i = 0, o = 0; o < out.length; i += 3, o += 2) {
    let sum = 0;
    for (let k = 0; k < 3; k += 1)
      sum += pcm.readInt16LE((i + k) * 4) + pcm.readInt16LE((i + k) * 4 + 2);
    out.writeInt16LE(Math.round(sum / 6), o);
  }
  return out;
}

/** Mono 48 kHz → stereo 48 kHz (Discord player input: StreamType.Raw). */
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

// Queues shared by all rooms: one recognition and one synthesis at a time.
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
  private resource?: AudioResource;
  private fade?: ReturnType<typeof setInterval>;
  private readonly listening = new Set<string>();
  private queue: Array<{ text: string; speaker: string; language: Language }> = [];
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
        ])
          .catch(() => connection.rejoin())
          .catch((error: unknown) =>
            this.options.log('voice_rejoin_error', { error: String(error) }),
          );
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
    this.stopSpeaking(false);
    this.connection?.destroy();
    delete this.connection;
    this.options.log('voice_leave', { channel: this.channel.name });
  }

  get speaking(): boolean {
    return this.playing || this.queue.length > 0;
  }

  /** Speak the text (queued). */
  say(text: string, speaker: string, language: Language): void {
    this.queue.push({ text, speaker, language });
    if (!this.playing) void this.next();
  }

  /** Barged in: fade out the speech (~200 ms, no click in the ear) and clear the queue. */
  stopSpeaking(smooth = true): void {
    this.generation += 1;
    this.queue = [];
    const volume = this.resource?.volume;
    if (!this.playing || this.fade) return;
    if (!smooth || !volume) {
      this.player.stop(true);
      this.playing = false;
      return;
    }
    const start = volume.volume;
    let step = 0;
    const steps = this.options.fadeMs ? Math.max(1, Math.round(this.options.fadeMs / 20)) : 10;
    this.fade = setInterval(() => {
      step += 1;
      // Cosine curve: volume drops softly, without steps.
      volume.setVolume(start * Math.cos(((Math.min(step, steps) / steps) * Math.PI) / 2) ** 2);
      if (step >= steps) {
        clearInterval(this.fade);
        delete this.fade;
        this.player.stop(true);
        this.playing = false;
      }
    }, 20);
  }

  private async next(): Promise<void> {
    const item = this.queue.shift();
    if (!item || !this.connection) return;
    this.playing = true;
    const generation = this.generation;
    try {
      const pcm = await serial('tts', () => this.synth(item.text, item.speaker, item.language));
      if (generation !== this.generation) return;
      this.resource = createAudioResource(Readable.from([monoToStereo(pcm)]), {
        inputType: StreamType.Raw,
        inlineVolume: true,
      });
      this.player.play(this.resource);
    } catch (error) {
      this.playing = false;
      this.options.log('voice_tts_error', { error: String(error) });
      void this.next();
    }
  }

  private async synth(text: string, speaker: string, language: Language): Promise<Buffer> {
    const response = await fetch(`${this.options.ttsUrl}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, speaker, lang: language }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`tts ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  private onSpeaking(userId: string): void {
    const connection = this.connection;
    if (!connection || this.listening.has(userId)) return;
    if (userId === this.channel.client.user.id) return;
    if (this.options.listens && !this.options.listens(userId)) return;
    this.listening.add(userId);
    const stream = connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: this.options.silenceMs ?? 800 },
    });
    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];
    // Barge-in: the agent goes quiet only once the person has made ~0.4 s of real speech
    // (breath, clicks and the bot's own echo raise the "speaking" signal but contain no speech).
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
    form.append('language', this.options.language());
    form.append('temperature', '0');
    const vocabulary = this.options.vocabulary?.();
    if (vocabulary) form.append('prompt', vocabulary.slice(0, 600));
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
