import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECT, startHarness, type Harness } from './support/hub-harness';

/**
 * Защита сокета Hub от посторонних на настоящем WebSocket: пределы до входа и после, блокировка
 * адресов с неудачными входами (адрес за туннелем — из CF-Connecting-IP), изоляция клиентов друг от друга.
 */

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

const wait = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 15 });

interface Raw {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  closed?: { code: number; reason: string };
  errors: string[];
  refused?: number;
}

/** Сырое подключение без hello: для проверки поведения до входа. */
function raw(headers: Record<string, string> = {}): Promise<Raw> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers });
    const conn: Raw = { ws, messages: [], errors: [] };
    ws.on('message', (data) => conn.messages.push(JSON.parse(data.toString())));
    ws.on('close', (code, reason) => (conn.closed = { code, reason: reason.toString() }));
    ws.on('error', (error) => conn.errors.push(error.message));
    ws.on('unexpected-response', (_req, res) => {
      conn.refused = res.statusCode;
      conn.closed = { code: -1, reason: `http ${res.statusCode}` };
      resolve(conn);
    });
    ws.on('open', () => resolve(conn));
    ws.on('error', () => setTimeout(() => resolve(conn), 20));
  });
}

const hello = (token: string) => ({
  t: 'hello',
  v: 1,
  token,
  agents: [{ name: 'lead', harness: 'claude' }],
});

describe('до входа', () => {
  it('сообщение крупнее предела закрывает соединение, Hub и другие клиенты живы', async () => {
    h = await startHarness();
    const good = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await good.takeType('welcome');
    const bad = await raw();
    bad.ws.send(JSON.stringify({ t: 'hello', pad: 'x'.repeat(200_000) }));
    await wait(() => expect(bad.closed?.code).toBe(1009));
    // Ошибка протокола не должна уронить процесс: соседний клиент по-прежнему общается с Hub.
    good.send({ t: 'ping' });
    await good.takeType('pong');
    expect(h.events.some((e) => e.event === 'ws_error')).toBe(true);
  });

  it('первое сообщение — не hello: отказ и закрытие', async () => {
    h = await startHarness();
    const conn = await raw();
    conn.ws.send(JSON.stringify({ t: 'ping' }));
    await wait(() => expect(conn.closed?.code).toBe(4001));
  });

  it('второе сообщение до ответа на hello закрывает соединение', async () => {
    h = await startHarness();
    const conn = await raw();
    conn.ws.send(JSON.stringify(hello(h.tokens.owner)));
    conn.ws.send(JSON.stringify({ t: 'ping' }));
    await wait(() => expect(conn.closed?.code).toBe(4001));
  });

  it('без hello за отведённое время соединение закрывается', async () => {
    h = await startHarness({ limits: { helloTimeoutMs: 120 } });
    const conn = await raw();
    await wait(() => expect(conn.closed).toMatchObject({ code: 4001, reason: 'no hello' }));
  });

  it('бинарное первое сообщение — отказ', async () => {
    h = await startHarness();
    const conn = await raw();
    conn.ws.send(Buffer.from([1, 2, 3]));
    await wait(() => expect(conn.closed?.code).toBe(4001));
  });

  it('одновременных не вошедших с одного адреса — не больше предела, остальные получают 429', async () => {
    h = await startHarness({ limits: { maxPreAuthPerAddress: 2 } });
    const headers = { 'cf-connecting-ip': '203.0.113.10' };
    const first = await raw(headers);
    const second = await raw(headers);
    const third = await raw(headers);
    expect(first.refused ?? second.refused).toBeUndefined();
    expect(third.refused ?? third.closed?.code).toBeDefined();
    await wait(() => expect(third.refused === 429 || third.closed?.code === 1013).toBe(true));
    // Другой адрес и локальный клиент без заголовка — не затронуты.
    const other = await raw({ 'cf-connecting-ip': '203.0.113.11' });
    const local = await raw();
    expect(other.refused).toBeUndefined();
    expect(local.refused).toBeUndefined();
    for (const conn of [first, second, other, local]) conn.ws.close();
  });

  it('общий предел внешних не мешает локальным клиентам', async () => {
    h = await startHarness({ limits: { maxPreAuthRemote: 2, maxPreAuthPerAddress: 2 } });
    const a = await raw({ 'cf-connecting-ip': '198.51.100.1' });
    const b = await raw({ 'cf-connecting-ip': '198.51.100.2' });
    const c = await raw({ 'cf-connecting-ip': '198.51.100.3' });
    expect(c.refused === 429 || c.closed?.code === 1013).toBe(true);
    const peer = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    expect(await peer.takeType('welcome')).toMatchObject({ project: PROJECT });
    a.ws.close();
    b.ws.close();
  });

  it('серия неудачных входов: адрес на паузу (429 с Retry-After), другие и локальные работают', async () => {
    h = await startHarness({ limits: { failuresBeforeBan: 3, banBaseMs: 60_000 } });
    const headers = { 'cf-connecting-ip': '203.0.113.50' };
    for (let i = 0; i < 3; i += 1) {
      const conn = await h.connect('dh_wrong-token-aaaaaaaaaaaa', [], undefined, headers);
      await conn.takeType('error');
      await wait(() => expect(conn.closed?.code).toBe(4003));
    }
    // Верный токен с этого адреса во время паузы тоже не пускают.
    const blocked = await new Promise<{ status?: number; retryAfter?: string }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers });
      ws.on('unexpected-response', (_req, res) =>
        resolve({ status: res.statusCode, retryAfter: String(res.headers['retry-after']) }),
      );
      ws.on('open', () => resolve({}));
      ws.on('error', () => undefined);
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.retryAfter)).toBeGreaterThan(0);
    // Чужой адрес за туннелем — пускают.
    const stranger = await h.connect(
      h.tokens.owner,
      [{ name: 'lead', harness: 'claude' }],
      undefined,
      {
        'cf-connecting-ip': '203.0.113.51',
      },
    );
    await stranger.takeType('welcome');
    // Локальный клиент без заголовка — тоже.
    const local = await h.connect(h.tokens.operator, [{ name: 'op', harness: 'claude' }]);
    await local.takeType('welcome');
  });

  it('локальные клиенты с неверным токеном не блокируют себя и других локальных', async () => {
    h = await startHarness({ limits: { failuresBeforeBan: 2 } });
    for (let i = 0; i < 6; i += 1) {
      const conn = await h.connect('dh_wrong-token-aaaaaaaaaaaa', []);
      await wait(() => expect(conn.closed?.code).toBe(4003));
    }
    const peer = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await peer.takeType('welcome');
  });

  it('подделка заголовка не нужна и не работает: адрес берётся из CF-Connecting-IP только за туннелем, мусор — отдельная корзина', async () => {
    h = await startHarness({ limits: { failuresBeforeBan: 2 } });
    for (let i = 0; i < 2; i += 1) {
      const conn = await h.connect('dh_wrong-token-aaaaaaaaaaaa', [], undefined, {
        'cf-connecting-ip': 'garbage',
      });
      await wait(() => expect(conn.closed?.code).toBe(4003));
    }
    const again = await raw({ 'cf-connecting-ip': 'garbage' });
    expect(again.refused).toBe(429);
    const local = await raw();
    expect(local.refused).toBeUndefined();
    local.ws.close();
  });

  it('токены не попадают в лог', async () => {
    h = await startHarness();
    const wrong = 'dh_wrong-token-aaaaaaaaaaaa';
    const bad = await h.connect(wrong, []);
    await wait(() => expect(bad.closed?.code).toBe(4003));
    const good = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await good.takeType('welcome');
    const log = JSON.stringify(h.events);
    expect(log).not.toContain(wrong);
    expect(log).not.toContain(h.tokens.owner);
  });
});

describe('после входа', () => {
  it('предел размера поднимается: крупное сообщение (вложения) проходит, а сверх предела — закрытие', async () => {
    h = await startHarness({ limits: { postAuthMaxBytes: 300_000 } });
    const peer = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await peer.takeType('welcome');
    // Больше предела до входа (40 КБ), но меньше предела после.
    peer.send({ t: 'ping', pad: 'x'.repeat(150_000) });
    await peer.takeType('pong');
    peer.send({ t: 'ping', pad: 'x'.repeat(400_000) });
    await wait(() => expect(peer.closed?.code).toBe(1009));
  });

  it('предел по умолчанию пропускает вложения: 5 файлов по 8 МБ в base64', async () => {
    h = await startHarness();
    const peer = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await peer.takeType('welcome');
    peer.send({ t: 'ping', pad: 'A'.repeat(12_000_000) });
    await peer.takeType('pong');
  });

  it('частота сообщений: лишнее отбрасывается, соседи не страдают, поток закрывается', async () => {
    h = await startHarness({
      limits: { messagesPerSecond: 5, burst: 10, dropsBeforeClose: 40 },
    });
    const noisy = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await noisy.takeType('welcome');
    const calm = await h.connect(h.tokens.operator, [{ name: 'op', harness: 'claude' }]);
    await calm.takeType('welcome');
    for (let i = 0; i < 25; i += 1) noisy.send({ t: 'ping' });
    await noisy.takeType('error', (m) => m.message === 'rate limit exceeded');
    calm.send({ t: 'ping' });
    await calm.takeType('pong');
    for (let i = 0; i < 300; i += 1) noisy.send({ t: 'ping' });
    await wait(() => expect(noisy.closed?.code).toBe(4008));
    calm.send({ t: 'ping' });
    await calm.takeType('pong');
  });

  it('обычный темп (пинг агента и работа) не задевается пределами по умолчанию', async () => {
    h = await startHarness();
    const peer = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await peer.takeType('welcome');
    for (let i = 0; i < 40; i += 1) peer.send({ t: 'ping' });
    for (let i = 0; i < 40; i += 1) await peer.takeType('pong');
  });

  it('ошибка одного сообщения не мешает следующим и другим клиентам', async () => {
    h = await startHarness();
    const a = await h.connect(h.tokens.owner, [{ name: 'lead', harness: 'claude' }]);
    await a.takeType('welcome');
    const b = await h.connect(h.tokens.operator, [{ name: 'op', harness: 'claude' }]);
    await b.takeType('welcome');
    a.ws.send('это не JSON');
    a.send({ t: 'post', agent: 'lead' });
    await a.takeType('error');
    a.send({ t: 'ping' });
    await a.takeType('pong');
    b.send({ t: 'ping' });
    await b.takeType('pong');
  });
});
