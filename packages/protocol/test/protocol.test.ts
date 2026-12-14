import { describe, expect, it } from 'vitest';
import {
  agentMessageSchema,
  bridgeToHubMessageSchema,
  capabilitiesSchema,
  deliverMessageEnvelopeSchema,
  grantSchema,
  protocolMessageSchema,
  sessionInfoSchema,
  staffingRequestSchema,
  stopReportSchema,
  uiEventSchema,
} from '../src/index';

/** Примеры из спеки: плейсхолдеры заменены валидными значениями (spec 8.3, 6.7, 6.8). */
const uiEventExample = {
  schema: 'ui.event/v0-proposed',
  event_id: 'evt_01',
  type: 'report',
  project: 'proj-x',
  ref: 'task-17',
  actor: 'backend',
  summary: 'Rate limiting добавлен',
  links: ['https://example.test/pr/42'],
  options: [],
  source: 'backend',
  ts: '2026-12-14T09:21:04Z',
};

const grantExample = {
  schema: 'ui.grant/v0-proposed',
  grant_id: 'grt_01',
  task_ref: 'task-17',
  entry_role: 'researcher',
  scope: ['api', 'ui'],
  max_groups: 2,
  max_executors_total: 5,
  max_parallel: 3,
  budget: { tokens: 400000, cost: null, local: null },
  recursion: 'forbidden',
  expires: 'task_end',
  approved_by: '100000000000000001',
};

const staffingExample = {
  schema: 'ui.staffing_request/v0-proposed',
  request_id: 'stf_01',
  version: 1,
  status: 'pending',
  task_ref: 'task-17',
  entry_role: 'researcher',
  justification: 'Параллельная разведка двух направлений быстрее одного исполнителя',
  departments: [
    {
      id: 'd1',
      focus: 'api',
      executors: 2,
      specialization: 'backend',
      scope: { paths: ['services/api'], branches: ['feat/api'] },
      depends_on: [],
    },
  ],
  max_parallel: 2,
  lifetime: { target: '2-3 дня', hard_limit: '5 дней', expires_on: ['task_cancelled'] },
  dod: [{ criterion: 'OpenAPI обновлён', check: 'diff в PR', confirmed_by: 'entry_role' }],
  budget: { tokens: null, cost: null, local: null, source: 'нет данных' },
  recursion: 'forbidden',
  teardown: { keep: ['PR', 'отчёт'], temporary_resources: ['временный каталог'], verify: true },
};

const capabilities = {
  deliverLive: 'enforced',
  resumeClosed: 'best_effort',
  discoverSessions: 'enforced',
  events: 'enforced',
  askUser: 'enforced',
  approveTool: 'best_effort',
  stop: 'best_effort',
  usage: 'display_only',
  spawnGate: 'none',
};

const session = {
  id: 'sess-1',
  kind: 'claude',
  projectId: 'proj-x',
  cwd: '/home/user/code/api',
  title: 'Разобраться с лимитами',
  state: 'live',
  role: 'backend',
  capabilities,
};

describe('ui.event (spec 8.3)', () => {
  it('принимает пример и подставляет пустые links/options', () => {
    const parsed = uiEventSchema.parse({
      ...uiEventExample,
      links: undefined,
      options: undefined,
    });
    expect(parsed.links).toEqual([]);
    expect(parsed.options).toEqual([]);
    expect(uiEventSchema.parse(uiEventExample).type).toBe('report');
  });

  it('принимает карточку scaling_plan с явной неопределённостью', () => {
    const parsed = uiEventSchema.parse({
      ...uiEventExample,
      type: 'scaling_plan',
      executors: '3 × developer',
      eta: { range: '2–4 часа', confidence: 'low' },
      tokens: { estimate: null, note: 'нет данных' },
      local_load: { estimate: null },
      limits_check: 'fits',
    });
    expect(parsed.eta?.confidence).toBe('low');
    expect(parsed.tokens?.estimate).toBeNull();
  });

  it('отклоняет неизвестный тип, источник и плохое время', () => {
    expect(uiEventSchema.safeParse({ ...uiEventExample, type: 'party' }).success).toBe(false);
    expect(uiEventSchema.safeParse({ ...uiEventExample, source: 'telepathy' }).success).toBe(false);
    expect(uiEventSchema.safeParse({ ...uiEventExample, ts: 'вчера' }).success).toBe(false);
  });

  it('отклоняет неизвестную схему события', () => {
    expect(uiEventSchema.safeParse({ ...uiEventExample, schema: 'ui.event/v1' }).success).toBe(
      false,
    );
  });
});

describe('ui.grant (spec 6.7)', () => {
  it('принимает пример', () => {
    expect(grantSchema.parse(grantExample).approved_by).toBe('100000000000000001');
  });

  it('не разрешает рекурсию и требует положительные лимиты', () => {
    expect(grantSchema.safeParse({ ...grantExample, recursion: 'allowed' }).success).toBe(false);
    expect(grantSchema.safeParse({ ...grantExample, max_parallel: 0 }).success).toBe(false);
    expect(grantSchema.safeParse({ ...grantExample, scope: [] }).success).toBe(false);
  });
});

describe('ui.staffing_request (spec 6.8)', () => {
  it('принимает пример', () => {
    const parsed = staffingRequestSchema.parse(staffingExample);
    expect(parsed.departments).toHaveLength(1);
    expect(parsed.budget.source).toBe('нет данных');
  });

  it('отклоняет неизвестный статус и пустой состав отделов', () => {
    expect(
      staffingRequestSchema.safeParse({ ...staffingExample, status: 'обсуждение' }).success,
    ).toBe(false);
    expect(staffingRequestSchema.safeParse({ ...staffingExample, departments: [] }).success).toBe(
      false,
    );
  });
});

describe('stop_report (spec 9.2)', () => {
  it('принимает отчёт с разными статусами исполнений', () => {
    const parsed = stopReportSchema.parse({
      scope: 'project',
      target: 'proj-x',
      requestedAt: '2026-12-14T09:21:04Z',
      results: [
        { sessionId: 'sess-1', status: 'stopped_confirmed', at: '2026-12-14T09:21:06Z' },
        { sessionId: 'sess-2', status: 'unknown', at: '2026-12-14T09:21:06Z' },
      ],
    });
    expect(parsed.results[1]?.status).toBe('unknown');
  });

  it('отклоняет выдуманный статус и область', () => {
    expect(
      stopReportSchema.safeParse({
        scope: 'global',
        requestedAt: '2026-12-14T09:21:04Z',
        results: [{ sessionId: 's', status: 'stopped', at: '2026-12-14T09:21:06Z' }],
      }).success,
    ).toBe(false);
    expect(
      stopReportSchema.safeParse({
        scope: 'universe',
        requestedAt: '2026-12-14T09:21:04Z',
        results: [],
      }).success,
    ).toBe(false);
  });
});

describe('сессии и capabilities (spec 6.2, 6.3)', () => {
  it('принимает сессию и четыре уровня возможностей', () => {
    expect(sessionInfoSchema.parse(session).role).toBe('backend');
    expect(capabilitiesSchema.parse(capabilities).spawnGate).toBe('none');
  });

  it('отклоняет неизвестный харнес, состояние и уровень', () => {
    expect(sessionInfoSchema.safeParse({ ...session, kind: 'gemini' }).success).toBe(false);
    expect(sessionInfoSchema.safeParse({ ...session, state: 'sleeping' }).success).toBe(false);
    expect(capabilitiesSchema.safeParse({ ...capabilities, stop: 'guaranteed' }).success).toBe(
      false,
    );
  });

  it('требует честного ответа по каждой точке', () => {
    const partial: Partial<typeof capabilities> = { ...capabilities };
    delete partial.spawnGate;
    expect(capabilitiesSchema.safeParse(partial).success).toBe(false);
  });
});

describe('agentMessage и конверт (spec 6.2, 6.11)', () => {
  it('принимает сообщение шины в конверте hello/sessions', () => {
    expect(
      bridgeToHubMessageSchema.parse({
        type: 'hello',
        id: 'msg-1',
        ts: '2026-12-14T09:21:04Z',
        payload: {
          bridgeId: 'bridge-1',
          userId: '100000000000000001',
          device: 'macbook',
          version: '0.0.0',
          connectors: [{ kind: 'claude', capabilities }],
        },
      }).type,
    ).toBe('hello');
  });

  it('принимает agentMessage и отклоняет выдуманные kind/mode', () => {
    const message = {
      fromSession: 'sess-1',
      to: 'backend',
      text: 'беру API',
      kind: 'task',
      mode: 'inject',
      channel: 'text',
    };
    expect(agentMessageSchema.parse(message).kind).toBe('task');
    expect(agentMessageSchema.safeParse({ ...message, kind: 'order' }).success).toBe(false);
    expect(agentMessageSchema.safeParse({ ...message, mode: 'broadcast' }).success).toBe(false);
  });

  it('отклоняет сообщение без payload и с неизвестным type', () => {
    expect(
      protocolMessageSchema.safeParse({ type: 'hello', id: 'm', ts: '2026-12-14T09:21:04Z' })
        .success,
    ).toBe(false);
    expect(
      protocolMessageSchema.safeParse({
        type: 'shutdown',
        id: 'm',
        ts: '2026-12-14T09:21:04Z',
        payload: {},
      }).success,
    ).toBe(false);
  });

  it('достаёт deliver из union Hub → Bridge', () => {
    const parsed = protocolMessageSchema.parse({
      type: 'deliver',
      id: 'msg-2',
      ts: '2026-12-14T09:21:04Z',
      payload: {
        sessionId: 'sess-1',
        message: {
          id: 'd-1',
          text: 'почини лимитер',
          author: '100000000000000001',
          attachments: [],
        },
        mode: 'queue',
      },
    });
    expect(parsed.type).toBe('deliver');
  });

  it('требует явную область в stop и допускает цель', () => {
    expect(
      deliverMessageEnvelopeSchema.safeParse({
        type: 'deliver',
        id: 'm',
        ts: '2026-12-14T09:21:04Z',
      }).success,
    ).toBe(false);
    expect(
      protocolMessageSchema.safeParse({
        type: 'stop',
        id: 'm',
        ts: '2026-12-14T09:21:04Z',
        payload: { scope: 'project', target: 'proj-x' },
      }).success,
    ).toBe(true);
    expect(
      protocolMessageSchema.safeParse({
        type: 'stop',
        id: 'm',
        ts: '2026-12-14T09:21:04Z',
        payload: { scope: 'somewhere' },
      }).success,
    ).toBe(false);
  });

  it('stop project/session без цели и global с целью отклоняются (ревью P1.4)', () => {
    const stop = (payload: unknown) =>
      protocolMessageSchema.safeParse({
        type: 'stop',
        id: 'm',
        ts: '2026-12-14T09:21:04Z',
        payload,
      }).success;
    expect(stop({ scope: 'project' })).toBe(false);
    expect(stop({ scope: 'session' })).toBe(false);
    expect(stop({ scope: 'global', target: 'proj-x' })).toBe(false);
    expect(stop({ scope: 'global' })).toBe(true);
  });

  it('stopReport — сообщение Bridge → Hub', () => {
    expect(
      protocolMessageSchema.safeParse({
        type: 'stopReport',
        id: 'm',
        ts: '2026-12-14T09:21:04Z',
        payload: {
          scope: 'project',
          target: 'proj-x',
          requestedAt: '2026-12-14T09:21:04Z',
          results: [],
        },
      }).success,
    ).toBe(true);
  });
});
