import { afterAll, beforeAll, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { caseLawDecisions, legalReaderAnnotations } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { buildActiveDecisionSection } from "@/api/handlers/chat/chat-prompt";
import { createSafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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

/** The section of a decision that carries `count` marks, one a minute. */
const sectionWithMarks = async (count: number) => {
  const decisionId = createSafeId<"caseLawDecision">();
  await testDb.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId: ids.caseLawSourceId,
    caseNumber: `MARKS-${decisionId}`,
    court: "Test Court",
    country: "CZE",
    language: "cs",
    fulltext: "The court dismissed the claim.",
  });
  await testDb.insert(legalReaderAnnotations).values(
    Array.from({ length: count }, (_, index) => ({
      organizationId: ids.orgB,
      userId: ids.userB1,
      targetType: "decision" as const,
      targetId: decisionId,
      kind: "highlight" as const,
      visibility: "private" as const,
      color: "yellow" as const,
      style: "highlight" as const,
      blockAnchorId: "p-1",
      startOffset: 0,
      endOffset: 9,
      quote: `mark-${String(index).padStart(3, "0")}`,
      createdAt: new Date(FIRST_MARK_AT + index * MINUTE_MS),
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
  const { prompt } = section.unwrap();
  return {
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
    const { marks, prompt } = await sectionWithMarks(count);

    expect(marks.length).toBeGreaterThan(0);
    expect(marks).toEqual(markNames(count - marks.length, count));
    expect(prompt).toContain(
      `(${count - marks.length} older marks are not listed here`,
    );
  });
}

test("marks that all fit are the whole list", async () => {
  const { marks, prompt } = await sectionWithMarks(5);

  expect(marks).toEqual(markNames(0, 5));
  expect(prompt).not.toContain("older marks are not listed here");
});
