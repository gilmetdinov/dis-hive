/** Cards after a Hub restart and state file errors. */
export const restore = {
  /** A card button was pressed, but the asking session is gone (closed or restarted). */
  sessionGone: (agent: string) =>
    `Сессия **${agent}**, которая это спросила, уже завершена — ответ некому передать.`,
  /** The agent name is now taken by another person's agent. */
  ownerChanged: (agent: string) =>
    `Имя **${agent}** теперь у агента другого человека — ответ ему не передаётся.`,
  /** The agent asked the same question again: answer on the new card. */
  askedAgain: (link: string) => `Агент спросил это заново — ответьте на новой карточке: ${link}`,
  /** Line on the old card when a new one appeared. */
  askedAgainLine: (link: string) => `↪️ спросил заново: ${link}`,
  /** Line on the card when the session that asked has ended. */
  sessionGoneLine: '⚪ сессия завершена — ответ уже не нужен',
  answeredBy: (by: string) => `Здесь уже ответил ${by}.`,
  /** The Hub no longer remembers the card: older than the decision retention period. */
  expired: (days: number) =>
    `Эта карточка устарела: решения по карточкам хранятся ${days} дн. Если вопрос ещё нужен, агент задаст его заново.`,
  /** Answer recorded, the agent is offline right now. */
  queued: (agent: string) => `-# **${agent}** сейчас не на связи — передадим, когда подключится.`,
};

/** Hub state files: texts for the installation owner (console and log). */
export const state = {
  corrupt: (file: string, copy: string, error: string) =>
    `Файл состояния dis-hive ${file} повреждён (${error}). Копия сохранена: ${copy}. Hub остановлен и файл не тронут: восстановите его из копии или резервной копии и запустите снова.`,
  newer: (file: string, version: number) =>
    `Файл состояния ${file} записан более новой версией dis-hive (формат ${version}). Обновите dis-hive; файл не тронут.`,
  locked: (file: string, holder: string) =>
    `Файл состояния ${file} занят другим процессом (${holder}). Повторите через несколько секунд.`,
  runtimeCorrupt: (file: string, copy: string) =>
    `Файл оперативного состояния ${file} повреждён и отложен в ${copy}; Hub продолжает без него: очередь писем, вопросы и карточки до перезапуска не восстановлены.`,
};
