/** Число со словом: русские формы (1 сотрудник, 2 сотрудника, 5 сотрудников). */
export function ruPlural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const h = n % 100;
  const word = d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many;
  return `${n} ${word}`;
}

/** Число со словом: английские формы (1 member, 2 members). */
export function enPlural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Число без лишних нулей: до 10 — один знак после запятой, дальше — целое. */
export function roundPct(n: number): number {
  return n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
}
