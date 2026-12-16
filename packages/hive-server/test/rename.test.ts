import { REST, RateLimitError, Routes } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages, inAllLanguages } from '../src/i18n';
import { ChannelRenamer, type Renamable } from '../src/rename';

/**
 * Канал сервера: Discord разрешает менять имя дважды за 10 минут, третья попытка — лимит. Как у
 * настоящего Discord, это «подлимит»: корзина в заголовках сбрасывается за секунду
 * (`timeToReset`), а настоящее ожидание — только в `Retry-After` (`retryAfter`, `sublimitTimeout`).
 */
class FakeChannel implements Renamable {
  history: string[] = [];
  private stamps: number[] = [];
  failWith?: Error;
  constructor(
    readonly id: string,
    public name: string,
  ) {}
  setName(name: string): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    const now = Date.now();
    this.stamps = this.stamps.filter((at) => now - at < 600_000);
    if (this.stamps.length >= 2) {
      const wait = 600_000 - (now - (this.stamps[0] ?? now));
      return Promise.reject(
        new RateLimitError({
          timeToReset: 800,
          limit: 2,
          method: 'PATCH',
          hash: 'h',
          url: 'u',
          route: '/channels/:id',
          majorParameter: this.id,
          global: false,
          retryAfter: wait,
          sublimitTimeout: wait,
          scope: 'user',
        } as never),
      );
    }
    this.stamps.push(now);
    this.name = name;
    this.history.push(name);
    return Promise.resolve();
  }
}

const KEYS = ['work', 'office', 'decisions', 'docs', 'voice'] as const;

/** Сервер с двумя проектами и общими каналами; цель — имена на языке сервера. */
function server(names: ReturnType<typeof messages>['channels']) {
  const channels = [
    ...['a', 'b'].flatMap((project) =>
      KEYS.map((key) => ({ key, channel: new FakeChannel(`${project}-${key}`, names[key]) })),
    ),
    { key: 'journal' as const, channel: new FakeChannel('journal', names.journal) },
    { key: 'limits' as const, channel: new FakeChannel('limits', names.limits) },
  ];
  let wanted = names;
  const logs: Array<[string, unknown]> = [];
  const renamer = new ChannelRenamer({
    targets: () =>
      channels
        .filter(({ key, channel }) => channel.name !== wanted[key])
        .map(({ key, channel }) => ({ channel, target: wanted[key] })),
    reason: () => 'language',
    log: (event, data) => logs.push([event, data]),
  });
  return {
    channels,
    renamer,
    logs,
    switchTo: (next: typeof names) => {
      wanted = next;
    },
    names: () => channels.map(({ channel }) => channel.name),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('смена языка: переименование каналов', () => {
  const ru = messages('ru').channels;
  const en = messages('en').channels;

  it('русский сервер становится английским: все каналы переименованы на месте, без дублей', async () => {
    const s = server(ru);
    s.switchTo(en);
    const result = await s.renamer.sync();
    expect(result).toEqual({ renamed: 12, pending: 0, retryMs: 0 });
    const names = s.names();
    expect(names.filter((n) => n === 'chat')).toHaveLength(2);
    expect(names.filter((n) => n === 'hive-log')).toHaveLength(1);
    expect(names.join(' ')).not.toMatch(/[А-Яа-яЁё]/);
    // id каналов те же: история сообщений осталась.
    expect(s.channels.map(({ channel }) => channel.id)).toContain('a-work');
    expect(s.renamer.scheduled).toBe(false);
  });

  it('повторный запуск ничего не делает', async () => {
    const s = server(ru);
    s.switchTo(en);
    await s.renamer.sync();
    const again = await s.renamer.sync();
    expect(again).toEqual({ renamed: 0, pending: 0, retryMs: 0 });
    expect(s.channels.every(({ channel }) => channel.history.length === 1)).toBe(true);
  });

  it('туда и обратно: после английского русский возвращается, имена те же', async () => {
    const s = server(ru);
    s.switchTo(en);
    await s.renamer.sync();
    s.switchTo(ru);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await s.renamer.sync();
    expect(s.names()).toEqual(server(ru).names());
  });

  it('лимит Discord: упёршийся канал ждёт таймер, остальные не ждут, бот не зависает', async () => {
    const s = server(ru);
    s.switchTo(en);
    await s.renamer.sync();
    // Сразу обратно: у каналов уже по одной смене, вторая проходит, третья — нет.
    s.switchTo(ru);
    await s.renamer.sync();
    s.switchTo(en);
    const stuck = await s.renamer.sync();
    expect(stuck.renamed).toBe(0);
    expect(stuck.pending).toBe(12);
    // Ждём столько, сколько сказал Discord (минуты), а не секунду корзины.
    expect(stuck.retryMs).toBeGreaterThan(5 * 60_000);
    expect(s.renamer.scheduled).toBe(true);
    expect(s.logs.some(([event]) => event === 'rename_deferred')).toBe(true);
    // Время прошло — таймер сам доделывает остальное, повторный вызов не нужен.
    await vi.advanceTimersByTimeAsync(stuck.retryMs + 5_000);
    expect(s.names().join(' ')).not.toMatch(/[А-Яа-яЁё]/);
    expect(s.renamer.scheduled).toBe(false);
  });

  it('половина каналов в лимите: остальные переименованы, у лимитных повтор без дублей', async () => {
    const s = server(ru);
    // Три канала уже дважды переименовывали за последние минуты.
    for (const { channel } of s.channels.slice(0, 3)) {
      await channel.setName('tmp');
      await channel.setName(ru.work);
    }
    for (const { channel, key } of s.channels.slice(0, 3)) channel.name = ru[key];
    s.switchTo(en);
    const first = await s.renamer.sync();
    expect(first.pending).toBe(3);
    expect(first.renamed).toBe(9);
    await vi.advanceTimersByTimeAsync(first.retryMs + 5_000);
    const names = s.names();
    expect(names.join(' ')).not.toMatch(/[А-Яа-яЁё]/);
    expect(new Set(s.channels.map(({ channel }) => channel.id)).size).toBe(12);
  });

  it('перезапуск на полпути: новый переименователь доделывает, что осталось', async () => {
    const s = server(ru);
    s.switchTo(en);
    // «Бот упал» после первых пяти каналов: переименованы вручную, как успел первый проход.
    for (const { channel, key } of s.channels.slice(0, 5)) await channel.setName(en[key]);
    const restarted = await s.renamer.sync();
    expect(restarted.renamed).toBe(7);
    expect(s.names().join(' ')).not.toMatch(/[А-Яа-яЁё]/);
  });

  it('другая ошибка (нет прав) не мешает остальным и не вешает повтор', async () => {
    const s = server(ru);
    s.switchTo(en);
    s.channels[0]!.channel.failWith = new Error('Missing Permissions');
    const result = await s.renamer.sync();
    expect(result.renamed).toBe(11);
    expect(result.pending).toBe(0);
    expect(s.renamer.scheduled).toBe(false);
    expect(s.logs.some(([event]) => event === 'rename_error')).toBe(true);
  });

  it('stop отменяет отложенный повтор', async () => {
    const s = server(ru);
    s.switchTo(en);
    await s.renamer.sync();
    s.switchTo(ru);
    await s.renamer.sync();
    s.switchTo(en);
    await s.renamer.sync();
    expect(s.renamer.scheduled).toBe(true);
    s.renamer.stop();
    expect(s.renamer.scheduled).toBe(false);
  });

  it('канал, созданный на одном языке, узнаётся на другом', () => {
    for (const key of [
      'work',
      'office',
      'decisions',
      'docs',
      'voice',
      'journal',
      'limits',
    ] as const) {
      const known = inAllLanguages((m) => m.channels[key]);
      expect(known).toContain(ru[key]);
      expect(known).toContain(en[key]);
    }
  });
});

describe('смена языка через настоящий REST discord.js', () => {
  // id как у Discord (snowflake): по ним discord.js раскладывает запросы по очередям.
  const LIMITED = '100000000000000001';
  const FREE = '100000000000000002';
  const THREAD = '100000000000000003';
  /** Ответ Discord: заголовки корзины обычные, лимит на имя канала — только в Retry-After. */
  const reply = (status: number, body: unknown, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-ratelimit-limit': '5',
        'x-ratelimit-remaining': '4',
        'x-ratelimit-reset-after': '1',
        'x-ratelimit-bucket': 'channel-patch',
        ...extra,
      },
    });

  it('лимит на имя: ошибка сразу (без ожидания в очереди), повтор — через Retry-After; другие запросы не отклоняются', async () => {
    vi.useRealTimers();
    const asked: Array<{ id: string; rejectsThis: boolean; rejectsOther: boolean }> = [];
    const logs: string[] = [];
    // Цели считаются в момент прохода, поэтому каналы можно объявить ниже.
    const renamer: ChannelRenamer = new ChannelRenamer({
      targets: () =>
        channels.filter((c) => c.name !== 'chat').map((c) => ({ channel: c, target: 'chat' })),
      reason: () => 'language',
      log: (event) => logs.push(event),
    });
    const rest = new REST({
      version: '10',
      rejectOnRateLimit: (data) => renamer.rejects(data),
      makeRequest: (url, init) => {
        const id = url.split('/').pop() ?? '';
        asked.push({
          id,
          rejectsThis: renamer.rejects({ method: 'PATCH', url }),
          rejectsOther: renamer.rejects({ method: 'PATCH', url: url.replace(id, THREAD) }),
        });
        if (id === LIMITED)
          return Promise.resolve(
            reply(
              429,
              { message: 'You are being rate limited.', retry_after: 540, global: false },
              {
                'retry-after': '540',
              },
            ),
          );
        return Promise.resolve(reply(200, { id, name: JSON.parse(String(init.body)).name }));
      },
    }).setToken('test');
    const channel = (id: string): Renamable => ({
      id,
      name: 'чат',
      async setName(name: string) {
        await rest.patch(Routes.channel(id), { body: { name } });
        this.name = name;
      },
    });
    const channels = [channel(LIMITED), channel(FREE)];
    const started = Date.now();
    const result = await renamer.sync();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.renamed).toBe(1);
    expect(result.pending).toBe(1);
    expect(result.retryMs).toBeGreaterThanOrEqual(540_000);
    expect(channels.map((c) => c.name)).toEqual(['чат', 'chat']);
    expect(renamer.scheduled).toBe(true);
    // Отклоняется только запрос канала, который переименовывается сейчас, и только во время прохода.
    expect(asked.every((a) => a.rejectsThis && !a.rejectsOther)).toBe(true);
    expect(
      renamer.rejects({ method: 'PATCH', url: `https://discord.com/api/v10/channels/${LIMITED}` }),
    ).toBe(false);
    renamer.stop();
  });

  it('два прохода подряд (две команды /language) не идут параллельно', async () => {
    const order: string[] = [];
    const slow: Renamable = {
      id: 'c',
      name: 'чат',
      async setName(name: string) {
        order.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        this.name = name;
        order.push(`end ${name}`);
      },
    };
    let wanted = 'chat';
    const renamer = new ChannelRenamer({
      targets: () => (slow.name === wanted ? [] : [{ channel: slow, target: wanted }]),
      reason: () => 'language',
      log: () => undefined,
    });
    const first = renamer.sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['start chat']);
    // Пока первый проход ждёт Discord, язык сменили обратно.
    wanted = 'чат';
    const second = renamer.sync();
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([first, second]);
    expect(order).toEqual(['start chat', 'end chat', 'start чат', 'end чат']);
    expect(slow.name).toBe('чат');
  });
});
