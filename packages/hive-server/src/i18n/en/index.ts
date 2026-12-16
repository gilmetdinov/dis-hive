import type { ru } from '../ru/index.js';
import { alert, ask, docs, goal, grant, permission, review } from './cards.js';
import { ctl, effort, launch, manage, peek, prune, rig, route } from './control.js';
import { depts } from './depts.js';
import { goals } from './goals.js';
import { limits } from './limits.js';
import { office } from './office.js';
import { channels, commands, common, language, project, reasons } from './server.js';
import { codes, voice } from './voice.js';
import { restore, state } from './restore.js';

/** Английский словарь: тип берётся у русского, поэтому пропущенный ключ или другие параметры не соберутся. */
export const en: typeof ru = {
  channels,
  commands,
  common,
  language,
  project,
  reasons,
  office,
  goals,
  depts,
  limits,
  ask,
  permission,
  docs,
  review,
  grant,
  goal,
  alert,
  ctl,
  peek,
  effort,
  launch,
  manage,
  prune,
  rig,
  route,
  voice,
  codes,
  restore,
  state,
};
