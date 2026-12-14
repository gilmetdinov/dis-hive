export type CheckStatus = 'OK' | 'WARN' | 'FAIL';

export interface CheckResult {
  /** Что проверяли, например `bridge.yaml` или `claude`. */
  name: string;
  status: CheckStatus;
  detail?: string;
  /** Что сделать, если не OK (spec 8.5, S3). */
  fix?: string;
}

/**
 * Одна строка на проверку: `OK/WARN/FAIL + что сделать`.
 * Формат стабилен: doctor и healthcheck Docker смотрят на код возврата, а не на текст.
 */
export function formatCheck(check: CheckResult): string {
  const label = check.status.padEnd(4, ' ');
  const detail = check.detail === undefined ? '' : ` — ${check.detail}`;
  const fix = check.status !== 'OK' && check.fix !== undefined ? ` → ${check.fix}` : '';
  return `${label} ${check.name}${detail}${fix}`;
}

export interface DoctorReport {
  checks: CheckResult[];
  text: string;
  exitCode: number;
}

export function buildReport(
  checks: CheckResult[],
  options: { quiet?: boolean } = {},
): DoctorReport {
  const failed = checks.some((check) => check.status === 'FAIL');
  const visible = options.quiet === true ? checks.filter((check) => check.status !== 'OK') : checks;
  return {
    checks,
    text: visible.map(formatCheck).join('\n'),
    exitCode: failed ? 1 : 0,
  };
}
