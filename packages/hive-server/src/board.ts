/**
 * Доска — одно сообщение бота, которое он правит (офис, лимиты). Новое сообщение шлём, только
 * когда Discord подтвердил, что старого нет: обрыв связи или ошибка сервера — не повод
 * плодить доски, правку повторяют позже.
 */

/** Discord ответил, что сообщения больше нет (10008 Unknown Message). */
export function messageGone(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 10008;
}

/**
 * Обновить доску и вернуть её сообщение. `find` ищет доску в канале (и убирает лишние): после
 * обрыва связи прошлая отправка могла дойти, хотя ответа мы не увидели.
 */
export async function updateBoard<M>(board: {
  current: M | undefined;
  edit: (message: M) => Promise<unknown>;
  find: () => Promise<M | undefined>;
  send: () => Promise<M>;
}): Promise<M> {
  for (const get of [() => Promise.resolve(board.current), board.find]) {
    const message = await get();
    if (!message) continue;
    try {
      await board.edit(message);
      return message;
    } catch (error) {
      if (!messageGone(error)) throw error;
    }
  }
  return board.send();
}
