import { coded, renderCode, type Code, type Coded, type Params } from './codes.js';
import { en } from './en/index.js';

/**
 * Phrase for a person: a code with parameters (Hub says it in server language) plus English
 * fallback.
 */
export interface Said<K extends Code = Code> {
  text: string;
  coded: Coded<K>;
}

export function said<K extends Code>(code: K, params: Params<K>): Said<K> {
  return { text: renderCode(en.codes, code, params) ?? code, coded: coded(code, params) };
}

/** Error with a code: a person gets it in their language; the log and an old Hub, in English. */
export class CodedError<K extends Code = Code> extends Error {
  readonly coded: Coded<K>;
  constructor(code: K, params: Params<K>) {
    super(said(code, params).text);
    this.coded = { code, params };
  }
}
