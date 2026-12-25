import { describe, expect, it } from 'vitest';
import { TrafficMeter, classifyRequest } from '../src/traffic';

describe('which Discord requests count as messages', () => {
  it('send, edit, delete in a channel', () => {
    expect(classifyRequest('POST', '/channels/111/messages')).toEqual({
      op: 'sent',
      channel: '111',
    });
    expect(classifyRequest('PATCH', '/channels/111/messages/222')).toEqual({
      op: 'edited',
      channel: '111',
    });
    expect(classifyRequest('DELETE', '/channels/111/messages/222')).toEqual({
      op: 'deleted',
      channel: '111',
    });
  });

  it('webhooks (agent chat): no channel', () => {
    expect(classifyRequest('POST', '/webhooks/1/tok')).toEqual({ op: 'sent' });
    expect(classifyRequest('PATCH', '/webhooks/1/tok/messages/2')).toEqual({ op: 'edited' });
  });

  it('everything else is not counted', () => {
    expect(classifyRequest('GET', '/channels/111/messages')).toBeUndefined();
    expect(classifyRequest('PUT', '/channels/111/pins/222')).toBeUndefined();
    expect(classifyRequest('POST', '/channels/111/messages/222/threads')).toBeUndefined();
    expect(classifyRequest('PUT', '/channels/111/messages/222/reactions/x/@me')).toBeUndefined();
  });
});

describe('per-minute counter', () => {
  const kindOf = (channel?: string) =>
    channel === '10' ? 'board' : channel === '20' ? 'cards' : channel === '30' ? 'limits' : 'other';

  it('counts by kind and is zeroed after a flush', () => {
    const meter = new TrafficMeter(kindOf);
    meter.record('POST', '/channels/20/messages');
    meter.record('PATCH', '/channels/10/messages/1');
    meter.record('PATCH', '/channels/10/messages/1');
    meter.record('DELETE', '/channels/30/messages/9');
    meter.record('POST', '/webhooks/1/t');
    meter.record('GET', '/gateway');
    expect(meter.drain()).toEqual({
      total: 5,
      board: { sent: 0, edited: 2, deleted: 0 },
      cards: { sent: 1, edited: 0, deleted: 0 },
      limits: { sent: 0, edited: 0, deleted: 1 },
      other: { sent: 1, edited: 0, deleted: 0 },
    });
    expect(meter.drain()).toBeUndefined();
  });
});
