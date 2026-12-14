import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^protocol$/,
        replacement: fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
      },
    ],
  },
});
