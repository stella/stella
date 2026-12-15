import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { REPOSITORY_ROOT } from "./check-parser-versions";
import { DERIVED_OUTPUT_STREAM } from "./derived-output-streams";
import type { DerivedOutputStream } from "./derived-output-streams";
import { compareCheckouts } from "./parser-output-diff";
import { proofFailures } from "./prove-unchanged-parser-output";

const COMPARISON_TIMEOUT_MS = 600_000;

const INGESTION = "apps/api/src/handlers/case-law/ingestion";
const PIPELINE = `${INGESTION}/pipeline`;

const git = async (cwd: string, args: string[]) => {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  return { status: await child.exited, stderr };
};

type SourceEdit = { file: string; from: string; to: string };

/**
 * This checkout's head commit in a scratch worktree, with writer sources
 * edited in its working tree: what `compareCheckouts` compares against the
 * head commit, the base. Uncommitted changes in this checkout take no part.
 * An edit whose source text is gone fails rather than comparing two
 * identical trees.
 */
const compareEditedWriter = async (edits: readonly SourceEdit[]) => {
  const parent = await mkdtemp(path.join(tmpdir(), "derived-output-proof-"));
  const tree = path.join(parent, "tree");
  try {
    const added = await git(REPOSITORY_ROOT, [
      "-c",
      "core.hooksPath=/dev/null",
      "worktree",
      "add",
      "--detach",
      tree,
      "HEAD",
    ]);
    expect(added.status, added.stderr).toBe(0);
    await symlink(
      path.join(REPOSITORY_ROOT, "node_modules"),
      path.join(tree, "node_modules"),
    );
    for (const { file, from, to } of edits) {
      const source = path.join(tree, file);
      const text = await Bun.file(source).text();
      expect(text.split(from)).toHaveLength(2);
      await Bun.write(
        source,
        text.replace(from, () => to),
      );
    }
    return await compareCheckouts({
      root: tree,
      base: "HEAD",
      adapters: Object.values(DERIVED_OUTPUT_STREAM),
    });
  } finally {
    // Runs even after a failed add, and never masks the test's own failure.
    await git(REPOSITORY_ROOT, ["worktree", "remove", "--force", tree]);
    await rm(parent, { recursive: true, force: true });
  }
};

type Results = Awaited<ReturnType<typeof compareCheckouts>>;

const resultOf = (results: Results, stream: DerivedOutputStream) =>
  results.find(({ adapter }) => adapter === stream);

// timeout: the real fixture harness runs three times over every recorded fixture.
test(
  "a citation row field and a review plan field the writer derives differently each fail their stream's proof",
  async () => {
    // One comparison for both edits: each run parses every fixture.
    const results = await compareEditedWriter([
      {
        file: `${PIPELINE}/citations.ts`,
        from: "sectionIndex: reference.sectionIndex,",
        to: "sectionIndex: reference.sectionIndex + 1,",
      },
      {
        file: `${INGESTION}/review-extractors.ts`,
        from: "reviewedDocketFamilyKey: reference.family.canonical,",
        to: 'reviewedDocketFamilyKey: reference.family.canonical + "/edited",',
      },
    ]);
    const citations = resultOf(results, DERIVED_OUTPUT_STREAM.CITATIONS);
    const reviews = resultOf(results, DERIVED_OUTPUT_STREAM.REVIEWS);
    expect(citations).toMatchObject({
      status: "different",
      field: expect.stringMatching(/^\$\.derived\.rows\[\d+\]\.sectionIndex$/u),
    });
    expect(reviews).toMatchObject({
      status: "different",
      field: expect.stringMatching(
        /^\$\.derived\[\d+\]\.reviewedDocketFamilyKey$/u,
      ),
    });
    if (citations?.status !== "different" || reviews?.status !== "different") {
      return;
    }
    expect(citations.head).toBe(Number(citations.base) + 1);
    expect(reviews.head).toBe(`${String(reviews.base)}/edited`);
    expect(proofFailures(results)).toEqual([
      `case-law-citations: fixture ${citations.fixture} derives different output at ${citations.field}; bump its version instead of the marker`,
      `case-law-reviews: fixture ${reviews.fixture} derives different output at ${reviews.field}; bump its version instead of the marker`,
    ]);
  },
  COMPARISON_TIMEOUT_MS,
);

test("a derived claim no fixture derives is unproven, in the derived wording", () => {
  expect(
    proofFailures([
      { adapter: DERIVED_OUTPUT_STREAM.REVIEWS, status: "uncovered" },
      { adapter: "cz-nss", status: "uncovered" },
    ]),
  ).toEqual([
    "case-law-reviews: no fixture document derives this output, so its marker cannot be proven; bump its version instead",
    "cz-nss: no parser fixture exercises it, so its marker cannot be proven; bump its parser version instead",
  ]);
});
