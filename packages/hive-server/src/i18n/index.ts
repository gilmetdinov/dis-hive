import { en } from './en/index.js';
import { ru } from './ru/index.js';

export { coded, renderCode } from './codes.js';
export { CodedError, said } from './said.js';
export type { Said } from './said.js';
export type { Code, CodeParams, CodeTexts, Coded } from './codes.js';
export { enPlural, roundPct, ruPlural } from './plural.js';

/** Server languages: one for the whole server, kept in the Hub state. */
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
 * Server language from the Hub greeting. A Hub that sends none predates translation, so its server
 * is Russian: otherwise agents with English hints would write to people in English.
 */
export function welcomeLanguage(value: unknown): Language {
  return isLanguage(value) ? value : 'ru';
}

/** What the language is called for agents: their texts are English, the server language is here. */
export const LANGUAGE_NAME_FOR_AGENTS: Record<Language, string> = {
  ru: 'Russian',
  en: 'English',
};

/** Values of one dictionary field in all languages: to find our own messages and channels. */
export function inAllLanguages<T>(pick: (m: Messages) => T): T[] {
  return LANGUAGES.map((language) => pick(DICTIONARIES[language]));
}

/**
 * All names of each product channel (in any server language): found even after a language change.
 */
export function knownChannelNames(): { [K in keyof Messages['channels']]: string[] } {
  const keys = Object.keys(ru.channels) as Array<keyof Messages['channels']>;
  return Object.fromEntries(keys.map((key) => [key, inAllLanguages((m) => m.channels[key])])) as {
    [K in keyof Messages['channels']]: string[];
  };
}
