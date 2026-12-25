/** Number with a word: Russian forms (1 сотрудник, 2 сотрудника, 5 сотрудников — staff member). */
export function ruPlural(n: number, one: string, few: string, many: string): string {
  const d = n % 10;
  const h = n % 100;
  const word = d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many;
  return `${n} ${word}`;
}

/** Number with a word: English forms (1 member, 2 members). */
export function enPlural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Number without extra zeros: below 10 one decimal place, above that an integer. */
export function roundPct(n: number): number {
  return n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
}
