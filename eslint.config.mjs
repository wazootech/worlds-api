import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // clients/ holds separate packages with their own linters (oxlint for
    // clients/typescript).
    ignores: [
      "**/dist/**",
      "coverage/**",
      ".wrangler/**",
      "node_modules/**",
      "clients/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.worker },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^\\.\\./",
              message: "Use the @/ alias for imports from parent directories.",
            },
          ],
        },
      ],
    },
  },
  {
    // Tests still hold ~68 `any`s (mostly parsed response bodies and mock
    // bindings). Enforcing here would mean typing every fixture; it is not
    // enforced in tests until that cleanup lands. `warn` would trip
    // `--max-warnings 0`, so the rule is off for tests rather than warned.
    files: ["tests/**"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
);
