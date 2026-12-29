import { execFileSync } from "node:child_process";

import {
  decide,
  parseLockfile,
  type Revision,
  workspaceClosure,
} from "./landing-deploy-scope";

// This check runs before installing dependencies.
export class PreviewInputError extends Error {
  override name = "PreviewInputError";
  readonly _tag = "PreviewInputError";
}

export const git = (...args: string[]) =>
  execFileSync("git", args, {
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  }).trimEnd();

const fileAt = (sha: string, file: string) => git("show", `${sha}:${file}`);
const readObject = (text: string): Record<string, unknown> => {
  const value: unknown = Bun.JSONC.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PreviewInputError("Expected a JSON object");
  }
  return Object.fromEntries(Object.entries(value));
};

// Release preparation changes workspace versions in the lock and manifests.
// Keep all dependencies, external resolutions, integrity hashes and patches.
const withoutField = (record: Record<string, unknown>, field: string) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== field));

const revision = (sha: string): Revision => {
  const lock = parseLockfile(readObject(fileAt(sha, "bun.lock")));
  if (!lock) {
    throw new PreviewInputError("Unreadable workspace graph");
  }
  return {
    lock: {
      ...lock,
      workspaces: Object.fromEntries(
        Object.entries(lock.workspaces).map(([dir, entry]) => [
          dir,
          withoutField(entry, "version"),
        ]),
      ),
    },
    packageManager: readObject(fileAt(sha, "package.json"))["packageManager"],
    patchContents: (file) => fileAt(sha, file),
  };
};

const floor = "apps/api/src/lib/mcp-connectors/desktop-support-floor.json";
const cliVersion = "packages/cli/src/generated/cli-version.ts";
const comparisonText = (sha: string, path: string) => {
  if (!git("ls-tree", sha, "--", path)) {
    return undefined;
  }
  const text = fileAt(sha, path);
  // Only the desktop client's minimum and the CLI's printed version are
  // stamped by the release. Preserve every other field and line.
  if (path === cliVersion) {
    return text.replace(
      /^export const CLI_VERSION = "[0-9]+\.[0-9]+\.[0-9]+";$/mu,
      "",
    );
  }
  return JSON.stringify(
    withoutField(
      readObject(text),
      path === floor ? "minimumVersion" : "version",
    ),
  );
};

const changes = (from: string, to: string) =>
  git("diff", "--no-renames", "--name-only", "-z", from, to, "--")
    .split("\0")
    .filter(Boolean);

// Test suites and documentation do not execute in the deployed service.
const documentationOrTest = (file: string) =>
  /(?:^|\/)(?:__tests__|tests|docs)\/|\.(?:spec|test)\.[cm]?[jt]sx?$|\/(?:README|CHANGELOG)\.md$/u.test(
    file,
  );

const stamped = (file: string) =>
  file === floor ||
  file === cliVersion ||
  /^(?:packages\/[^/]+|apps\/api)\/package\.json$/u.test(file);

export const samePhone = (a: string, b: string) =>
  a === b ||
  !decide({
    packageName: "@stll/mobile",
    base: revision(a),
    head: revision(b),
    changedFiles: changes(a, b).filter((file) => !documentationOrTest(file)),
    rootInputs: [],
  }).affected;

const api = "@stll/api";
const compareWith = (live: string) => {
  const base = revision(live);
  const scope = base.lock && workspaceClosure(base.lock, api);
  if (!scope) {
    throw new PreviewInputError("Unreadable API workspace");
  }
  return (candidate: string) => {
    const files = changes(live, candidate).filter(
      (file) => !documentationOrTest(file),
    );
    // A changed source in the live graph alone disproves equality. Avoid
    // opening both lockfiles for every intervening server change.
    const source = files.find(
      (file) =>
        !stamped(file) &&
        scope.workspaceDirectories.has(file.split("/").slice(0, 2).join("/")),
    );
    if (source) {
      return source;
    }
    const changedFiles = files.filter(
      (file) =>
        !stamped(file) ||
        comparisonText(live, file) !== comparisonText(candidate, file),
    );
    return decide({
      packageName: api,
      changedFiles,
      rootInputs: [],
      base,
      head: revision(candidate),
    }).affected
      ? null
      : undefined;
  };
};

export const serverMatches = (live: string, candidate: string) =>
  compareWith(live)(candidate) === undefined;

// A release tag can sit beside main. Its merge base bounds the search but
// never proves compatibility. Test the actual server trees, newest first.
export const newestEligible = (live: string, main: string) => {
  const differs = compareWith(live);
  const base = git("merge-base", live, main);
  let candidate = main;
  while (true) {
    const file = differs(candidate);
    if (file === undefined) {
      return candidate;
    }
    if (candidate === base) {
      return undefined;
    }
    // Until this file changed, every skipped commit has the same mismatch.
    const last = file
      ? git(
          "log",
          "-1",
          "--format=%H",
          "--first-parent",
          `${base}..${candidate}`,
          "--",
          file,
        )
      : candidate;
    if (!last) {
      return undefined;
    }
    candidate = git("rev-parse", `${last}^1`);
  }
};
