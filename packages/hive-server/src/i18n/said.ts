import { coded, renderCode, type Code, type Coded, type Params } from './codes.js';
import { en } from './en/index.js';

/** Фраза для человека: код с параметрами (Hub скажет на языке сервера) и английский текст рядом — запасной. */
export interface Said<K extends Code = Code> {
  text: string;
  coded: Coded<K>;
}

export function said<K extends Code>(code: K, params: Params<K>): Said<K> {
  return { text: renderCode(en.codes, code, params) ?? code, coded: coded(code, params) };
}

/** Ошибка с кодом: до человека доходит словами его языка, в логе и у старого Hub — по-английски. */
export class CodedError<K extends Code = Code> extends Error {
  readonly coded: Coded<K>;
  constructor(code: K, params: Params<K>) {
    super(said(code, params).text);
    this.coded = { code, params };
  }
}
