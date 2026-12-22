import type { LintScope } from "../scripts/lint-config.ts";

// Bun resolves anchored override globs relative to the nested config directory.
// Inputs are still passed from the workspace root.
const nestedPattern = (pattern: string) =>
  pattern.startsWith("**/") ? pattern : `**/${pattern}`;

export const nestedScope = ({
  files,
  excludeFiles,
  ...rest
}: LintScope): LintScope => ({
  ...rest,
  files: files.map(nestedPattern),
  ...(excludeFiles === undefined
    ? {}
    : { excludeFiles: excludeFiles.map(nestedPattern) }),
});
