import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { agentSkillComments } from "@/api/db/schema";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { LIMITS } from "@/api/lib/limits";
import {
  handlerFailure,
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import listSkillComments from "./list";

type ListContext = Parameters<typeof listSkillComments.handler>[0];

const PAGE = LIMITS.agentSkillCommentsPageSizeMax;
const WRITTEN_AT = new Date("2025-01-01T00:00:00.000Z");

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

const seedComments = async (count: number) => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgB,
    userId: ids.userB1,
  });
  const revision =
    (await testDb.transaction(
      async (tx) =>
        await loadLatestSkillRevision(testTransaction(tx), {
          skillId,
          organizationId: ids.orgB,
        }),
    )) ?? panic("expected an initial skill revision");
  const rows = await testDb
    .insert(agentSkillComments)
    .values(
      Array.from({ length: count }, (_, index) => ({
        organizationId: ids.orgB,
        skillId,
        revisionId: revision.id,
        authorId: ids.userB1,
        body: `Comment ${String(index)}`,
        rangeStart: 0,
        rangeEnd: 1,
        anchorText: "T",
        // One instant for all: a page border falls inside equal timestamps.
        createdAt: WRITTEN_AT,
      })),
    )
    .returning({ id: agentSkillComments.id });
  return { skillId, commentIds: rows.map(({ id }) => id).toSorted() };
};

const list = async (
  skillId: Awaited<ReturnType<typeof seedComments>>["skillId"],
  cursor?: string,
) =>
  await listSkillComments.handler(
    skillHandlerContext<ListContext>({
      testDb,
      organizationId: ids.orgB,
      userId: ids.userB1,
      params: { skillId },
      query: cursor === undefined ? {} : { cursor },
    }),
  );

test("every comment is reached through the pages, none twice", async () => {
  const { skillId, commentIds } = await seedComments(PAGE + 2);

  const first = await list(skillId);
  if (!("items" in first)) {
    return panic("expected the first page of comments");
  }
  expect(first.items).toHaveLength(PAGE);
  const second = await list(
    skillId,
    first.nextCursor ?? panic("expected a second page"),
  );
  if (!("items" in second)) {
    return panic("expected the second page of comments");
  }

  expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items].map(({ id }) => id)).toEqual(
    commentIds,
  );
});

test("a cursor no page handed out is refused", async () => {
  const { skillId } = await seedComments(1);

  expect(handlerFailure(await list(skillId, "not-a-cursor"))).toMatchObject({
    code: 400,
    refusal: "invalid_cursor",
  });
});
