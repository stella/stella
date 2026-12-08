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

const PIPELINE = "apps/api/src/handlers/case-law/ingestion/pipeline";

const git = async (cwd: string, args: string[]) => {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited, stderr).toBe(0);
};

type SourceEdit = { file: string; from: string; to: string };

/**
 * This checkout's head in a scratch worktree, with one writer source edited
 * in its working tree: what `compareCheckouts` compares against the head
 * commit, the base. An edit whose source text is gone fails rather than
 * comparing two identical trees.
 */
const compareEditedWriter = async ({ file, from, to }: SourceEdit) => {
  const parent = await mkdtemp(path.join(tmpdir(), "derived-output-proof-"));
  const tree = path.join(parent, "tree");
  await git(REPOSITORY_ROOT, [
    "-c",
    "core.hooksPath=/dev/null",
    "worktree",
    "add",
    "--detach",
    tree,
    "HEAD",
  ]);
  try {
    await symlink(
      path.join(REPOSITORY_ROOT, "node_modules"),
      path.join(tree, "node_modules"),
    );
    const source = path.join(tree, file);
    const text = await Bun.file(source).text();
    expect(text.split(from)).toHaveLength(2);
    await Bun.write(
      source,
      text.replace(from, () => to),
    );
    return await compareCheckouts({
      root: tree,
      base: "HEAD",
      adapters: Object.values(DERIVED_OUTPUT_STREAM),
    });
  } finally {
    await git(REPOSITORY_ROOT, ["worktree", "remove", "--force", tree]);
    await rm(parent, { recursive: true, force: true });
  }
};

type Results = Awaited<ReturnType<typeof compareCheckouts>>;

const resultOf = (results: Results, stream: DerivedOutputStream) =>
  results.find(({ adapter }) => adapter === stream);

// timeout: the real fixture harness runs three times over every recorded fixture.
test(
  "a citation row field the writer derives differently fails only the citation stream's proof",
  async () => {
    const results = await compareEditedWriter({
      file: `${PIPELINE}/citations.ts`,
      from: "sectionIndex: reference.sectionIndex,",
      to: "sectionIndex: reference.sectionIndex + 1,",
    });
    const citations = resultOf(results, DERIVED_OUTPUT_STREAM.CITATIONS);
    expect(citations).toMatchObject({ status: "different" });
    if (citations?.status !== "different") {
      return;
    }
    expect(citations.field).toMatch(
      /^\$\.derived\.rows\[\d+\]\.sectionIndex$/u,
    );
    expect(citations.head).toBe(Number(citations.base) + 1);
    expect(resultOf(results, DERIVED_OUTPUT_STREAM.REVIEWS)).toEqual({
      adapter: DERIVED_OUTPUT_STREAM.REVIEWS,
      status: "identical",
    });
    expect(proofFailures(results)).toEqual([
      `case-law-citations: fixture ${citations.fixture} derives different output at ${citations.field}; bump its version instead of the marker`,
    ]);
  },
  COMPARISON_TIMEOUT_MS,
);

// timeout: the real fixture harness runs three times over every recorded fixture.
test(
  "a review plan field the writer derives differently fails only the review stream's proof",
  async () => {
    const results = await compareEditedWriter({
      file: `${PIPELINE}/decision-reviews.ts`,
      from: "reviewedDocketFamilyKey: reference.family.canonical,",
      to: 'reviewedDocketFamilyKey: reference.family.canonical + "/edited",',
    });
    const reviews = resultOf(results, DERIVED_OUTPUT_STREAM.REVIEWS);
    expect(reviews).toMatchObject({ status: "different" });
    if (reviews?.status !== "different") {
      return;
    }
    expect(reviews.field).toMatch(
      /^\$\.derived\[\d+\]\.reviewedDocketFamilyKey$/u,
    );
    expect(reviews.head).toBe(`${String(reviews.base)}/edited`);
    expect(resultOf(results, DERIVED_OUTPUT_STREAM.CITATIONS)).toEqual({
      adapter: DERIVED_OUTPUT_STREAM.CITATIONS,
      status: "identical",
    });
    expect(proofFailures(results)).toEqual([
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
