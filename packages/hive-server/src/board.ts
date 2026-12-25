/**
 * A board is one bot message that it edits (office, limits). A new message is sent only when
 * Discord has confirmed the old one is gone: a dropped connection or server error is no reason to
 * multiply boards; the edit is retried later.
 */

/** Discord replied that the message no longer exists (10008 Unknown Message). */
export function messageGone(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 10008;
}

/**
 * Update the board and return its message. `find` looks for the board in the channel (and removes
 * extras): after a dropped connection the last send may have arrived though we saw no reply.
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
