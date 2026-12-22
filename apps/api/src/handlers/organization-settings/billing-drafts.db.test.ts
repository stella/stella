import { afterAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import {
  agentSkillResources,
  agentSkills,
  featureEnrolments,
} from "@/api/db/schema";
import { env } from "@/api/env";
import updateSkillResource from "@/api/handlers/skills/resources/update";
import { createSafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { readBillingKnowledgeFile } from "./billing-drafts";

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});
afterAll(async () => await releaseRlsFixture());

test("a guideline saved twice builds on its own unpublished change", async () => {
  // Billing administration is admitted by the deployment flag and the
  // actor's own time-billing enrolment.
  testState.setConfig("FEATURE_TIME_BILLING", true);
  const context = {
    testDb,
    organizationId: ids.orgA,
    userId: ids.userAdmin,
  };
  await testDb
    .insert(featureEnrolments)
    .values({
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      featureId: "time-billing",
    })
    .onConflictDoNothing();
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    scope: "team",
  });
  const resourceId = createSafeId<"agentSkillResource">();
  const path = "references/billing.md";
  await testDb.insert(agentSkillResources).values({
    id: resourceId,
    organizationId: ids.orgA,
    skillId,
    path,
    content: "Published",
    sizeBytes: 9,
  });
  const read = async () =>
    await readBillingKnowledgeFile.handler(
      skillHandlerContext<
        Parameters<typeof readBillingKnowledgeFile.handler>[0]
      >({ ...context, params: { resourceId } }),
    );
  const save = async (content: string) =>
    await updateSkillResource.handler(
      skillHandlerContext<Parameters<typeof updateSkillResource.handler>[0]>({
        ...context,
        params: { skillId },
        body: {
          path,
          content,
          expectedCopyVersion: await skillBase(testDb, skillId),
        },
      }),
    );

  try {
    expect(await read()).toMatchObject({ content: "Published", path });
    for (const content of ["First edit", "Second edit"]) {
      expect(handlerFailure(await save(content))).toBeNull();
      expect(await read()).toMatchObject({
        content,
        path,
        copyVersion: await skillBase(testDb, skillId),
      });
    }
    const [published] = await testDb
      .select({ content: agentSkillResources.content })
      .from(agentSkillResources)
      .where(eq(agentSkillResources.id, resourceId));
    expect(published?.content).toBe("Published");
  } finally {
    await testDb.delete(agentSkills).where(eq(agentSkills.id, skillId));
  }
});
