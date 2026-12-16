import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const SCRIPT = path.join(import.meta.dir, "release-create-once.sh");
const WORKFLOW = path.join(ROOT, ".github/workflows/release.yml");
const TAG = "v1.2.3-rc.1";

// Stands in for gh-retry.sh. Looking a release up by its tag fails, as it did
// when the fallback query for drafts answered 5xx; the release list is
// served from releases.json, one page per array, and a create appends to it.
// With "lag" the list shows a created release one read late; with "lost" the
// create succeeds but the release never shows.
const FAKE_GH_RETRY = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$FAKE_ROOT/calls"
publish() {
  jq -c --arg tag "$1" '.[-1] += [{id: 900, tag_name: $tag, draft: true}]' "$FAKE_ROOT/releases.json" > "$FAKE_ROOT/next.json"
  mv "$FAKE_ROOT/next.json" "$FAKE_ROOT/releases.json"
}
case "$1 \${2:-}" in
  "release view") echo "release not found" >&2; exit 1 ;;
  "release upload") exit 0 ;;
  "release create")
    [[ ! -e "$FAKE_ROOT/lost" ]] || exit 0
    if [[ -e "$FAKE_ROOT/lag" ]]; then echo "$3" > "$FAKE_ROOT/pending"; else publish "$3"; fi
    ;;
  "api --paginate")
    [[ ! -e "$FAKE_ROOT/list-fails" ]] || { echo "HTTP 502" >&2; exit 1; }
    if [[ -e "$FAKE_ROOT/pending" ]]; then
      if [[ -e "$FAKE_ROOT/lag" ]]; then
        rm "$FAKE_ROOT/lag"
      else
        publish "$(cat "$FAKE_ROOT/pending")"
        rm "$FAKE_ROOT/pending"
      fi
    fi
    cat "$FAKE_ROOT/releases.json"
    ;;
  *) echo "unexpected call: $*" >&2; exit 1 ;;
esac
`;

// Records each wait instead of taking it.
const FAKE_SLEEP = `#!/usr/bin/env bash
echo "$1" >> "$FAKE_ROOT/sleeps"
`;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true });
    }),
  );
});

type Step = { name?: unknown; run?: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const workflowJobs = async (): Promise<Record<string, { steps?: Step[] }>> => {
  const parsed: unknown = Bun.YAML.parse(await readFile(WORKFLOW, "utf-8"));
  if (!isRecord(parsed) || !isRecord(parsed["jobs"])) {
    throw new TypeError("release.yml has no jobs map");
  }
  const jobs: Record<string, { steps?: Step[] }> = {};
  for (const [name, job] of Object.entries(parsed["jobs"])) {
    if (!isRecord(job)) {
      continue;
    }
    const rawSteps = job["steps"];
    const steps = Array.isArray(rawSteps)
      ? rawSteps.filter(isRecord)
      : undefined;
    jobs[name] = steps === undefined ? {} : { steps };
  }
  return jobs;
};

/** The step that creates a candidate's draft release, as release.yml runs it. */
const draftStep = async (): Promise<string> => {
  const step = (await workflowJobs())["manifest"]?.steps?.find(
    (candidate) =>
      candidate.name === "Create draft GitHub release with the manifest",
  );
  if (typeof step?.run !== "string") {
    throw new TypeError("release.yml has no draft release step");
  }
  return step.run;
};

type Release = { id: number; tag_name: string; draft: boolean };
type RunOptions = {
  pages: Release[][];
  fault?: "list-fails" | "lag" | "lost";
};

const runDraftStep = async ({ pages, fault }: RunOptions) => {
  const root = await mkdtemp(path.join(tmpdir(), "release-create-once-"));
  roots.push(root);
  await mkdir(path.join(root, ".workflow-source/scripts"), { recursive: true });
  await cp(
    SCRIPT,
    path.join(root, ".workflow-source/scripts/release-create-once.sh"),
  );
  await writeFile(path.join(root, "gh-retry.sh"), FAKE_GH_RETRY);
  await mkdir(path.join(root, "bin"));
  await writeFile(path.join(root, "bin/sleep"), FAKE_SLEEP, { mode: 0o755 });
  await writeFile(path.join(root, "releases.json"), JSON.stringify(pages));
  await writeFile(path.join(root, "NOTES.md"), "notes\n");
  await writeFile(path.join(root, "release-manifest.json"), "{}\n");
  if (fault !== undefined) {
    await writeFile(path.join(root, fault), "");
  }
  const child = Bun.spawn(
    [
      "bash",
      "--noprofile",
      "--norc",
      "-eo",
      "pipefail",
      "-c",
      await draftStep(),
    ],
    {
      cwd: root,
      env: {
        PATH: `${path.join(root, "bin")}:${Bun.env["PATH"] ?? ""}`,
        FAKE_ROOT: root,
        GH_RETRY_SCRIPT: path.join(root, "gh-retry.sh"),
        GITHUB_REPOSITORY: "example/project",
        RELEASE_REF: TAG,
        VERSION: "1.2.3",
        EXTENSION_PACKAGED: "false",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exit, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  const rawReleases: unknown = JSON.parse(
    await readFile(path.join(root, "releases.json"), "utf-8"),
  );
  const releases = Array.isArray(rawReleases)
    ? rawReleases.flatMap((page) =>
        Array.isArray(page) ? page.filter(isRecord) : [],
      )
    : [];
  const calls = (await readFile(path.join(root, "calls"), "utf-8"))
    .trim()
    .split("\n");
  // The fake sleep writes this file on its first call, so a run that never
  // waits leaves no file.
  const sleepsPath = path.join(root, "sleeps");
  const sleeps = (await Bun.file(sleepsPath).exists())
    ? (await readFile(sleepsPath, "utf-8")).trim().split("\n")
    : [];
  return {
    exit,
    stderr,
    withTag: releases.filter((release) => release["tag_name"] === TAG).length,
    creates: calls.filter((call) => call.startsWith("release create")),
    sleeps,
  };
};

const older: Release = { id: 1, tag_name: "v1.2.2", draft: false };
const draft = (id: number): Release => ({ id, tag_name: TAG, draft: true });

test("a rerun whose tag lookup fails reuses the draft an earlier attempt created", async () => {
  const rerun = await runDraftStep({ pages: [[older], [draft(2)]] });
  expect(rerun.exit, rerun.stderr).toBe(0);
  expect(rerun.creates).toEqual([]);
  expect(rerun.withTag).toBe(1);

  const first = await runDraftStep({ pages: [[older]] });
  expect(first.exit, first.stderr).toBe(0);
  expect(first.creates).toHaveLength(1);
  expect(first.creates[0]).toContain("--draft --prerelease");
  expect(first.creates[0]).toContain("--repo example/project");
  expect(first.withTag).toBe(1);

  // A list that trails the create is waited out, never answered with a
  // second create; a release that never shows fails the step.
  const lagging = await runDraftStep({ pages: [[older]], fault: "lag" });
  expect(lagging.exit, lagging.stderr).toBe(0);
  expect(lagging.creates).toHaveLength(1);
  expect(lagging.sleeps).toEqual(["0", "5"]);
  const lost = await runDraftStep({ pages: [[older]], fault: "lost" });
  expect(lost.exit).not.toBe(0);
  expect(lost.creates).toHaveLength(1);
  expect(lost.sleeps).toEqual(["0", "5", "10", "15", "20"]);
  expect(lost.stderr).toContain(`0 GitHub releases carry tag ${TAG}`);

  // A list that cannot be read is no answer: nothing is created.
  const unread = await runDraftStep({ pages: [[]], fault: "list-fails" });
  expect(unread.exit).not.toBe(0);
  expect(unread.creates).toEqual([]);

  // One release seen on two pages (the list shifted while paging) is one.
  const shifted = await runDraftStep({ pages: [[draft(2)], [draft(2)]] });
  expect(shifted.exit, shifted.stderr).toBe(0);
  expect(shifted.creates).toEqual([]);

  // Two releases already on the tag stop the step rather than add a third.
  const doubled = await runDraftStep({ pages: [[draft(2), draft(3)]] });
  expect(doubled.exit).not.toBe(0);
  expect(doubled.creates).toEqual([]);
  expect(doubled.stderr).toContain(`2 GitHub releases carry tag ${TAG}`);
});

test("every release the workflow creates goes through the release list", async () => {
  const creators: string[] = [];
  for (const [job, { steps = [] }] of Object.entries(await workflowJobs())) {
    for (const { run } of steps) {
      if (typeof run !== "string") {
        continue;
      }
      expect(run).not.toMatch(/\brelease\s+create\b/u);
      if (run.includes("scripts/release-create-once.sh")) {
        creators.push(job);
      }
    }
  }
  expect(creators).toEqual(["manifest", "alias-manifest"]);
});
