import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.join(import.meta.dir, "prune-ci-mirror-copies.sh");

// Stands in for gh-retry.sh: serves each package's version pages from
// <package>.json and records every DELETE. A package without a file answers
// 404; an id listed in BROKEN answers 500 to its DELETE; a package listed in
// UNREADABLE answers 500 to its listing.
const FAKE_GH_RETRY = `#!/usr/bin/env bash
set -euo pipefail
if [[ "$2" == --method ]]; then
  echo "$4" >> "$FAKE_ROOT/deleted"
  id="\${4##*/}"
  for broken in $BROKEN; do
    if [[ "$id" == "$broken" ]]; then echo "500 -1" > "$GH_RETRY_STATUS_FILE"; exit 1; fi
  done
  exit 0
fi
endpoint="$4"
package="\${endpoint#*packages/container/ci-mirror%2F}"
package="\${package%%/*}"
for unreadable in $UNREADABLE; do
  if [[ "$package" == "$unreadable" ]]; then echo "500 -1" > "$GH_RETRY_STATUS_FILE"; exit 1; fi
done
if [[ ! -f "$FAKE_ROOT/$package.json" ]]; then echo "404 -1" > "$GH_RETRY_STATUS_FILE"; exit 1; fi
cat "$FAKE_ROOT/$package.json"
`;

const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
const digestTag = (digit: string) => `sha256-${digit.repeat(64)}`;
const NOW = Date.parse("2026-12-15T00:00:00Z") / 1000;
const OLD = "2026-11-01T00:00:00Z";
const RECENT = "2026-12-10T00:00:00Z";

const version = (
  id: number,
  name: string,
  tags: string[],
  createdAt = OLD,
) => ({
  id,
  name,
  created_at: createdAt,
  metadata: { package_type: "container", container: { tags } },
});

// Main pins postgres at digest 1 and redis at digest 7.
const INVENTORY = [
  {
    source: `docker.io/library/postgres:18@${digest("1")}`,
    name: "postgres",
  },
  { source: `docker.io/library/redis:8@${digest("7")}`, name: "redis" },
];

// One page per array, as `gh api --paginate --slurp` prints it.
const POSTGRES = [
  [
    // Reviewed tag: never touched.
    version(1, digest("1"), ["18"]),
    // A pull request's copy that main now pins: kept.
    version(2, digest("1"), [digestTag("1")]),
    // An old pull request's copy main does not pin: deleted.
    version(3, digest("3"), [digestTag("3")]),
    // A platform image inside an index: untagged, never touched.
    version(4, digest("4"), []),
  ],
  [
    // Too recent: kept.
    version(5, digest("5"), [digestTag("5")], RECENT),
    // Also carries a reviewed tag: kept.
    version(6, digest("6"), [digestTag("6"), "17"]),
    // A digest tag that is not its own digest: kept.
    version(8, digest("8"), [digestTag("9")]),
    // Another old unpinned copy: deleted.
    version(10, digest("a"), [digestTag("a")]),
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

const run = async ({
  args = [],
  packages = { postgres: POSTGRES },
  env = {},
}: {
  args?: string[];
  packages?: Record<string, unknown>;
  env?: Record<string, string>;
}) => {
  const root = await mkdtemp(path.join(tmpdir(), "prune-ci-mirror-"));
  roots.push(root);
  await writeFile(path.join(root, "gh-retry.sh"), FAKE_GH_RETRY);
  await writeFile(path.join(root, "inventory.json"), JSON.stringify(INVENTORY));
  await writeFile(path.join(root, "deleted"), "");
  for (const [name, pages] of Object.entries(packages)) {
    await writeFile(path.join(root, `${name}.json`), JSON.stringify(pages));
  }
  const result = Bun.spawnSync({
    cmd: [
      "bash",
      SCRIPT,
      ...(args.length > 0
        ? args
        : ["stella", path.join(root, "inventory.json"), "14", "apply"]),
    ],
    env: {
      ...process.env,
      FAKE_ROOT: root,
      GH_RETRY_SCRIPT: path.join(root, "gh-retry.sh"),
      PRUNE_NOW: String(NOW),
      BROKEN: "",
      UNREADABLE: "",
      ...env,
    },
  });
  const deleted = (await readFile(path.join(root, "deleted"), "utf-8"))
    .split("\n")
    .filter(Boolean);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    deleted,
    root,
  };
};

const endpoint = (id: number) =>
  `orgs/stella/packages/container/ci-mirror%2Fpostgres/versions/${id}`;

test("deletes only old, unpinned versions whose only tags are their own digest", async () => {
  const result = await run({});
  expect(result.exitCode).toBe(0);
  expect(result.deleted).toEqual([endpoint(3), endpoint(10)]);
  expect(result.stdout).toContain(`Deleted postgres@${digest("3")}`);
  // redis has no package yet: skipped.
  expect(result.stdout).toContain("No mirror package for redis");
});

test("a dry run deletes nothing and names what it would delete", async () => {
  const { root } = await run({});
  const result = await run({
    args: ["stella", path.join(root, "inventory.json"), "14", "dry-run"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.deleted).toEqual([]);
  expect(result.stdout).toContain(`Would delete postgres@${digest("3")}`);
  expect(result.stdout).toContain(`Would delete postgres@${digest("a")}`);
});

test("a longer retention keeps copies younger than it", async () => {
  const { root } = await run({});
  const result = await run({
    args: ["stella", path.join(root, "inventory.json"), "60", "apply"],
  });
  expect(result.exitCode).toBe(0);
  expect(result.deleted).toEqual([]);
});

test("stops at the deletion limit and leaves the rest for the next run", async () => {
  const result = await run({ env: { PRUNE_MAX_DELETIONS: "1" } });
  expect(result.exitCode).toBe(0);
  expect(result.deleted).toEqual([endpoint(3)]);
  expect(result.stderr).toContain("Stopped after 1 deletions");
});

test("a failed deletion warns, continues and fails the run", async () => {
  const result = await run({ env: { BROKEN: "3" } });
  expect(result.exitCode).toBe(1);
  expect(result.deleted).toEqual([endpoint(3), endpoint(10)]);
  expect(result.stderr).toContain("Could not delete postgres");
});

test("an unreadable version list fails before deleting anything", async () => {
  const result = await run({ env: { UNREADABLE: "postgres" } });
  expect(result.exitCode).not.toBe(0);
  expect(result.deleted).toEqual([]);
});

test("rejects invalid arguments", async () => {
  const { root } = await run({});
  const inventory = path.join(root, "inventory.json");
  for (const args of [
    ["stella/x", inventory, "14", "apply"],
    ["stella", inventory, "0", "apply"],
    ["stella", inventory, "14d", "apply"],
    ["stella", inventory, "14", "delete"],
  ]) {
    const result = await run({ args });
    expect(result.exitCode, args.join(" ")).toBe(2);
    expect(result.deleted, args.join(" ")).toEqual([]);
  }
});
