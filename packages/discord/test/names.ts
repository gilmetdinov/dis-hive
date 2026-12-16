import type { ChannelNames } from '../src/index';

/** Имена каналов на двух языках: пакет языков не знает, их передаёт хозяин. */
export const RU: ChannelNames = {
  work: 'чат',
  office: 'офис',
  decisions: 'решения',
  docs: 'документы',
  voice: 'голос',
  journal: 'журнал',
  limits: 'лимиты',
};

export const EN: ChannelNames = {
  work: 'chat',
  office: 'office',
  decisions: 'decisions',
  docs: 'docs',
  voice: 'voice',
  journal: 'hive-log',
  limits: 'hive-limits',
};
