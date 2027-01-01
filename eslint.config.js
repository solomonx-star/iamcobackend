import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'coverage/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: globals.node },
    rules: {
      // Taking a key out of an object by naming it, and Express's four-argument error handler, are both normal here.
      'no-unused-vars': ['error', { ignoreRestSiblings: true, args: 'none' }],
    },
  },
];
