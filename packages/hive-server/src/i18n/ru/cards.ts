/** Cards in "decisions": questions, permissions, review, goals, grants, alerts. */
export const ask = {
  head: (agent: string, owner: string, question: string) =>
    `❔ **${agent}** спрашивает (<@${owner}>):\n${question}`,
  answered: (answer: string, by: string) => `✅ **${answer}** — ${by}`,
};

export const permission = {
  head: (agent: string, owner: string, what: string, preview: string) =>
    `🟡 **${agent}** просит разрешения (<@${owner}>): ${what}${preview}`,
  hint: 'Запретишь — агент не выполнит это действие и спросит, как быть дальше.',
  allow: 'Разрешить',
  deny: 'Запретить',
  allowed: (by: string) => `✅ разрешено — ${by}`,
  denied: (by: string) => `⛔ запрещено — ${by}`,
  audit: (allow: boolean, agent: string, tool: string, by: string) =>
    `разрешение ${allow ? 'дано' : 'не дано'}: **${agent}** — ${tool} (${by})`,
};

export const docs = {
  /** Document statuses: the icon in the title and thread name. */
  status: {
    fresh: '',
    review: 'на приёмке',
    redo: 'на доработке',
    ok: 'принят',
    no: 'отклонён',
    old: 'устарел — есть новая версия',
  },
  threadName: (title: string) => `📄 ${title}`,
  chatLine: (title: string, url: string) => `📄 ${title} → ${url}`,
  teamThreadHead: (dept: string, people: string) =>
    `👥 Отдел **${dept}** (${people}) — внутренняя переписка в треде. Напиши туда — увидят все сотрудники.`,
  teamThreadName: (dept: string) => `👥 отдел ${dept}`,
  mirrorNote: (to: string, text: string) => `📝 к сведению **${to}**: ${text}`,
};

export const review = {
  card: (agent: string, owner: string, summary: string) =>
    `🧾 **${agent}** сдаёт на приёмку (<@${owner}>):\n${summary}`,
  accept: 'Принять',
  redo: 'Доработать',
  reject: 'Отклонить',
  modalRedo: 'Что доработать',
  modalNo: 'Почему отклоняем',
  modalLabel: 'Замечания агенту',
  verdict: {
    ok: '✅ принято',
    redo: '🔁 на доработку',
    no: '❌ отклонено',
  },
  result: (verdict: string, by: string, note: string) =>
    `${verdict} — ${by}${note ? `:${note}` : ''}`,
  audit: {
    submitted: (agent: string, project: string) =>
      `приёмка: **${agent}** (${project}) сдаёт работу`,
    decided: (agent: string, verdict: string, by: string) =>
      `приёмка **${agent}**: ${verdict} (${by})`,
  },
};

export const grant = {
  card: (
    agent: string,
    what: string,
    title: string,
    owner: string,
    reason: string,
    brief: string,
    free: number,
    total: number,
    spent: number,
  ) =>
    `💳 **${agent}** просит ${what} из задачи «${title}» (<@${owner}>)\nЗачем: ${reason}${brief}\n-# В бюджете задачи свободно ${free}% из ${total}%, потрачено ${spent}%.`,
  extension: (pct: number, dept: string, current: number, spent: number, joining: string) =>
    `прибавку **+${pct}%** отделу **${dept}** (сейчас ${current}%, потрачено ~${spent}%)${joining}`,
  extensionJoining: (people: string, total: number) => ` и ещё **${people}** (станет ${total})`,
  existing: (pct: number, dept: string, people: string) =>
    `грант **${pct}%** отделу **${dept}** (${people}, уже работает, продолжит в том же разговоре)`,
  fresh: (dept: string, people: string, model: string, effort: string, pct: number) =>
    `отдел **${dept}** · **${people}** × ${model}${effort ? ` · ${effort}` : ''} · грант **${pct}%** на всех`,
  briefLabel: (text: string, split: string) => `\nЗадание: ${text}${split}`,
  approve: 'Одобрить',
  deny: 'Отклонить',
  denied: (by: string) => `❌ отклонено — ${by}`,
  approved: (by: string) => `✅ одобрено — ${by}`,
  closed: 'Заявка уже закрыта.',
  audit: {
    requested: (agent: string, what: string, project: string) =>
      `грант: ${agent} просит ${what} (${project})`,
    approved: (dept: string, pct: number, by: string, people: number, failed: string) =>
      `грант ${dept} ${pct}% одобрен (${by}): сотрудников ${people}${failed ? `, не запустились — ${failed}` : ''}`,
  },
};

export const goal = {
  warn: (title: string, spent: number, total: number, owner: string) =>
    `🎯 «${title}»: потрачено ${spent}% из ${total}% недели (<@${owner}>).`,
  over: (title: string, total: number, spent: number, owner: string) =>
    `⏸ «${title}»: бюджет ${total}% недели израсходован (${spent}%) — твои агенты в проекте остановлены (<@${owner}>).`,
  grantOver: (dept: string, pct: number, minutes: number) =>
    `⏸ Отдел **${dept}** исчерпал грант ${pct}% и остановлен. Не продлят за ${minutes} мин — отдел закроется.`,
  add10: '+10% бюджета',
  add20: '+20%',
  finish: 'Завершить задачу',
  closed: 'Задача уже закрыта.',
  closedBy: (by: string) => `🏁 задача закрыта — ${by}`,
  raised: (add: number, total: number, by: string) => `💳 бюджет +${add}% → ${total}% — ${by}`,
  none: [
    'Открытой задачи у тебя нет.',
    'Расскажи лиду, что делаем, — в чате, голосом, эскизами, в несколько сообщений. Он соберёт из этого задачу с планом и бюджетом (супер-грант) и пришлёт в «решения» на утверждение.',
    '-# Можно открыть и вручную — кнопкой ниже.',
  ].join('\n'),
  openManual: 'Открыть вручную',
  membersOnly: 'Открыть задачу могут участники проекта.',
  formTitle: 'Задача и бюджет',
  formTitleField: 'Что делаем (коротко)',
  formBrief: 'ТЗ или ссылка на него (можно пусто)',
  budgetLabel: 'Бюджет — % недельного лимита Claude',
  budgetHint: 'Сколько недели можно потратить на эту задачу всем твоим агентам.',
  budgetInvalid: 'Бюджет — число от 1 до 100 (% недельного лимита).',
  alreadyOpen: 'У тебя уже есть открытая задача в этом проекте — кнопка «Задача» в офисе.',
  alreadyOpenShort: 'У тебя уже есть открытая задача в этом проекте.',
  opened: (title: string, pct: number) =>
    `🎯 Задача **${title}** открыта, бюджет ${pct}% недели. Отделы — только с твоего одобрения в «решениях»; кончится бюджет — твои агенты остановятся.`,
  proposal: (
    agent: string,
    title: string,
    pct: number,
    owner: string,
    summary: string,
    plan: string,
    links: string,
  ) =>
    `🎯 **${agent}** предлагает задачу «**${title}**» — бюджет **${pct}%** недели (<@${owner}>)\n${summary}${plan}${links}`,
  proposalPlan: (plan: string) => `\n**План:** ${plan}`,
  approveBudget: (pct: number) => `Утвердить ${pct}%`,
  otherBudget: 'Другой бюджет',
  notThat: 'Не так',
  modalEdit: 'Утвердить с другим бюджетом',
  modalNo: 'Что не так',
  commentLead: 'Комментарий лиду (можно пусто)',
  commentFix: 'Что поправить',
  sentBack: (by: string, comment: string) => `↩️ на доработку — ${by}: ${comment}`,
  accepted: (pct: number, by: string, comment: string) =>
    `✅ утверждено: ${pct}% недели — ${by}${comment ? `: ${comment}` : ''}`,
  audit: {
    over: (title: string, project: string) =>
      `бюджет «${title}» исчерпан — агенты остановлены (${project})`,
    result: (title: string, result: string) => `задача «${title}»: ${result}`,
    opened: (title: string, pct: number, owner: string, project: string) =>
      `задача «${title}» открыта: бюджет ${pct}% (${owner}, ${project})`,
    proposed: (agent: string, title: string, pct: number) =>
      `${agent} предлагает задачу «${title}» (${pct}%)`,
  },
};

export const alert = {
  waiting: (agent: string, owner: string) =>
    `🟡 **${agent}** ждёт твоего ответа в терминале (<@${owner}>)`,
  crashed: (agent: string, owner: string) => `🔴 **${agent}** упал (<@${owner}>)`,
  starting: (agent: string, owner: string) =>
    `🟡 **${agent}** запускается и спрашивает (<@${owner}>)`,
  resumed: '✅ продолжил работу',
  answered: '✅ ответ дан',
  audit: (waiting: boolean, agent: string, project: string) =>
    `${waiting ? 'ждёт ответа' : 'упал'}: **${agent}** (${project})`,
  /** The skipped middle of a long request in a card. */
  clipped: (n: number) => `… пропущено ${n} симв. …`,
};
