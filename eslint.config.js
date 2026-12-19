// eslint.config.js
import globals from "globals";
import pluginJs from "@eslint/js";
import noFloatingPromise from "eslint-plugin-no-floating-promise";

/** @type {import('eslint').Linter.Config[]} */
export default [
  // First, import the recommended configuration
  pluginJs.configs.recommended,

  // Then override or customize specific rules
  {
    plugins: {
      "no-floating-promise": noFloatingPromise,
    },
    languageOptions: {
      globals: globals.browser,
      ecmaVersion: 2021,
      sourceType: "module",
    },
    rules: {
      "no-undef": "error",              // Disallow the use of undeclared variables or functions.
      "semi": ["error", "always"],      // Require the use of semicolons at the end of statements.
      "curly": "off",                   // Do not enforce the use of curly braces around blocks of code.
      "no-unused-vars": "off",          // Disable warnings for unused variables.
      "no-unreachable": "off",          // Disable warnings for unreachable code.
      "no-empty": ["error", { "allowEmptyCatch": true }], // catch (e) {} is fine; the AI writes it often and rejecting it wastes a code request
      "require-await": "error",         // Disallow async functions which have no await expression (coder.js lets it pass when no skill call lacks its await)
      "no-floating-promise/no-floating-promise": "error", // Disallow Promises without error handling or awaiting
      // Style rules that change nothing the code does: any lint message rejects his whole code reply
      // (coder.js), and live on 19 Dec at 11:24:36 "Unexpected constant condition" threw away a $0.07
      // code call that a retry then wrote again.
      "no-constant-condition": "off",
      "no-useless-escape": "off",
      "no-case-declarations": "off",
      "no-extra-boolean-cast": "off",
      "no-regex-spaces": "off",
    },
  },
];
