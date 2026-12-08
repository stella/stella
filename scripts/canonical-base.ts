import { spawnSync } from "node:child_process";
import path from "node:path";

const HELPER = path.join(import.meta.dirname, "canonical-base.sh");

export type CanonicalBaseRef =
  | { readonly type: "ok"; readonly ref: string }
  | { readonly type: "failed"; readonly detail: string };

/**
 * `main` on the remote that points at the canonical repository. The shell
 * helper stays the one implementation, so the two cannot drift; its message
 * on how to add the remote is carried into the failure detail.
 *
 * The parser version guard loads this before the dependency install, so it
 * imports built-in modules only and reports a failure as a value.
 */
export const canonicalBaseRef = (repoRoot: string): CanonicalBaseRef => {
  const result = spawnSync(
    "bash",
    ["-c", 'source "$1" && canonical_base_ref', "bash", HELPER],
    {
      cwd: repoRoot,
      encoding: "utf-8",
      maxBuffer: 2 ** 30,
    },
  );
  if (result.status !== 0) {
    // A failed spawn leaves no stderr, only the error.
    const reason = result.error?.message ?? result.stderr.trim();
    return {
      type: "failed",
      detail: `No canonical comparison base in ${repoRoot}: ${reason}`,
    };
  }
  return { type: "ok", ref: result.stdout.trim() };
};
