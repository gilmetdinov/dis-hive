import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { commandDefinitions } from '../src/commands';
import {
  LANGUAGES,
  inAllLanguages,
  messages,
  renderCode,
  type Language,
  type Messages,
} from '../src/i18n';
import { CHANNEL_KEYS } from 'discord';

const CYRILLIC = /[А-Яа-яЁё]/;

/** Аргументы, которыми вызываем функции словаря: строки, числа, флаги, объект с любыми полями. */
function argumentSets(arity: number): unknown[][] {
  const any = new Proxy({}, { get: () => 'x' });
  const sets: unknown[][] = [
    Array.from({ length: arity }, () => 'x'),
    Array.from({ length: arity }, () => 3),
    Array.from({ length: arity }, (_, i) => (i === 0 ? true : 'x')),
    Array.from({ length: arity }, () => false),
    Array.from({ length: arity }, () => any),
  ];
  return arity === 0 ? [[]] : sets;
}

/** Все тексты словаря: строки как есть, функции — результатами на наборах аргументов. */
function texts(
  value: unknown,
  path: string,
  out: Array<[string, string]> = [],
): Array<[string, string]> {
  if (typeof value === 'string') out.push([path, value]);
  else if (typeof value === 'function') {
    for (const args of argumentSets(value.length)) {
      let result: unknown;
      try {
        result = (value as (...a: unknown[]) => unknown)(...args);
      } catch {
        continue; // набор аргументов не подошёл этой функции
      }
      texts(result, `${path}()`, out);
    }
  } else if (Array.isArray(value)) value.forEach((item, i) => texts(item, `${path}[${i}]`, out));
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) texts(item, `${path}.${key}`, out);
  return out;
}

/** Форма словаря: те же ключи, у функций то же число параметров. */
function shape(value: unknown): unknown {
  if (typeof value === 'function') return `fn/${value.length}`;
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  return typeof value;
}

describe('словари ru и en', () => {
  const en = messages('en');
  const ru = messages('ru');

  it('в английском нет кириллицы: ни в значениях, ни в результатах функций', () => {
    const found = texts(en, 'en').filter(([, text]) => CYRILLIC.test(text));
    expect(found).toEqual([]);
    expect(texts(en, 'en').length).toBeGreaterThan(300);
  });

  it('у русского есть кириллица там, где у английского слова (словарь не пустышка)', () => {
    const russian = texts(ru, 'ru').filter(([, text]) => CYRILLIC.test(text));
    expect(russian.length).toBeGreaterThan(300);
  });

  it('ключи и число параметров совпадают в обоих языках', () => {
    expect(shape(en)).toEqual(shape(ru));
  });

  it('тексты по кодам: каждый код есть в обоих языках и не пуст', () => {
    for (const language of LANGUAGES) {
      const codes = messages(language).codes;
      for (const code of Object.keys(codes)) {
        const text = renderCode(codes, code, new Proxy({}, { get: () => 'x' }) as never);
        expect(text, `${language}:${code}`).toBeTruthy();
      }
    }
    expect(renderCode(en.codes, 'no.such.code', {})).toBeUndefined();
  });

  it('имена каналов: английские без кириллицы, оба языка различимы и нормальны для Discord', () => {
    for (const key of CHANNEL_KEYS) {
      expect(en.channels[key]).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(ru.channels[key]).toMatch(/^[а-яё][а-яё0-9-]*$/);
      expect(inAllLanguages((m) => m.channels[key])).toEqual([ru.channels[key], en.channels[key]]);
    }
    expect(en.channels).toEqual({
      work: 'chat',
      office: 'office',
      decisions: 'decisions',
      docs: 'docs',
      voice: 'voice',
      journal: 'hive-log',
      limits: 'hive-limits',
    });
  });

  it('имена каналов разных ключей не совпадают между собой, в том числе между языками', () => {
    const all = LANGUAGES.flatMap((language) => Object.values(messages(language).channels));
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('slash-команды', () => {
  /** Все описания, имена и подписи выбора из JSON регистрации команд. */
  function strings(value: unknown, out: string[] = []): string[] {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach((item) => strings(item, out));
    else if (value && typeof value === 'object')
      Object.values(value).forEach((item) => strings(item, out));
    return out;
  }
  const limits = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(limits);
    if (!value || typeof value !== 'object') return;
    const item = value as { name?: unknown; description?: unknown };
    if (typeof item.description === 'string') {
      expect(item.description.length, item.description).toBeLessThanOrEqual(100);
      expect(item.description.length).toBeGreaterThan(0);
    }
    if (typeof item.name === 'string') expect(item.name.length).toBeLessThanOrEqual(100);
    Object.values(value).forEach(limits);
  };

  it('на английском в регистрации нет кириллицы', () => {
    const json = commandDefinitions(messages('en'));
    expect(strings(json).filter((text) => CYRILLIC.test(text))).toEqual([]);
  });

  it('имена команд и ключи не зависят от языка; описания в пределах Discord', () => {
    // Подписи и описания — по-своему, а имена команд, опции и значения выбора — общие.
    const skeleton = (language: Language) =>
      JSON.stringify(commandDefinitions(messages(language)), (key, value: unknown) =>
        key === 'description' || key === 'name_localizations'
          ? undefined
          : key === 'choices' && Array.isArray(value)
            ? (value as Array<{ value: string }>).map((choice) => choice.value)
            : value,
      );
    expect(skeleton('ru')).toBe(skeleton('en'));
    for (const language of LANGUAGES) limits(commandDefinitions(messages(language)));
  });

  it('есть команда /language с выбором из двух языков', () => {
    const json = commandDefinitions(messages('en')) as Array<{
      name: string;
      options?: Array<{ name: string; choices?: Array<{ name: string; value: string }> }>;
    }>;
    const language = json.find((command) => command.name === 'language');
    expect(language?.options?.[0]?.choices?.map((c) => c.value)).toEqual(['ru', 'en']);
  });
});

/** Что исходники пакетов оставляют на русском вне словаря ru — и почему это нормально. */
const EXCEPTIONS: Array<{ file: string; call?: string; reason: string }> = [
  {
    file: 'plugin/src/host.ts',
    call: 'log',
    reason: 'журнал сервиса запуска для разработчика (stderr), людям в Discord не показывается',
  },
  {
    file: 'plugin/src/departments.ts',
    call: 'log',
    reason: 'журнал плагина для разработчика (stderr), людям в Discord не показывается',
  },
  {
    file: 'plugin/src/hub-link.ts',
    call: 'log',
    reason: 'журнал плагина для разработчика (stderr), людям в Discord не показывается',
  },
  {
    file: 'plugin/src/rpc.ts',
    call: 'log',
    reason: 'журнал плагина для разработчика (stderr), людям в Discord не показывается',
  },
  {
    file: 'plugin/src/status.ts',
    call: 'log',
    reason: 'журнал плагина для разработчика (stderr), людям в Discord не показывается',
  },
  {
    file: 'rig-adapter/src/cli.ts',
    call: 'log',
    reason: 'журнал адаптера рига для разработчика, людям в Discord не показывается',
  },
  {
    file: 'hive-server/src/routing.ts',
    reason:
      'русские слова, которые люди говорят и пишут: «все/совещание…» и «лид…» — адресация понимает оба языка на любом языке сервера',
  },
  {
    file: 'hive-server/src/voice.ts',
    reason:
      'то, что Whisper слышит и выдаёт по-русски: «галлюцинации» на тишине и благодарности в конце реплики',
  },
];

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

describe('русский текст вне словаря', () => {
  it('в коде нет русских строк, кроме явного списка исключений', () => {
    const literals = new Set([
      ts.SyntaxKind.StringLiteral,
      ts.SyntaxKind.NoSubstitutionTemplateLiteral,
      ts.SyntaxKind.TemplateHead,
      ts.SyntaxKind.TemplateMiddle,
      ts.SyntaxKind.TemplateTail,
      ts.SyntaxKind.RegularExpressionLiteral,
    ]);
    const stray: string[] = [];
    const used = new Set<string>();
    const files = ['hive-server', 'discord', 'plugin', 'rig-adapter', 'connector-openrig'].flatMap(
      (name) => sources(join(PACKAGES, name, 'src')),
    );
    expect(files.length).toBeGreaterThan(30);
    for (const file of files) {
      const rel = relative(PACKAGES, file);
      if (rel.startsWith('hive-server/src/i18n/ru/')) continue;
      const source = ts.createSourceFile(
        file,
        readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      const visit = (node: ts.Node): void => {
        if (literals.has(node.kind) && CYRILLIC.test(node.getText(source))) {
          let call = '';
          for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
            if (ts.isCallExpression(up)) {
              call = up.expression.getText(source);
              break;
            }
          }
          const allowed = EXCEPTIONS.find(
            (e) => e.file === rel && (e.call === undefined || e.call === call),
          );
          if (allowed) used.add(allowed.file + (allowed.call ?? ''));
          else {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            stray.push(`${rel}:${line + 1} ${node.getText(source).slice(0, 60)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(stray).toEqual([]);
    // Исключение, которое ничего не покрывает, — мусор в списке.
    expect([...used].sort()).toEqual(EXCEPTIONS.map((e) => e.file + (e.call ?? '')).sort());
  });

  it('у каждого исключения есть причина', () => {
    for (const exception of EXCEPTIONS) expect(exception.reason.length).toBeGreaterThan(20);
  });
});

describe('типы сообщений', () => {
  it('Messages — один и тот же тип для обоих языков', () => {
    const check = (m: Messages): Messages => m;
    expect(check(messages('en'))).toBe(messages('en'));
    expect(check(messages('ru'))).toBe(messages('ru'));
  });
});

describe('длины в пределах Discord (оба языка)', () => {
  // Длинные, но реальные значения подстановок: id проекта до 31 символа, имена агентов и команд.
  const project = 'a-very-long-project-name-123456';
  const agent = 'graphics-department-lead';
  const rigName = 'studio-rig-production';

  /** Что и куда идёт: подпись кнопки 80, заголовок модалки 45, подпись поля 45 и т.д. */
  const limited = (m: Messages): Array<[string, string, number]> => [
    // Кнопки (80)
    ...Object.entries(m.ctl.button).map(
      ([k, v]) => [`ctl.button.${k}`, v, 80] as [string, string, number],
    ),
    ['ctl.confirm.restart.yes', m.ctl.confirm.restart.yes, 80],
    ['ctl.confirm.shutdown.yes', m.ctl.confirm.shutdown.yes, 80],
    ['ctl.confirm.forget.yes', m.ctl.confirm.forget.yes, 80],
    ['project.deleteButton', m.project.deleteButton(project), 80],
    ['project.cancel', m.project.cancel, 80],
    ['prune.yes', m.prune.yes, 80],
    ['review.accept', m.review.accept, 80],
    ['review.redo', m.review.redo, 80],
    ['review.reject', m.review.reject, 80],
    ['grant.approve', m.grant.approve, 80],
    ['grant.deny', m.grant.deny, 80],
    ['goal.add10', m.goal.add10, 80],
    ['goal.add20', m.goal.add20, 80],
    ['goal.finish', m.goal.finish, 80],
    ['goal.openManual', m.goal.openManual, 80],
    ['goal.approveBudget', m.goal.approveBudget(100), 80],
    ['goal.otherBudget', m.goal.otherBudget, 80],
    ['goal.notThat', m.goal.notThat, 80],
    ['office.launch', m.office.launch, 80],
    ['office.rigStart', m.office.rigStart(rigName), 80],
    ['office.goal', m.office.goal, 80],
    ['office.details', m.office.details, 80],
    ['office.manage', m.office.manage, 80],
    ['manage.interrupt', m.manage.interrupt, 80],
    ['manage.prune', m.manage.prune(12), 80],
    ['manage.rigRestart', m.manage.rigRestart(rigName), 80],
    ['manage.rigDown', m.manage.rigDown(rigName), 80],
    ['rig.yes(down)', m.rig.yes(true), 80],
    ['rig.yes(restart)', m.rig.yes(false), 80],
    ['limits.show', m.limits.show, 80],
    ['limits.hide', m.limits.hide, 80],
    ['permission.allow', m.permission.allow, 80],
    ['permission.deny', m.permission.deny, 80],
    // Заголовки модалок (45)
    ['goal.formTitle', m.goal.formTitle, 45],
    ['goal.modalEdit', m.goal.modalEdit, 45],
    ['goal.modalNo', m.goal.modalNo, 45],
    ['review.modalRedo', m.review.modalRedo, 45],
    ['review.modalNo', m.review.modalNo, 45],
    ['launch.formTitle', m.launch.formTitle, 45],
    // Подписи полей модалок (45) и их пояснения (100)
    ['goal.formTitleField', m.goal.formTitleField, 45],
    ['goal.formBrief', m.goal.formBrief, 45],
    ['goal.budgetLabel', m.goal.budgetLabel, 45],
    ['goal.commentLead', m.goal.commentLead, 45],
    ['goal.commentFix', m.goal.commentFix, 45],
    ['review.modalLabel', m.review.modalLabel, 45],
    ['launch.formName', m.launch.formName, 45],
    ['launch.formCwd', m.launch.formCwd, 45],
    ['launch.formTask', m.launch.formTask, 45],
    ['effort.formLabel', m.effort.formLabel, 45],
    ['goal.budgetHint', m.goal.budgetHint, 100],
    ['effort.formHint', m.effort.formHint, 100],
    // Меню выбора: подсказка (150), пункты и их описания (100)
    ['effort.placeholder', m.effort.placeholder('xhigh', m.effort.restartNote), 150],
    ['office.peekPlaceholder', m.office.peekPlaceholder, 150],
    ['launch.placeholder', m.launch.placeholder, 150],
    ...Object.entries(m.effort.hint).map(
      ([k, v]) => [`effort.hint.${k}`, v, 100] as [string, string, number],
    ),
    ['launch.options.fable', m.launch.options.fable, 100],
    ['launch.options.opus', m.launch.options.opus, 100],
    ['launch.options.sonnet', m.launch.options.sonnet, 100],
    ['launch.options.haiku', m.launch.options.haiku, 100],
    ['launch.options.codex', m.launch.options.codex, 100],
    ['launch.options.again', m.launch.options.again(agent), 100],
    ['launch.options.againHint', m.launch.options.againHint, 100],
    // Названия тредов (100) и заголовок доски (256)
    ['voice.threadName', m.voice.threadName('2026-12-16 18:45'), 100],
    ['docs.teamThreadName', m.docs.teamThreadName(agent), 100],
    ['office.title', m.office.title(project), 256],
    ['office.detailsTitle', m.office.detailsTitle(project), 256],
  ];

  for (const language of LANGUAGES)
    it(`${language}: кнопки, модалки, поля и меню влезают`, () => {
      const over = limited(messages(language))
        .filter(([, text, max]) => text.length > max || text.length === 0)
        .map(([path, text, max]) => `${path} (${text.length}/${max}): ${text}`);
      expect(over).toEqual([]);
    });

  it('доски находятся по своему началу на любом языке (иначе после перезапуска появится вторая)', () => {
    for (const language of LANGUAGES) {
      const m = messages(language);
      expect(m.office.title('demo').startsWith(m.office.titlePrefix)).toBe(true);
      expect(m.limits.head.startsWith(m.limits.titlePrefix)).toBe(true);
    }
  });
});
