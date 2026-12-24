import { afterAll, beforeAll, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { caseLawDecisions, legalReaderAnnotations } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { buildActiveDecisionSection } from "@/api/handlers/chat/chat-prompt";
import { createSafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { fitPromptParts } from "@/api/lib/chat/prompt-parts";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { EMPTY_FENCE, wholeSections } from "@/api/tests/helpers/whole-prompt";
import { withPublicLawReaderRole } from "@/api/tests/pglite-test-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const MARKS_READ = 200;
const FIRST_MARK_AT = Date.UTC(2025, 0, 1);
const MINUTE_MS = 60_000;

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

type StoredMark = Pick<
  typeof legalReaderAnnotations.$inferInsert,
  "body" | "createdAt" | "groupId" | "kind" | "quote"
>;

/** `count` highlights, one a minute. */
const highlights = (count: number, firstAt = FIRST_MARK_AT): StoredMark[] =>
  Array.from({ length: count }, (_, index) => ({
    kind: "highlight",
    quote: `mark-${String(index).padStart(3, "0")}`,
    createdAt: new Date(firstAt + index * MINUTE_MS),
  }));

const DECISION_WORDING = "The court dismissed the claim.";

/** The section of a decision that carries these marks. */
const sectionWithMarks = async (
  marks: readonly StoredMark[],
  fulltext = DECISION_WORDING,
) => {
  const decisionId = createSafeId<"caseLawDecision">();
  await testDb.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId: ids.caseLawSourceId,
    caseNumber: `MARKS-${decisionId}`,
    court: "Test Court",
    country: "CZE",
    language: "cs",
    fulltext,
  });
  await testDb.insert(legalReaderAnnotations).values(
    marks.map((mark) => ({
      organizationId: ids.orgB,
      userId: ids.userB1,
      targetType: "decision" as const,
      targetId: decisionId,
      visibility: "private" as const,
      color: mark.kind === "highlight" ? ("yellow" as const) : null,
      style: mark.kind === "highlight" ? ("highlight" as const) : null,
      blockAnchorId: "p-1",
      startOffset: 0,
      endOffset: 9,
      ...mark,
    })),
  );
  const readCases = async <T>(
    fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) =>
    await withPublicLawReaderRole(
      testDb,
      async (tx) => await fn(asTestRaw<CaseLawPublicReadTransaction>(tx)),
    );
  const section = await buildActiveDecisionSection({
    activeDecision: { decisionId },
    caseLawDb: Object.assign(readCases, caseLawPublicReadDb),
    organizationId: ids.orgB,
    safeDb: asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgB, ids.userB1)),
    userId: ids.userB1,
  });
  const { parts } = section.unwrap();
  const prompt = wholeSections(parts);
  return {
    parts,
    prompt,
    marks: [...prompt.matchAll(/mark-\d{3}/gu)].map(([mark]) => mark),
  };
};

const markNames = (from: number, to: number) =>
  Array.from(
    { length: to - from },
    (_, index) => `mark-${String(from + index).padStart(3, "0")}`,
  );

for (const count of [MARKS_READ, MARKS_READ + 3]) {
  test(`of ${count} marks the prompt keeps the newest, oldest first, and counts every other one`, async () => {
    const { marks, prompt } = await sectionWithMarks(highlights(count));

    expect(marks.length).toBeGreaterThan(0);
    expect(marks).toEqual(markNames(count - marks.length, count));
    expect(prompt).toContain(
      `(${count - marks.length} older marks are not listed here`,
    );
  });
}

test("in any room the prompt lists whole marks, the newest, and counts every other one", async () => {
  const total = 40;
  const { parts, prompt } = await sectionWithMarks(highlights(total));
  const lines = prompt.split("\n").filter((line) => line.includes("mark-"));
  expect(lines).toHaveLength(total);

  const kept = new Set<number>();
  for (let maxChars = 0; maxChars <= prompt.length; maxChars += 250) {
    const text = fitPromptParts({ maxChars, parts, separator: "\n\n" });
    const listed = text.split("\n").filter((line) => line.includes("mark-"));
    expect(listed).toEqual(lines.slice(total - listed.length));
    const omitted = total - listed.length;
    if (omitted > 0) {
      expect(text).toContain(
        listed.length === 0
          ? `(${total} marks are not listed here`
          : `(${omitted} older marks are not listed here`,
      );
    }
    kept.add(listed.length);
  }
  expect(kept.has(0)).toBe(true);
  expect(kept.size).toBeGreaterThan(3);
});

test("a decision whose text has no room says so and claims none of its wording", async () => {
  const { parts, prompt } = await sectionWithMarks(highlights(1));
  expect(prompt).toContain(DECISION_WORDING);

  const text = fitPromptParts({ maxChars: 0, parts, separator: "\n\n" });
  expect(text).not.toContain(DECISION_WORDING);
  expect(text).toContain("The decision's text did not fit here.");
  expect(text).not.toContain("follows unanchored");
  expect(text).not.toMatch(EMPTY_FENCE);
});

test("a flat decision cut in any room marks the cut and never splits a character", async () => {
  // Two code units each, so that every odd cut would fall inside one.
  const { parts, prompt } = await sectionWithMarks(
    highlights(1),
    `§${"⚖️😀".repeat(8000)}`,
  );
  expect(prompt).toContain("…[truncated]");
  expect(prompt.isWellFormed()).toBe(true);

  for (let maxChars = 2000; maxChars < 14_000; maxChars += 777) {
    const text = fitPromptParts({ maxChars, parts, separator: "\n\n" });
    expect(text.isWellFormed()).toBe(true);
    expect(text).toContain("…[truncated]");
  }
});

test("marks that all fit are the whole list", async () => {
  const { marks, prompt } = await sectionWithMarks(highlights(5));

  expect(marks).toEqual(markNames(0, 5));
  expect(prompt).not.toContain("older marks are not listed here");
});

test("a comment that reaches past the rows read is left out whole and counted", async () => {
  const groupId = Bun.randomUUIDv7();
  const comment = ["first", "second"].map((paragraph, index): StoredMark => ({
    kind: "comment",
    groupId,
    quote: `${paragraph}-paragraph`,
    body: index === 0 ? "the reader's words" : null,
    createdAt: new Date(FIRST_MARK_AT),
  }));
  // Five marks of many paragraphs, so that all of them fit in the section.
  const newer = highlights(MARKS_READ - 1, FIRST_MARK_AT + MINUTE_MS);
  const groups = Array.from({ length: 5 }, () => Bun.randomUUIDv7());
  const { prompt } = await sectionWithMarks([
    ...comment,
    ...newer.map((mark, index) => ({
      ...mark,
      groupId: groups.at(Math.floor(index / 40)),
    })),
  ]);

  expect(prompt).toContain("mark-000");
  expect(prompt).not.toContain("-paragraph");
  expect(prompt).toContain("(1 older marks are not listed here");
});
