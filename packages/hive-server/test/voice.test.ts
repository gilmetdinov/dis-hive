import { describe, expect, it } from 'vitest';
import { isNoise, monoToStereo, speakerFor, to16kMono, wav } from '../src/voice';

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
