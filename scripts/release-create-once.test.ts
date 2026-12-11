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
const FAKE_GH_RETRY = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$FAKE_ROOT/calls"
case "$1 \${2:-}" in
  "release view") echo "release not found" >&2; exit 1 ;;
  "release upload") exit 0 ;;
  "release create")
    jq -c --arg tag "$3" '.[-1] += [{tag_name: $tag, draft: true}]' "$FAKE_ROOT/releases.json" > "$FAKE_ROOT/next.json"
    mv "$FAKE_ROOT/next.json" "$FAKE_ROOT/releases.json"
    ;;
  "api --paginate")
    [[ ! -e "$FAKE_ROOT/list-fails" ]] || { echo "HTTP 502" >&2; exit 1; }
    cat "$FAKE_ROOT/releases.json"
    ;;
  *) echo "unexpected call: $*" >&2; exit 1 ;;
esac
`;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true });
    }),
  );
});

/** The step that creates a candidate's draft release, as release.yml runs it. */
const draftStep = async (): Promise<string> => {
  const parsed: unknown = Bun.YAML.parse(await readFile(WORKFLOW, "utf-8"));
  const steps = (parsed as { jobs: { manifest: { steps: unknown[] } } }).jobs
    .manifest.steps;
  const step = steps.find(
    (candidate): candidate is { run: string } =>
      typeof candidate === "object" &&
      candidate !== null &&
      "name" in candidate &&
      candidate.name === "Create draft GitHub release with the manifest" &&
      "run" in candidate &&
      typeof candidate.run === "string",
  );
  if (step === undefined) {
    throw new TypeError("release.yml has no draft release step");
  }
  return step.run;
};

type RunOptions = { pages: unknown[][]; listFails?: boolean };

const runDraftStep = async ({ pages, listFails = false }: RunOptions) => {
  const root = await mkdtemp(path.join(tmpdir(), "release-create-once-"));
  roots.push(root);
  await mkdir(path.join(root, ".workflow-source/scripts"), { recursive: true });
  await cp(
    SCRIPT,
    path.join(root, ".workflow-source/scripts/release-create-once.sh"),
  );
  await writeFile(path.join(root, "gh-retry.sh"), FAKE_GH_RETRY);
  await writeFile(path.join(root, "releases.json"), JSON.stringify(pages));
  await writeFile(path.join(root, "NOTES.md"), "notes\n");
  await writeFile(path.join(root, "release-manifest.json"), "{}\n");
  if (listFails) {
    await writeFile(path.join(root, "list-fails"), "");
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
        PATH: Bun.env["PATH"] ?? "",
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
  const releases = (
    JSON.parse(await readFile(path.join(root, "releases.json"), "utf-8")) as {
      tag_name: string;
    }[][]
  ).flat();
  const calls = (await readFile(path.join(root, "calls"), "utf-8"))
    .trim()
    .split("\n");
  return {
    exit,
    stderr,
    withTag: releases.filter(({ tag_name }) => tag_name === TAG).length,
    creates: calls.filter((call) => call.startsWith("release create")).length,
  };
};

test("a rerun whose tag lookup fails reuses the draft an earlier attempt created", async () => {
  const rerun = await runDraftStep({
    pages: [
      [{ tag_name: "v1.2.2", draft: false }],
      [{ tag_name: TAG, draft: true }],
    ],
  });
  expect(rerun.exit, rerun.stderr).toBe(0);
  expect(rerun.creates).toBe(0);
  expect(rerun.withTag).toBe(1);

  const first = await runDraftStep({
    pages: [[{ tag_name: "v1.2.2", draft: false }]],
  });
  expect(first.exit, first.stderr).toBe(0);
  expect(first.creates).toBe(1);
  expect(first.withTag).toBe(1);

  // A list that cannot be read is no answer: nothing is created.
  const unread = await runDraftStep({ pages: [[]], listFails: true });
  expect(unread.exit).not.toBe(0);
  expect(unread.creates).toBe(0);

  // Two releases already on the tag stop the step rather than add a third.
  const doubled = await runDraftStep({
    pages: [
      [
        { tag_name: TAG, draft: true },
        { tag_name: TAG, draft: true },
      ],
    ],
  });
  expect(doubled.exit).not.toBe(0);
  expect(doubled.creates).toBe(0);
  expect(doubled.stderr).toContain(`2 GitHub releases carry tag ${TAG}`);
});
