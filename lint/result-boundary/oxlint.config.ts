import type { LintConfig } from "../../scripts/lint-config.ts";

// Exact-boundary pass over changed files: only the two boundary rules run.
// Oxlint enables its correctness category by default, which would assert
// rules the main config deliberately turns off (`unicorn/no-useless-spread`
// among them) and fail files that pass the repository lint.
export default {
  categories: { correctness: "off" },
  jsPlugins: ["../../.oxlint-plugins/result-boundary.ts"],
  rules: {
    "result-boundary/no-throw-outside-boundary": "error",
    "result-boundary/no-try-catch-outside-boundary": "error",
  },
} satisfies LintConfig;
