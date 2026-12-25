import type { CodeTexts } from '../codes.js';

/** Voice channel: what the bot writes to the conversation thread and what it says. */
export const voice = {
  /** Whisper recognition and synthesis language code. */
  speech: 'ru',
  ended: '🎙 Разговор закончен.',
  started: (channelId: string, lead: string | undefined) =>
    `🎙 Голосовой разговор в <#${channelId}> — расшифровка в треде. Отвечает ${lead ? `**${lead}**` : 'агент, к которому обратились по имени'}.`,
  threadName: (time: string) => `🎙 голос · ${time} UTC`,
  someone: 'кто-то',
  greeting: {
    ready: (lead: string) => `На связи. Говорите — передаю ${lead}.`,
    away: (lead: string) => `Я здесь, но ${lead} сейчас не в сети.`,
    noLead: 'Слушаю. Слушатель проекта не назначен — обращайтесь к агенту по имени.',
  },
  unrouted: (name: string, text: string) =>
    `-# 🎙 ${name} (никому не передано — назови агента по имени): ${text}`,
  heard: (name: string, text: string) => `🎙 **${name}**: ${text}`,
  offline: (names: string) => `${names} сейчас не в сети, передам, когда подключится.`,
  noModel: (file: string) =>
    `🎙 Озвучки на этом языке нет (не найден файл модели ${file}), поэтому отвечаю текстом в этом треде.`,
  /** Whisper hint: conversation style and vocabulary. */
  vocabulary: {
    call: (project: string) => `Рабочий созвон проекта ${project}.`,
    agents: (names: string) => `Агенты: ${names}.`,
    terms:
      'Лид, отдел, тред, коммит, деплой, ревью, баг, фича, билд, релиз, бэкенд, фронтенд, геймдизайн, левел-дизайн, ассеты, спрайты, Discord, Claude, Codex.',
  },
};

/** Texts that connections send by code (see `codes.ts`). */
export const codes: CodeTexts = {
  'host.started': (p: { name: string; cwd: string }) => `${p.name} запускается в ${p.cwd}`,
  'host.resumed': (p: { name: string }) => `${p.name} снова запущен (тот же разговор)`,
  'host.restarting': (p: { name: string }) => `${p.name} перезапускается (тот же разговор)`,
  'host.shutdown': (p: { name: string }) => `${p.name} выключен`,
  'host.forgotten': (p: { name: string }) => `${p.name} убран`,
  'host.keySent': () => 'ответ отправлен',
  'host.effortRestart': (p: { level: string }) =>
    `эффорт ${p.level}: перезапускаю (тот же разговор)`,
  'host.effortNext': (p: { level: string }) => `эффорт ${p.level} — со следующего запуска`,
  'host.noProject': () => 'проект ещё не известен',
  'host.alreadyRunning': (p: { name: string }) => `${p.name} уже запущен`,
  'host.noFolder': () => 'не знаю папку проекта — укажи её в форме запуска',
  'host.noDir': (p: { path: string }) => `нет папки ${p.path}`,
  'host.noSession': (p: { name: string }) => `сессии ${p.name} нет у сервиса запуска`,
  'host.needOption': () => 'нужен вариант ответа',
  'host.unsupported': (p: { action: string }) => `сервис запуска не умеет ${p.action}`,
  'host.whyWindows': () => 'на Windows запуск агентов из Discord пока не поддерживается',
  'host.whyNoTmux': () => 'не установлен tmux (brew install tmux)',
  'host.closed': (p: { dept: string; count: number }) =>
    `отдел ${p.dept} закрыт: остановлено сессий — ${p.count}`,
  'host.wtRemoved': (p: { path: string }) => `worktree ${p.path} удалён`,
  'host.wtGone': (p: { path: string }) => `worktree ${p.path} уже нет`,
  'host.wtProtected': (p: { path: string }) =>
    `${p.path} — главный или заблокированный worktree, не трогаю`,
  'host.wtBusy': (p: { path: string }) =>
    `в ${p.path} ещё что-то работает (или проверить не вышло) — не удаляю`,
  'host.wtGit': (p: { path: string; error: string }) => `git не смог удалить ${p.path}: ${p.error}`,
  'seat.pressed': () => 'нажато',
  'seat.chosen': (p: { key: string }) => `выбран вариант ${p.key}`,
  'seat.noTerminal': () => 'терминал сессии недоступен (сессия не в tmux/herdr)',
  'seat.startedByHuman': () => 'эту сессию запускал человек — перезапусти её в терминале',
  'seat.restartingSelf': (p: { name: string }) => `перезапускаюсь (${p.name})`,
  'seat.restartingOther': (p: { name: string }) => `перезапускаю ${p.name} (та же сессия)`,
  'seat.notInRegistry': (p: { name: string }) =>
    `сессии ${p.name} нет в реестре (её запускал человек в терминале?)`,
  'seat.unsupported': (p: { action: string }) => `действие ${p.action} здесь не поддерживается`,
  'seat.screenViaTranscript': () => '(экрана нет — последние шаги по транскрипту)',
  'seat.noScreen': (p: { harness: string; windows: number }) =>
    `(экран сессии недоступен: ${p.harness}${p.windows ? ', Windows' : ''})`,
  'seat.recentCalls': (p: { calls: string }) => `последние вызовы: ${p.calls}`,
  'rig.queued': () => '⏳ место занято, доставлю позже',
  'rig.undelivered': () => '⚠️ не доставлено: место недоступно более 30 минут',
  'rig.pressed': () => 'нажато',
  'rig.chosen': (p: { key: string }) => `выбран вариант ${p.key}`,
  'rig.needOption': () => 'нужен вариант ответа',
  'rig.useTeamButtons': (p: { action: string }) =>
    `место OpenRig: «${p.action}» — через кнопки команды в «Управлении»`,
  'rig.noSeat': (p: { agent: string }) => `нет места для ${p.agent}`,
  'rig.interrupted': () => '_(ход прерван)_',
  'rig.waiting': () => 'ждёт ответа',
  'dialog.trust': () => 'доверять ли папке проекта',
  'dialog.choice': () => 'выбор в терминале',
  'dialog.terminal': () => 'диалог в терминале',
  'act.waitMessages': () => 'ждёт сообщений',
  'act.post': () => 'пишет в Discord',
  'act.ask': () => 'задаёт вопрос',
  'act.sendAgent': () => 'пишет другому агенту',
  'act.spawn': () => 'запускает отдел',
  'act.discord': () => 'работает с Discord',
  'act.read': (p: { file: string }) => `читает ${p.file}`,
  'act.edit': (p: { file: string }) => `правит ${p.file}`,
  'act.write': (p: { file: string }) => `пишет ${p.file}`,
  'act.bash': (p: { what: string }) => `выполняет: ${p.what}`,
  'act.grep': (p: { what: string }) => `ищет «${p.what}»`,
  'act.glob': (p: { what: string }) => `ищет файлы ${p.what}`,
  'act.delegate': (p: { what: string }) => `поручил помощнику: ${p.what}`,
  'act.webSearch': (p: { what: string }) => `ищет в интернете «${p.what}»`,
  'act.webFetch': (p: { what: string }) => `читает ${p.what}`,
  'act.todo': () => 'обновляет план',
  'act.tool': (p: { name: string }) => `инструмент ${p.name}`,
  'act.thinking': () => 'думает',
  'act.reading': () => 'читает сообщение',
  'act.working': () => 'работает',
  'act.subagent': () => 'субагент',
};
