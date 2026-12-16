import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { DeliveredMessage } from './wire.js';

/** Вложения из Discord: скачать в ~/.dis-hive/inbox/<msg>/ и дать агенту строки с путями. */
export async function downloadAttachments(
  msg: DeliveredMessage,
  root = join(homedir(), '.dis-hive', 'inbox'),
): Promise<string> {
  if (!msg.attachments?.length) return '';
  const dir = join(root, msg.id.replace(/[^\w-]/g, ''));
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (const file of msg.attachments) {
    if (file.size > 25 * 1024 * 1024) {
      lines.push(`- ${file.name}: over 25 MB, not downloaded (${file.url})`);
      continue;
    }
    try {
      const response = await fetch(file.url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(String(response.status));
      const path = join(dir, safeName(file.name));
      writeFileSync(path, Buffer.from(await response.arrayBuffer()));
      lines.push(`- ${path} (${file.contentType ?? 'file'}, ${Math.ceil(file.size / 1024)} KB)`);
    } catch (error) {
      lines.push(
        `- ${file.name}: download failed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  return `\nAttachments (downloaded locally — open the file, look at images):\n${lines.join('\n')}`;
}

export function safeName(name: string): string {
  return (
    basename(name)
      .replace(/[^\p{L}\p{N}._ -]/gu, '_')
      .slice(0, 120) || 'file'
  );
}
