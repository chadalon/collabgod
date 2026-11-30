// ESLint for the product's TypeScript and the build scripts. The repository root's
// eslint.config.mjs loads this file; run it with `npm run lint` there.
//
// Type-aware rules read each package's own tsconfig.json, through TypeScript 6:
// typescript-eslint needs TypeScript's compiler API, which TypeScript 7 (the
// workspace's compiler) does not have. That is why these tools live in their own
// folder with their own lockfile (tools/lint/README.md).

import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// A path, not URL.pathname, which is /C:/... on Windows and keeps %20 for a space.
const root = fileURLToPath(new URL('../..', import.meta.url));

export default tseslint.config(
  {
    ignores: ['spikes/**', 'tools/lint/node_modules/**', '**/dist/**', 'build/**', 'build-*/**', 'coverage/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: root,
      },
    },
    rules: {
      // Numbers and booleans in a template read as what they are.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true, allowBoolean: true }],
      // `() => doSomething()` returning void is the usual way to write a callback.
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
      // A leading underscore marks a name that is unused on purpose.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Tests build broken project files and messages on purpose, so they may reach into
    // untyped JSON and assert that a value is there. Product code may not.
    files: ['packages/*/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-dynamic-delete': 'off',
      // Fakes keep the async signature of what they stand in for.
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    // The build scripts and the packages' build.mjs run in Node and are in no tsconfig.
    files: ['**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
);
