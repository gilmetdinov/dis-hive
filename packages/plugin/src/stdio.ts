import type { Json } from './config.js';

export function write(message: Json): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

export function notify(method: string, params: Json): void {
  write({ jsonrpc: '2.0', method, params });
}
