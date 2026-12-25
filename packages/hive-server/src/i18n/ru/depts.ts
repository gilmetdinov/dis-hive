import { ruPlural } from '../plural.js';

/** Department closing and the worktrees they left behind. */
export const depts = {
  reason: {
    goal_done: 'владелец завершил задачу',
    lead: 'закрыл лид',
    human: 'закрыт из офиса',
    grant_over: 'грант исчерпан и не продлён за 30 минут',
    dead: 'все сессии лежали дольше 15 минут',
    orphan: 'нет открытой задачи или гранта',
  },
  /** Summary in the department thread. */
  summary: (dept: string, reason: string, stopped: number, details: string) =>
    `🏁 Отдел **${dept}** закрыт: ${reason}. Остановлено: ${ruPlural(stopped, 'сессия', 'сессии', 'сессий')}.${details ? `\n${details}` : ''}`,
  summaryPart: (dept: string, names: string, reason: string) =>
    `🏁 Из отдела **${dept}** закрыты: ${names} (${reason}).`,
  removed: (list: string) => `Удалены чистые worktree: ${list}.`,
  kept: (n: number) =>
    `С работой ${ruPlural(n, 'остался', 'остались', 'осталось')} worktree: ${n} — решение в «решениях».`,
  button: 'Закрыть отдел',
  confirm: (dept: string, people: string) =>
    `Закрыть отдел **${dept}** (${people})? Живым дам до 2 минут закоммитить и отчитаться, потом сессии остановятся и уйдут из офиса. Чистые влитые worktree удалятся, с работой — спрошу тебя.`,
  confirmYes: 'Да, закрыть',
  closing: (dept: string) =>
    `Закрываю отдел **${dept}**: до 2 минут на сохранение работы, итог будет в его треде.`,
  notDept: (name: string) => `**${name}** — не сотрудник отдела: так закрываются только отделы.`,
  audit: {
    requested: (dept: string, reason: string, by: string) =>
      `закрытие отдела **${dept}**: ${reason}${by ? ` (${by})` : ''}`,
    done: (dept: string, stopped: number, removed: number, kept: number) =>
      `отдел **${dept}** закрыт: сессий ${stopped}, worktree удалено ${removed}, оставлено ${kept}`,
    failed: (dept: string, error: string, attempts: number) =>
      `отдел **${dept}** не закрылся (попытка ${attempts}): ${error}`,
    worktree: (path: string, verdict: string, by: string) => `worktree ${path}: ${verdict} (${by})`,
  },
  wt: {
    card: (owner: string, dept: string, path: string, branch: string, what: string) =>
      `🌿 <@${owner}>, отдел **${dept}** закрыт, а в его worktree осталась работа.\n\`${path}\`${branch ? ` · ветка \`${branch}\`` : ''}\n${what}`,
    changed: (n: number) => `изменено ${ruPlural(n, 'файл', 'файла', 'файлов')}`,
    untracked: (n: number) =>
      `${ruPlural(n, 'новый файл', 'новых файла', 'новых файлов')} не в git`,
    unmerged: (n: number) =>
      `${ruPlural(n, 'коммит', 'коммита', 'коммитов')} нет ни в одной другой ветке`,
    busy: 'там ещё что-то запущено',
    keep: 'Оставить',
    remove: 'Удалить',
    confirm: (path: string, what: string) =>
      `Удалить \`${path}\` вместе с веткой? Пропадёт: ${what}. Это не отменить.`,
    confirmYes: 'Да, удалить — работа пропадёт',
    kept: (by: string) => `📌 оставлен — ${by}`,
    removed: (by: string) => `🗑 удалён — ${by}`,
    gone: 'Эта карточка уже закрыта.',
    ownerOnly: (owner: string) => `Решает владелец отдела (${owner}).`,
    hostOffline: 'Сервис запуска владельца не на связи — попробуй, когда он подключится.',
    verdictKept: 'оставлен',
    verdictRemoved: 'удалён',
  },
};
