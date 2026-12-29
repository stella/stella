import { lintRootGlob } from "../scripts/lint-command.ts";
import type { LintScope } from "../scripts/lint-config.ts";

const nestedPattern = (pattern: string) =>
  pattern.startsWith("**/") ? pattern : `${lintRootGlob}/${pattern}`;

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
