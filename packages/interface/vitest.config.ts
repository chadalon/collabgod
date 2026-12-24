import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Vitest makes a CSS import empty unless it is listed here, ?raw included; test/css.test.ts
    // reads the product's CSS as text.
    css: { include: [/\.css($|\?)/] },
  },
});
