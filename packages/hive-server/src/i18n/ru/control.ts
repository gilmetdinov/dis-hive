/** Controlling agents from Discord: screen, buttons, launch, effort, rig. */
export const ctl = {
  notConnected: 'агент не подключён',
  timeout: 'не ответил вовремя (обнови dis-hive на компьютере агента)',
  gone: 'Этого агента уже нет.',
  ownerOnly: (owner: string) => `Управляет агентом его владелец (${owner}).`,
  stopAsked: (name: string) => `${name}: попросил прервать работу.`,
  stopSentTo: (name: string) => `🛑 Стоп отправлен ${name}.`,
  failed: (text: string) => `Не вышло: ${text}`,
  unavailable: 'Это действие сейчас недоступно.',
  noRestartHere:
    'Перезапустить отсюда нельзя: эту сессию запускали вручную в терминале. Запускай агентов кнопкой «Запустить агента» — тогда ими можно управлять из Discord.',
  restartingDefault: 'перезапускаю',
  confirmed: 'подтверждено',
  cancelled: 'отменено',
  done: (label: string, by: string) => `✅ ${label} — ${by}`,
  confirm: {
    restart: {
      ask: (name: string) =>
        `Перезапустить **${name}**? Текущее действие прервётся, разговор сохранится — агент продолжит с того же места.`,
      yes: 'Да, перезапустить',
    },
    shutdown: {
      ask: (name: string) =>
        `Выключить **${name}**? Сессия завершится. Агент останется в офисе выключенным — включишь кнопкой, разговор сохранится.`,
      yes: 'Да, выключить',
    },
    forget: {
      ask: (name: string) =>
        `Убрать **${name}** из офиса? Сессия и запись о ней будут удалены; файлы проекта не трогаются.`,
      yes: 'Да, убрать',
    },
  },
  button: {
    show: 'Показать экран',
    refresh: 'Обновить',
    enter: 'Подтвердить (Enter)',
    escape: 'Отменить (Esc)',
    interrupt: 'Прервать (Esc)',
    start: 'Включить',
    restart: 'Перезапустить',
    shutdown: 'Выключить',
    forget: 'Убрать из офиса',
  },
  audit: {
    interrupt: (name: string, by: string) => `прервать: **${name}** (${by})`,
    answerLaunch: (name: string, label: string, by: string) =>
      `ответ при запуске **${name}**: ${label} (${by})`,
    answerTerminal: (name: string, label: string, by: string) =>
      `ответ в терминал **${name}**: ${label} (${by})`,
    forget: (name: string, by: string, result: string) => `убрать **${name}** (${by}): ${result}`,
    action: (action: string, name: string, by: string, result: string) =>
      `${action} **${name}** (${by}): ${result}`,
    restart: (name: string, by: string, result: string) =>
      `перезапуск **${name}** (${by}): ${result}`,
    effort: (name: string, level: string, by: string, result: string) =>
      `эффорт **${name}** → ${level} (${by}): ${result}`,
    ok: 'ок',
    fail: 'ошибка',
  },
};

export const peek = {
  notIn: (name: string, project: string) => `Агента ${name} нет в проекте ${project}.`,
  membersOnly: 'Смотреть экраны агентов могут участники проекта.',
  empty: '(пусто)',
  caption: '-# Экран агента прямо сейчас.',
  off: 'Сессия выключена. **Включить** — продолжит тот же разговор; **Убрать из офиса** — забыть её.',
  manual:
    'Агент не подключён: его сессию запускали вручную в терминале, включить её отсюда нельзя.',
};

export const effort = {
  hint: {
    low: 'Быстро и дёшево, без раздумий',
    medium: 'Обычные задачи',
    high: 'Думает основательно',
    xhigh: 'Очень вдумчиво, медленнее',
    max: 'Максимум раздумий, жжёт лимиты',
  },
  placeholder: (current: string | undefined, note: string) =>
    `Эффорт: ${current ?? 'по умолчанию'}${note}`,
  restartNote: ' · смена перезапустит агента',
  formLabel: 'Эффорт — сколько думать',
  formHint: 'Пусто — как в настройках Claude. Поменять потом: экран агента в офисе.',
};

export const launch = {
  membersOnly: 'Запускать агентов могут участники проекта.',
  noHost: [
    'Агенты запускаются на твоём компьютере, а там сейчас не работает сервис dis-hive.',
    'Включи его один раз командой `dis-hive up` — дальше он стартует сам при входе в систему.',
  ].join('\n'),
  unavailable: (why: string) => `На твоём компьютере запуск недоступен: ${why}.`,
  noTmux: 'нет tmux',
  hostGone: 'Сервис dis-hive на твоём компьютере отключился.',
  options: {
    fable: 'Самый сильный — сложное и тонкое',
    opus: 'Главный агент и сложные задачи',
    sonnet: 'Обычная работа — оптимально',
    haiku: 'Быстрые простые задачи, дёшево',
    codex: 'Агент на подписке ChatGPT',
    again: (name: string) => `Включить снова: ${name}`,
    againHint: 'Продолжит тот же разговор',
  },
  prompt: 'Кого запустить? Агент начнёт работу в папке проекта на твоём компьютере.',
  placeholder: 'Выбери агента…',
  enabling: (name: string) => `Включаю **${name}**…`,
  enabled: (text: string) => `${text}. Через полминуты он появится в офисе.`,
  formTitle: 'Запуск агента',
  formName: 'Имя (латиница, так его зовут в чате)',
  formCwd: 'Папка проекта на твоём компьютере',
  formTask: 'Что сделать (можно пусто — напишешь в чате)',
  nameInvalid: (name: string) =>
    `Имя «${name}» не подходит: латиница, цифры, точка, дефис, подчёркивание; 2–40 символов.`,
  alreadyRunning: (name: string) => `**${name}** уже работает.`,
  started: (name: string, text: string, lead: boolean, decisions: string) =>
    [
      `Запускаю **${name}**: ${text}.`,
      'Через полминуты он появится в офисе и поздоровается в чате.',
      lead
        ? 'Он главный: сообщения в чате без адресата уходят ему.'
        : `Писать ему — в чате, упомянув **${name}**.`,
      `Если он о чём-то спросит (например, доверять ли папке) — карточка придёт в ${decisions}.`,
    ].join('\n'),
  audit: (name: string, what: string, by: string, result: string) =>
    `запуск **${name}** (${what}, ${by}): ${result}`,
  auditEnable: (name: string, by: string, result: string) =>
    `включить **${name}** (${by}): ${result}`,
};

export const manage = {
  interruptInfo:
    '**Прервать работу моих агентов** — все твои агенты в проекте бросят текущее дело и коротко отчитаются в чате. Сессии не выключаются.',
  interrupt: 'Прервать работу моих агентов',
  pruneInfo: (names: string) => `**Убрать выключенных** — ${names}: пропадут из офиса насовсем.`,
  prune: (n: number) => `Убрать выключенных (${n})`,
  rigRestartInfo: (name: string) =>
    `**Перезапустить команду ${name}** — все места OpenRig перезапустятся и продолжат свои разговоры.`,
  rigDownInfo: (name: string) =>
    `**Выключить команду ${name}** — все места OpenRig завершат работу; разговоры сохранятся до следующего запуска.`,
  rigUpInfo: (name: string) => `**Запустить команду ${name}** — поднимет все места OpenRig.`,
  rigRestart: (name: string) => `Перезапустить команду ${name}`,
  rigDown: (name: string) => `Выключить команду ${name}`,
  rigUp: (name: string) => `Запустить команду ${name}`,
  footer:
    'Отдельного агента включают, перезапускают и выключают из его экрана: меню «Что у агента на экране» на доске.',
  interrupted: (names: string) => `Попросил прервать работу: ${names}.`,
  noneOnline: 'Твоих агентов сейчас нет в сети.',
  audit: (by: string, project: string, names: string) =>
    `прервать всех своих (${by}, ${project}): ${names || '—'}`,
};

export const prune = {
  none: 'Выключенных агентов у тебя нет.',
  ask: (names: string) =>
    `Убрать из офиса: **${names}**? Включить их кнопкой больше не получится; файлы проекта не трогаются.`,
  yes: 'Да, убрать',
  done: (n: number) => `Убрано: ${n}.`,
  failed: (list: string) => `Не вышло — ${list}`,
  removed: (name: string) => `${name} убран`,
  audit: (by: string, names: string) => `убраны выключенные (${by}): ${names}`,
};

export const rig = {
  noLink: 'Связи с OpenRig сейчас нет (сервис dis-hive для команды не запущен).',
  ownerOnly: (owner: string) => `Командой управляет её владелец (${owner}).`,
  ask: (down: boolean, name: string, busy: string) =>
    `${down ? 'Выключить' : 'Перезапустить'} команду **${name}**?${busy ? ` Сейчас работают: ${busy} — начатое действие прервётся.` : ''} Разговоры мест сохранятся.`,
  yes: (down: boolean): string => (down ? 'Да, выключить' : 'Да, перезапустить'),
  noSeats: 'В команде нет мест.',
  doing: (action: 'rig_up' | 'rig_down' | 'rig_restart', name: string) =>
    `${{ rig_up: 'Запускаю', rig_down: 'Выключаю', rig_restart: 'Перезапускаю' }[action]} команду **${name}**… это займёт до пары минут.`,
  done: (action: 'rig_up' | 'rig_down' | 'rig_restart', name: string) =>
    `Готово: команда **${name}** ${{ rig_up: 'запущена', rig_down: 'выключена', rig_restart: 'перезапущена' }[action]}.`,
  failed: (output: string) => `Не вышло.${output ? `\n\`\`\`\n${output}\n\`\`\`` : ''}`,
  audit: (name: string, action: string, by: string, ok: boolean) =>
    `команда ${name}: ${action} (${by}) — ${ok ? 'ок' : 'ошибка'}`,
};

/** Notes under a person's message: who it went to, who is switched off. */
export const route = {
  denied: {
    operator: 'нет права ставить задачи в проекте',
    owner: (owner: string) => `сессия ${owner}: задачи принимает только владелец`,
  },
  deniedLine: (agent: string, reason: string) => `⛔ ${agent}: ${reason}`,
  unknown: (names: string, online: string) =>
    `Агента ${names} нет в проекте. Сейчас на месте: ${online}.`,
  offline: (names: string, office: string) =>
    `${names} сейчас выключен — передам, когда включится. Включить можно в ${office}.`,
  meeting: '🗣 совещание',
  taskFallback: 'задача',
  officeFallback: 'офисе',
};
