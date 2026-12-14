import { describe, expect, it } from 'vitest';
import {
  cleanTranscript,
  voiceVocabulary,
  isNoise,
  monoToStereo,
  voicedSeconds,
  speakerFor,
  to16kMono,
  wav,
} from '../src/voice';

describe('голос', () => {
  it('голос агента стабилен и из набора Silero', () => {
    expect(speakerFor('lead')).toBe(speakerFor('lead'));
    expect(['aidar', 'eugene', 'baya', 'kseniya', 'xenia']).toContain(speakerFor('level-design'));
  });

  it('шум и галлюцинации Whisper отсекаются', () => {
    expect(isNoise(' ')).toBe(true);
    expect(isNoise('Продолжение следует...')).toBe(true);
    expect(isNoise('[музыка]')).toBe(true);
    expect(isNoise('заведи отдел графики')).toBe(false);
  });

  it('48 кГц стерео → 16 кГц моно и обратно в стерео', () => {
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

  it('WAV-заголовок', () => {
    const file = wav(Buffer.alloc(320), 16_000, 1);
    expect(file.subarray(0, 4).toString()).toBe('RIFF');
    expect(file.readUInt32LE(24)).toBe(16_000);
    expect(file.length).toBe(364);
  });
});

describe('галлюцинации и энергия', () => {
  it('срезает «Спасибо.» в хвосте реальной фразы', () => {
    expect(cleanTranscript('Заведи отдел графики. Спасибо.', 2)).toBe('Заведи отдел графики.');
    expect(cleanTranscript('Как дела у левел-дизайна? Спасибо за внимание!', 2)).toBe(
      'Как дела у левел-дизайна?',
    );
    expect(cleanTranscript('Скажи спасибо команде', 2)).toBe('Скажи спасибо команде');
  });

  it('одиночное «спасибо» без речи — шум, с речью — реплика', () => {
    expect(cleanTranscript('Спасибо.', 0.4)).toBe('');
    expect(cleanTranscript('Спасибо!', 1.2)).toBe('Спасибо!');
  });

  it('тишина без речи, громкий сигнал — речь', () => {
    const quiet = Buffer.alloc(48_000 * 4);
    expect(voicedSeconds(quiet)).toBe(0);
    const loud = Buffer.alloc(48_000 * 4);
    for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(i % 4 === 0 ? 4000 : -4000, i);
    expect(voicedSeconds(loud)).toBeCloseTo(1, 1);
  });
});

describe('словарь Whisper', () => {
  it('имена агентов без суффикса рига, через пробел', () => {
    const v = voiceVocabulary('demo-game', ['lead', 'level-design', 'orch-lead.tl']);
    expect(v).toContain('demo game');
    expect(v).toContain('level design');
    expect(v).toContain('orch lead');
  });
});
