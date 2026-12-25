import { describe, expect, it } from 'vitest';
import { HubUrlError, checkHubUrl, hubUrlProblem } from '../src/hub-url';

describe('Hub address', () => {
  it('wss:// is accepted for any address', () => {
    expect(checkHubUrl('wss://abc.trycloudflare.com')).toBe('wss://abc.trycloudflare.com');
    expect(checkHubUrl('wss://hive.example.com:8443/ws')).toBe('wss://hive.example.com:8443/ws');
  });

  it('ws://: only localhost, 127.0.0.1 and [::1]', () => {
    for (const url of ['ws://localhost:8790', 'ws://127.0.0.1:8790', 'ws://[::1]:8790'])
      expect(checkHubUrl(url)).toBe(url);
  });

  it('ws:// to a foreign address: a clear error', () => {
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

  it('neither ws nor an address: error', () => {
    expect(() => checkHubUrl('https://hive.example.com')).toThrow(/must start with wss/);
    expect(() => checkHubUrl('hive.example.com')).toThrow(/not a valid Hub address/);
    expect(hubUrlProblem('wss://ok.example.com')).toBeUndefined();
  });
});
