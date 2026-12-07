import { readFileSync } from "node:fs";
import path from "node:path";

// The shared workflows and actions in stella/.github are called at one pinned
// commit. Dependabot's stella-shared group moves every `uses:` reference in
// the workflow and action YAML, so that YAML is the only place a pin lives:
// code reads it from there instead of keeping a copy Dependabot cannot edit.

const REPOSITORY = "stella/.github";
const ROOT = path.resolve(import.meta.dirname, "..");
const SHA = /^[0-9a-f]{40}$/u;

class StellaSharedRefError extends Error {
  override name = "StellaSharedRefError";
  readonly _tag = "StellaSharedRefError";
}

type YamlSource = { file: string; text: string };

const escape = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * `stella/.github/<target>@<sha>` from the `uses:` references in the given
 * YAML. Fails unless every reference names the same full commit SHA, and at
 * least one exists.
 */
export const stellaSharedRefIn = (
  target: string,
  sources: readonly YamlSource[],
) => {
  const name = `${REPOSITORY}/${target}`;
  const pattern = new RegExp(
    String.raw`^\s*(?:-\s+)?uses:\s*["']?${escape(name)}@([^\s"'#]+)`,
    "gmu",
  );
  const refs = new Map<string, string[]>();
  for (const { file, text } of sources) {
    for (const match of text.matchAll(pattern)) {
      const ref = match[1] ?? "";
      refs.set(ref, [...(refs.get(ref) ?? []), file]);
    }
  }
  const [only, ...others] = refs.keys();
  if (only === undefined) {
    throw new StellaSharedRefError(
      `No workflow or action YAML calls ${name}; the pin is read from there`,
    );
  }
  if (others.length > 0 || !SHA.test(only)) {
    throw new StellaSharedRefError(
      `${name} must be called at one full commit SHA, found ${[...refs]
        .map(([ref, files]) => `${ref} (${[...new Set(files)].join(", ")})`)
        .join("; ")}`,
    );
  }
  return `${name}@${only}`;
};

/** The pinned reference the repository's workflows and actions call. */
export const stellaSharedRef = (target: string, root = ROOT) =>
  stellaSharedRefIn(
    target,
    [
      ...new Bun.Glob(".github/{workflows,actions}/**/*.{yml,yaml}").scanSync({
        cwd: root,
      }),
    ]
      .toSorted()
      .map((file) => ({
        file,
        text: readFileSync(path.join(root, file), "utf-8"),
      })),
  );

/**
 * The old and new commit when a reviewed `stella/.github` reference and a
 * called one differ only in their pinned SHA, as after a stella-shared bump.
 */
export const stellaSharedShift = (reviewed: string, called: string) => {
  const parts = (reference: string) => {
    const separator = reference.lastIndexOf("@");
    return {
      name: reference.slice(0, separator),
      sha: reference.slice(separator + 1),
    };
  };
  const before = parts(reviewed);
  const after = parts(called);
  return before.name.startsWith(`${REPOSITORY}/`) &&
    before.name === after.name &&
    before.sha !== after.sha &&
    SHA.test(before.sha) &&
    SHA.test(after.sha)
    ? { from: before.sha, to: after.sha }
    : undefined;
};

/** What a stella-shared bump needs before a per-SHA review admits the call. */
export const stellaSharedBumpSteps = (
  { from, to }: { from: string; to: string },
  reviewFile: string,
) =>
  `on a stella-shared bump, review https://github.com/${REPOSITORY}/compare/${from}...${to}, then move the reviewed pin in ${reviewFile} to ${to}, and refresh the job classification snapshots with bun scripts/ci-job-classification/snapshots.ts --write --source ${REPOSITORY}@${to}=<checkout>`;
