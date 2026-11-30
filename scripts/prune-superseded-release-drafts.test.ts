import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

const SCRIPT = path.join(import.meta.dir, "prune-superseded-release-drafts.sh");

// Stands in for gh-retry.sh: serves the release list and records each DELETE.
// A release id listed in GONE answers 404, one in BROKEN answers 500.
const FAKE_GH_RETRY = `#!/usr/bin/env bash
set -euo pipefail
if [[ "$2" == --method ]]; then
  id="\${4##*/}"
  echo "$id" >> "$FAKE_ROOT/deleted"
  for gone in $GONE; do
    if [[ "$id" == "$gone" ]]; then echo "404 -1" > "$GH_RETRY_STATUS_FILE"; exit 1; fi
  done
  for broken in $BROKEN; do
    if [[ "$id" == "$broken" ]]; then echo "500 -1" > "$GH_RETRY_STATUS_FILE"; exit 1; fi
  done
  exit 0
fi
cat "$FAKE_ROOT/releases.json"
`;

const release = (id: number, tag: string, draft: boolean) => ({
  id,
  tag_name: tag,
  draft,
  created_at: `2026-11-${String(id).padStart(2, "0")}T00:00:00Z`,
});

// One page per array, as `gh api --paginate --slurp` prints it.
const PAGES = [
  [
    release(1, "v0.9.74", true),
    release(2, "v0.9.96-rc.1", true),
    release(3, "v0.9.97-rc.1", true),
    release(4, "v0.9.97-rc.2", false),
  ],
  [
    release(5, "v0.9.97", false),
    release(6, "v0.9.98-rc.1", true),
    release(7, "v0.10.0-rc.1", true),
    release(8, "@stll/ui@0.36.0", true),
    release(9, "v0.9.97-beta.1", true),
    release(10, "v0.9.100", true),
  ],
];

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true });
    }),
  );
});

const run = async (published: string, gone = "", broken = "") => {
  const root = await mkdtemp(path.join(tmpdir(), "prune-release-drafts-"));
  roots.push(root);
  const fake = path.join(root, "gh-retry.sh");
  await writeFile(fake, FAKE_GH_RETRY);
  await writeFile(path.join(root, "releases.json"), JSON.stringify(PAGES));
  await writeFile(path.join(root, "deleted"), "");
  const child = Bun.spawn(["bash", SCRIPT, "stella/stella", published], {
    env: {
      ...process.env,
      BROKEN: broken,
      FAKE_ROOT: root,
      GH_RETRY_SCRIPT: fake,
      GONE: gone,
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const deleted = await readFile(path.join(root, "deleted"), "utf-8");
  return { code, deleted: deleted.split("\n").filter(Boolean), stdout, stderr };
};

test("a published final deletes the drafts at or below its version, oldest first", async () => {
  const result = await run("v0.9.97");
  expect(result.code).toBe(0);
  // Newer drafts may still be in flight; other tag shapes are not ours.
  expect(result.deleted).toEqual(["1", "2", "3"]);
  expect(result.stdout).toContain(
    "Deleted superseded draft release v0.9.97-rc.1",
  );
});

test("versions compare numerically, not as text", async () => {
  const result = await run("v0.9.100");
  expect(result.code).toBe(0);
  expect(result.deleted).toEqual(["1", "2", "3", "6"]);
});

test("a draft another run already deleted is not a failure", async () => {
  const result = await run("v0.9.97", "2");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    "Superseded draft release v0.9.96-rc.1 is already gone",
  );
});

test("a failed deletion still tries the rest, then fails", async () => {
  const result = await run("v0.9.97", "", "1");
  expect(result.code).toBe(1);
  expect(result.deleted).toEqual(["1", "2", "3"]);
  expect(result.stderr).toContain(
    "::warning::Could not delete superseded draft release v0.9.74 (1)",
  );
});

test("publish-release prunes after publishing, without holding back its dependants", async () => {
  const workflow = v.parse(
    v.object({
      jobs: v.object({
        "publish-release": v.object({
          permissions: v.record(v.string(), v.string()),
          steps: v.array(
            v.object({
              name: v.optional(v.string()),
              run: v.optional(v.string()),
              "continue-on-error": v.optional(v.unknown()),
            }),
          ),
        }),
      }),
    }),
    Bun.YAML.parse(
      await readFile(
        path.join(import.meta.dir, "../.github/workflows/release.yml"),
        "utf-8",
      ),
    ),
  );
  const steps = workflow.jobs["publish-release"];
  expect(steps.permissions["contents"]).toBe("write");
  const names = steps.steps.map((step) => step.name);
  const prune = names.indexOf("Delete drafts this release supersedes");
  expect(prune).toBeGreaterThan(names.indexOf("Publish GitHub release"));
  const step = steps.steps[prune];
  expect(step?.["continue-on-error"]).toBe(true);
  expect(step?.run).toBe(
    'bash scripts/prune-superseded-release-drafts.sh "$GITHUB_REPOSITORY" "$RELEASE_REF"',
  );
});

test("only a final release tag is accepted", async () => {
  const result = await run("v0.9.97-rc.2");
  expect(result.code).toBe(2);
  expect(result.deleted).toEqual([]);
});
