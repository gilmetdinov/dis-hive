import { describe, expect, it } from 'vitest';
import { HubUrlError, checkHubUrl, hubUrlProblem } from '../src/hub-url';

describe('адрес Hub', () => {
  it('wss:// принимается для любого адреса', () => {
    expect(checkHubUrl('wss://abc.trycloudflare.com')).toBe('wss://abc.trycloudflare.com');
    expect(checkHubUrl('wss://hive.example.com:8443/ws')).toBe('wss://hive.example.com:8443/ws');
  });

  it('ws:// — только localhost, 127.0.0.1 и [::1]', () => {
    for (const url of ['ws://localhost:8790', 'ws://127.0.0.1:8790', 'ws://[::1]:8790'])
      expect(checkHubUrl(url)).toBe(url);
  });

  it('ws:// на чужой адрес — понятная ошибка', () => {
    for (const url of [
      'ws://hive.example.com',
      'ws://10.0.0.5:8790',
      'ws://127.0.0.2:8790',
      'ws://localhost.evil.com',
      'ws://127.0.0.1.evil.com:8790',
      'ws://127.0.0.1@evil.com',
    ]) {
      expect(() => checkHubUrl(url), url).toThrow(HubUrlError);
    }
    expect(hubUrlProblem('ws://hive.example.com')).toMatch(/clear text.*wss:\/\//s);
  });

  it('не ws и не адрес — ошибка', () => {
    expect(() => checkHubUrl('https://hive.example.com')).toThrow(/must start with wss/);
    expect(() => checkHubUrl('hive.example.com')).toThrow(/not a valid Hub address/);
    expect(hubUrlProblem('wss://ok.example.com')).toBeUndefined();
  });
});
