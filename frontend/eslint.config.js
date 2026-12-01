// Correctness gate for the React app.
//
// Vite bundles a file that references an undeclared variable without
// complaint; the mistake only surfaces in the browser as
// "ReferenceError: x is not defined" behind the page's error boundary
// (e.g. `colorBgMap` on Rate Cards after PR #58 removed its declaration).
// These rules turn that whole class of runtime crash into a failed
// `npm run build`, locally, in CI and in the Docker image build.
//
// Only rules whose violation is a real runtime defect are errors. Style is
// deliberately out of scope so the gate stays green on real code.
import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  { ignores: ['dist/**', 'node_modules/**', '*.cjs'] },
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser },
    },
    settings: { react: { version: 'detect' } },
    plugins: { react, 'react-hooks': reactHooks },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      // Undeclared identifiers: the colorBgMap class of crash.
      'no-undef': 'error',
      'react/jsx-no-undef': ['error', { allowGlobals: false }],
      // Lets no-undef / no-unused-vars see identifiers used only in JSX.
      'react/jsx-uses-vars': 'error',
      'react/jsx-uses-react': 'error',
      // Other definite runtime defects.
      'no-const-assign': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-dupe-class-members': 'error',
      'no-func-assign': 'error',
      'no-import-assign': 'error',
      'no-obj-calls': 'error',
      'no-unsafe-negation': 'error',
      'no-unsafe-finally': 'error',
      'no-self-assign': 'error',
      'getter-return': 'error',
      'valid-typeof': 'error',
      'use-isnan': 'error',
      'react/jsx-key': ['error', { checkFragmentShorthand: true }],
      'react/no-direct-mutation-state': 'error',
      'react/jsx-no-duplicate-props': 'error',
      'react-hooks/rules-of-hooks': 'error',
    },
  },
  {
    // Node-side config files.
    files: ['*.config.js', 'vite.config.js', 'tailwind.config.js', 'postcss.config.js'],
    languageOptions: { globals: { ...globals.node } },
  },
];
