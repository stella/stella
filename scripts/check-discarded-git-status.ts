/**
 * Reports Git reads whose failure the shell discards, on changed lines. The
 * rule belongs to check-standalone-negated-shell.ts; it has its own entry while
 * its rollout is dated, because that guard runs without an install and its
 * result is reused for equal trees, and neither fits a merge-base comparison.
 */
import {
  findDiscardedGitStatuses,
  trackedShellSources,
} from "./check-standalone-negated-shell.ts";
import { guardEnforcesLine } from "./guard-rollouts";

const GUARD = "no-discarded-git-status";

const enforced = findDiscardedGitStatuses(trackedShellSources()).filter(
  ({ file, line }) => guardEnforcesLine({ guard: GUARD, file, line }),
);
for (const { file, line, source } of enforced) {
  process.stderr.write(
    `${file}:${line}: a failed Git read passes for an empty result here; assign it to a variable or write it to a file first: ${source}\n`,
  );
}
process.exitCode = enforced.length > 0 ? 1 : 0;
