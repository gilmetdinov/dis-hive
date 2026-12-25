/** Goal with a budget, department grants: board and card lines. */
export const goals = {
  grantUsed: (spent: number, pct: number) => `~${spent}% из ${pct}%`,
  grantStopped: ' · ⏸ грант исчерпан',
  grantAsks: (pct: number) => ` · просит +${pct}%`,
  paused: '⏸ **бюджет исчерпан — агенты остановлены**',
  done: '✅ завершена',
  head: (title: string, owner: string, status: string) =>
    `🎯 **${title}** · ${owner}${status ? ` · ${status}` : ''}`,
  budget: (bar: string, spent: number, total: number, free: number) =>
    `бюджет \`${bar}\` ${spent}% из ${total}% недели · свободно для отделов ${free}%`,
  pending: (agent: string, people: string, pct: number) =>
    `· ${agent} (${people}): ждёт одобрения ${pct}%`,
  active: (agent: string, people: string, text: string) => `· ${agent} (${people}): ${text}`,
  noGrant: (list: string) => `-# без гранта: ${list}`,
  notCounted: '-# Расход пока не посчитан: цифры придут от сервиса запуска после работы агентов.',
};
