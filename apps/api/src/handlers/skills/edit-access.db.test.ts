import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import type { SkillEditAccess } from "@stll/api-contract";

import { member } from "@/api/db/auth-schema";
import { agentSkillCitations } from "@/api/db/schema";
import readSkillDraft from "@/api/handlers/skills/draft/get";
import readSkill from "@/api/handlers/skills/get";
import updateSkill from "@/api/handlers/skills/update";
import { type SkillBinding, UNBOUND } from "@/api/lib/agent-skills/binding";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});
afterAll(async () => await releaseRlsFixture());

const ROLES = ["owner", "admin", "member"] as const;
type Role = (typeof ROLES)[number];

const BINDINGS = {
  "no binding": () => UNBOUND,
  "a matter": () => ({ boundClientId: null, boundWorkspaceId: ids.wsA1 }),
  "a client": () => ({ boundClientId: ids.contactA, boundWorkspaceId: null }),
} satisfies Record<string, () => SkillBinding>;

const CASES = ROLES.flatMap((role) =>
  Object.entries(BINDINGS).map(([bound, binding]) => ({
    binding,
    bound,
    role,
  })),
);

const SKILLS = (["team", "private"] as const).flatMap((scope) =>
  (["authored", "bundled"] as const).flatMap((origin) =>
    (["caller", "colleague"] as const).map((author) => ({
      author,
      origin,
      scope,
    })),
  ),
);

/** Row security reads the stored role, the handlers the session's. */
const holdRole = async (role: Role) => {
  await testDb
    .update(member)
    .set({ role })
    .where(
      and(eq(member.organizationId, ids.orgA), eq(member.userId, ids.userA1)),
    );
};

const callerContext = (role: Role) => ({
  organizationId: ids.orgA,
  role,
  testDb,
  userId: ids.userA1,
  workspaceIds: [ids.wsA1],
});

/** What a read reports, or null for a skill the caller cannot see. */
const reportedAccess = async (role: Role, skillId: SafeId<"agentSkill">) => {
  const page = await readSkill.handler(
    skillHandlerContext<Parameters<typeof readSkill.handler>[0]>({
      ...callerContext(role),
      params: { skillId },
      query: { state: "draft" },
    }),
  );
  const review = await readSkillDraft.handler(
    skillHandlerContext<Parameters<typeof readSkillDraft.handler>[0]>({
      ...callerContext(role),
      params: { skillId },
    }),
  );
  if (!("editAccess" in page) || !("editAccess" in review)) {
    expect(handlerFailure(page)?.code).toBe(404);
    expect(handlerFailure(review)?.code).toBe(404);
    return null;
  }
  expect(review.editAccess).toBe(page.editAccess);
  return page.editAccess;
};

const save = async (
  role: Role,
  skillId: SafeId<"agentSkill">,
  change: { body: string } | { enabled: boolean },
) =>
  handlerFailure(
    await updateSkill.handler(
      skillHandlerContext<Parameters<typeof updateSkill.handler>[0]>({
        ...callerContext(role),
        body: {
          ...change,
          expectedCopyVersion: await skillBase(testDb, skillId),
        },
        params: { skillId },
      }),
    ),
  );

const WRITES = {
  content: { switched: true, written: true },
  enablement: { switched: true, written: false },
  none: { switched: false, written: false },
} as const satisfies Record<
  SkillEditAccess,
  { switched: boolean; written: boolean }
>;

describe("the edit access a read reports is what the edit route allows", () => {
  test.each(CASES)("$role, bound to $bound", async ({ binding, role }) => {
    await holdRole(role);
    try {
      for (const { author, origin, scope } of SKILLS) {
        const skillId = await insertTestSkill(testDb, {
          binding: binding(),
          organizationId: ids.orgA,
          origin,
          scope,
          userId: author === "caller" ? ids.userA1 : ids.userA2,
        });
        const reported = await reportedAccess(role, skillId);
        const text = await save(role, skillId, { body: "Rewritten." });
        const enabled = await save(role, skillId, { enabled: false });
        for (const refused of [text, enabled]) {
          expect([undefined, 403, 404]).toContain(refused?.code);
        }

        expect({
          author,
          origin,
          scope,
          switched: enabled === null,
          written: text === null,
        }).toEqual({ author, origin, scope, ...WRITES[reported ?? "none"] });
        // Only a colleague's own private skill is out of sight.
        expect(reported === null).toBe(
          scope === "private" && author === "colleague",
        );
      }
    } finally {
      await holdRole("member");
    }
  });
});

test("a reader who may not edit learns that the skill cites a law, and of no waiting suggestion", async () => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    scope: "team",
    userId: ids.userA2,
  });
  const read = async () =>
    await readSkill.handler(
      skillHandlerContext<Parameters<typeof readSkill.handler>[0]>({
        ...callerContext("member"),
        params: { skillId },
        query: { state: "published" },
      }),
    );
  const quiet = { editAccess: "none", lawSuggestionWaitsUntil: null };
  expect(await read()).toMatchObject({ ...quiet, citesLaw: false });
  await testDb.insert(agentSkillCitations).values({
    organizationId: ids.orgA,
    skillId,
    revisionId: await latestTestSkillRevisionId(testDb, skillId),
    country: "CZE",
    eli: "/eli/cz/sb/1963/99",
    anchor: "par_204",
    provision: "§ 204",
    passage: "§ 204",
    documentId: createSafeId<"legislationDocument">(),
    kind: "dated",
    appliedVersion: "2026-01-01",
  });
  expect(await read()).toMatchObject({ ...quiet, citesLaw: true });
});
