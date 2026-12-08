import { panic } from "better-result";
import { spawnSync } from "node:child_process";
import path from "node:path";

const HELPER = path.join(import.meta.dirname, "canonical-base.sh");

/**
 * `main` on the remote that points at the canonical repository. The shell
 * helper stays the one implementation, so the two cannot drift; its message
 * on how to add the remote is carried into the panic.
 */
export const canonicalBaseRef = (repoRoot: string): string => {
  const result = spawnSync(
    "bash",
    ["-c", 'source "$1" && canonical_base_ref', "bash", HELPER],
    {
      cwd: repoRoot,
      encoding: "utf-8",
    },
  );
  if (result.status !== 0) {
    return panic(
      `No canonical comparison base in ${repoRoot} (the lint takes RATCHET_BASE_REF first): ${result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
};
