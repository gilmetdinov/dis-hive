import { en } from './en/index.js';
import { ru } from './ru/index.js';

export { coded, renderCode } from './codes.js';
export { CodedError, said } from './said.js';
export type { Said } from './said.js';
export type { Code, CodeParams, CodeTexts, Coded } from './codes.js';
export { enPlural, roundPct, ruPlural } from './plural.js';

/** Языки сервера: один на весь сервер, хранится в состоянии Hub. */
export const LANGUAGES = ['ru', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];

export type Messages = typeof ru;

const DICTIONARIES: Record<Language, Messages> = { ru, en };

export function messages(language: Language): Messages {
  return DICTIONARIES[language];
}

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

/**
 * Язык сервера из приветствия Hub. Hub, который язык не присылает, старше перевода — его сервер
 * русский: без этого агенты с английскими подсказками писали бы людям по-английски.
 */
export function welcomeLanguage(value: unknown): Language {
  return isLanguage(value) ? value : 'ru';
}

/** Как язык называется для агентов: их тексты английские, язык сервера они берут отсюда. */
export const LANGUAGE_NAME_FOR_AGENTS: Record<Language, string> = {
  ru: 'Russian',
  en: 'English',
};

/** Значения одного поля словаря на всех языках: так находят свои же сообщения и каналы. */
export function inAllLanguages<T>(pick: (m: Messages) => T): T[] {
  return LANGUAGES.map((language) => pick(DICTIONARIES[language]));
}

/** Все имена каждого канала продукта (на любом языке сервера): так каналы узнаются после смены языка. */
export function knownChannelNames(): { [K in keyof Messages['channels']]: string[] } {
  const keys = Object.keys(ru.channels) as Array<keyof Messages['channels']>;
  return Object.fromEntries(keys.map((key) => [key, inAllLanguages((m) => m.channels[key])])) as {
    [K in keyof Messages['channels']]: string[];
  };
}
