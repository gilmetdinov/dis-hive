import { describe, expect, it, vi } from 'vitest';
import { messages } from '../src/i18n';
import {
  cleanTranscript,
  voiceVocabulary,
  isNoise,
  monoToStereo,
  voicedSeconds,
  ANNOUNCER,
  speakerFor,
  ttsLanguages,
  to16kMono,
  wav,
} from '../src/voice';

describe('voice', () => {
  it('an agent voice is stable and from the Silero set', () => {
    expect(speakerFor('lead', 'ru')).toBe(speakerFor('lead', 'ru'));
    expect(['aidar', 'eugene', 'baya', 'kseniya', 'xenia']).toContain(
      speakerFor('level-design', 'ru'),
    );
  });

  it('an English voice comes from the English ones; a Russian one never reads English', () => {
    for (const name of ['lead', 'level-design', 'combat-2', 'ui']) {
      expect(speakerFor(name, 'en')).toMatch(/^en_\d+$/);
      expect(speakerFor(name, 'ru')).not.toMatch(/^en_/);
    }
    expect(ANNOUNCER.en).toMatch(/^en_\d+$/);
  });

  it('which languages the server speaks: new one by list, old one only Russian, silent: unknown', async () => {
    const reply = (body: unknown, ok = true) =>
      vi.fn().mockResolvedValue({ ok, json: () => Promise.resolve(body) });
    vi.stubGlobal('fetch', reply({ ok: true, languages: { ru: 'x.pt', en: 'y.pt' } }));
    expect([...((await ttsLanguages('http://tts')) ?? [])].sort()).toEqual(['en', 'ru']);
    vi.stubGlobal('fetch', reply({ ok: true, languages: { ru: 'x.pt' } }));
    expect([...((await ttsLanguages('http://tts')) ?? [])]).toEqual(['ru']);
    vi.stubGlobal('fetch', reply({ ok: true }));
    expect([...((await ttsLanguages('http://tts')) ?? [])]).toEqual(['ru']);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    expect(await ttsLanguages('http://tts')).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('Whisper noise and hallucinations are filtered out', () => {
    expect(isNoise(' ')).toBe(true);
    expect(isNoise('Продолжение следует...')).toBe(true);
    expect(isNoise('[музыка]')).toBe(true);
    expect(isNoise('заведи отдел графики')).toBe(false);
    expect(isNoise('Thanks for watching!')).toBe(true);
    expect(isNoise('start a graphics department')).toBe(false);
  });

  it('48 kHz stereo → 16 kHz mono and back to stereo', () => {
    const stereo = Buffer.alloc(48 * 4 * 3);
    for (let i = 0; i < stereo.length / 4; i += 1) {
      stereo.writeInt16LE(1000, i * 4);
      stereo.writeInt16LE(3000, i * 4 + 2);
    }
    const mono = to16kMono(stereo);
    expect(mono.length).toBe(48 * 2);
    expect(mono.readInt16LE(0)).toBe(2000);
    expect(monoToStereo(mono).length).toBe(mono.length * 2);
  });

  it('WAV header', () => {
    const file = wav(Buffer.alloc(320), 16_000, 1);
    expect(file.subarray(0, 4).toString()).toBe('RIFF');
    expect(file.readUInt32LE(24)).toBe(16_000);
    expect(file.length).toBe(364);
  });
});

describe('hallucinations and energy', () => {
  it('cuts "Спасибо." from the tail of a real phrase', () => {
    expect(cleanTranscript('Заведи отдел графики. Спасибо.', 2)).toBe('Заведи отдел графики.');
    expect(cleanTranscript('Как дела у левел-дизайна? Спасибо за внимание!', 2)).toBe(
      'Как дела у левел-дизайна?',
    );
    expect(cleanTranscript('Скажи спасибо команде', 2)).toBe('Скажи спасибо команде');
  });

  it('a lone "спасибо" without speech is noise, with speech it is an utterance', () => {
    expect(cleanTranscript('Спасибо.', 0.4)).toBe('');
    expect(cleanTranscript('Спасибо!', 1.2)).toBe('Спасибо!');
  });

  it('silence is not speech, a loud signal is', () => {
    const quiet = Buffer.alloc(48_000 * 4);
    expect(voicedSeconds(quiet)).toBe(0);
    const loud = Buffer.alloc(48_000 * 4);
    for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(i % 4 === 0 ? 4000 : -4000, i);
    expect(voicedSeconds(loud)).toBeCloseTo(1, 1);
  });
});

describe('Whisper vocabulary', () => {
  it('agent names without the rig suffix, space-separated', () => {
    const agents = ['lead', 'level-design', 'orch-lead.tl'];
    for (const language of ['ru', 'en'] as const) {
      const v = voiceVocabulary('demo-game', agents, messages(language));
      expect(v).toContain('demo game');
      expect(v).toContain('level design');
      expect(v).toContain('orch lead');
    }
    expect(voiceVocabulary('p', agents, messages('en'))).not.toMatch(/[А-Яа-яЁё]/);
    expect(voiceVocabulary('p', agents, messages('ru'))).toMatch(/[А-Яа-яЁё]/);
  });
});
