import { describe, expect, it, vi } from 'vitest';
import { updateBoard } from '../src/board';

const gone = Object.assign(new Error('Unknown Message'), { code: 10008 });

describe('board in a channel', () => {
  it('connection lost: do not send a new one, return the error for a retry', async () => {
    const send = vi.fn(() => Promise.resolve('new'));
    const find = vi.fn(() => Promise.resolve('old'));
    const edit = () => Promise.reject(new Error('Connect Timeout Error'));
    await expect(updateBoard({ current: 'old', edit, find, send })).rejects.toThrow('Timeout');
    expect(send).not.toHaveBeenCalled();
  });

  it('board deleted: one new one; another one found: edit it', async () => {
    const send = vi.fn(() => Promise.resolve('new'));
    const edit = (m: string) => (m === 'old' ? Promise.reject(gone) : Promise.resolve());
    const none = () => Promise.resolve(undefined);
    expect(await updateBoard({ current: 'old', edit, find: none, send })).toBe('new');
    expect(send).toHaveBeenCalledTimes(1);
    const other = () => Promise.resolve('other');
    expect(await updateBoard({ current: undefined, edit, find: other, send })).toBe('other');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
