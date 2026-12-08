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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Every `uses` a runner executes: a job's reusable workflow, a job's steps
// and a composite action's steps, through parallel groups. Parsing resolves
// quoting, flow style, anchors and aliases; text in a `run:` script is not
// a call.
const callsIn = (document: unknown): string[] => {
  const steps = (list: unknown): string[] =>
    Array.isArray(list)
      ? list.flatMap((step) => {
          if (!isRecord(step)) {
            return [];
          }
          return [
            ...(typeof step["uses"] === "string" ? [step["uses"]] : []),
            ...steps(step["parallel"]),
          ];
        })
      : [];
  if (!isRecord(document)) {
    return [];
  }
  const jobs = isRecord(document["jobs"])
    ? Object.values(document["jobs"])
    : [];
  return [
    ...jobs.flatMap((job) =>
      isRecord(job)
        ? [
            ...(typeof job["uses"] === "string" ? [job["uses"]] : []),
            ...steps(job["steps"]),
          ]
        : [],
    ),
    ...(isRecord(document["runs"]) ? steps(document["runs"]["steps"]) : []),
  ];
};

/**
 * `stella/.github/<target>@<sha>` from the calls in the given workflow and
 * action YAML. Fails unless every call names the same full commit SHA, and
 * at least one exists.
 */
export const stellaSharedRefIn = (
  target: string,
  sources: readonly YamlSource[],
) => {
  const name = `${REPOSITORY}/${target}`;
  const refs = new Map<string, string[]>();
  for (const { file, text } of sources) {
    let document: unknown;
    try {
      document = Bun.YAML.parse(text);
    } catch (error) {
      throw new StellaSharedRefError(
        `${file} is not valid YAML, so its ${name} calls cannot be read: ${String(error)}`,
      );
    }
    for (const call of callsIn(document)) {
      if (call.startsWith(`${name}@`)) {
        const ref = call.slice(name.length + 1);
        refs.set(ref, [...(refs.get(ref) ?? []), file]);
      }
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

/** A call of `stella/.github/<target>` at any full commit SHA. */
export const stellaSharedCallPattern = (target: string) =>
  new RegExp(`^${RegExp.escape(`${REPOSITORY}/${target}`)}@[0-9a-f]{40}$`, "u");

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
