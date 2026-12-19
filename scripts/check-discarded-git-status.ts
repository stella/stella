/**
 * Reports Git reads whose failure the shell discards, where a line of the
 * construct around them changed, and changed workflows whose run steps cannot
 * be read. The rule belongs to check-standalone-negated-shell.ts; it has its
 * own entry while its rollout is dated, because that guard runs without an
 * install and its result is reused for equal trees, and neither fits a
 * merge-base comparison.
 */
import { panic } from "better-result";

import {
  findDiscardedGitStatuses,
  trackedShellSources,
  UNREADABLE_WORKFLOW_MESSAGE,
} from "./check-standalone-negated-shell.ts";
import { guardEnforcesFile, guardEnforcesLine } from "./guard-rollouts";

const GUARD = "no-discarded-git-status";

const reports = findDiscardedGitStatuses(trackedShellSources()).flatMap(
  (finding) => {
    const { file } = finding;
    switch (finding.kind) {
      case "unreadable-workflow":
        return guardEnforcesFile({ guard: GUARD, file })
          ? [`${file}: ${UNREADABLE_WORKFLOW_MESSAGE}`]
          : [];
      case "statement":
        return Array.from(
          { length: finding.lastLine - finding.line + 1 },
          (_, offset) => finding.line + offset,
        ).some((line) => guardEnforcesLine({ guard: GUARD, file, line }))
          ? [
              `${file}:${finding.line}: a failed Git read passes for an empty result here; assign it to a variable or write it to a file first: ${finding.source}`,
            ]
          : [];
      default:
        finding satisfies never;
        return panic("Unhandled shell status finding");
    }
  },
);
for (const report of reports) {
  process.stderr.write(`${report}\n`);
}
process.exitCode = reports.length > 0 ? 1 : 0;
