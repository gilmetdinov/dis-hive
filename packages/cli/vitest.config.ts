import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^bridge$/,
        replacement: fileURLToPath(new URL('../bridge/src/index.ts', import.meta.url)),
      },
      {
        find: /^hub$/,
        replacement: fileURLToPath(new URL('../hub/src/index.ts', import.meta.url)),
      },
      {
        find: /^core$/,
        replacement: fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
      },
      {
        find: /^protocol$/,
        replacement: fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
      },
    ],
  },
});
