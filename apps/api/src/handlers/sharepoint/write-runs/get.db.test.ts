import { panic } from "better-result";
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";

import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { sharepointRoute } from "@/api/handlers/sharepoint/routes";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { createMatterWithMember } from "@/api/tests/helpers/matter-with-member";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  seedSharepointWriteRuns,
  seedSharepointWriteRunScaling,
  sharepointWriteRunScalingScenario,
} from "@/api/tests/read-scaling/sharepoint-write-runs";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-in, membership routes and PGlite run in-process.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
let db: TestDatabase;
testState.beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const matterOf = async () => {
  const { organizationId, ...people } = await createMatterWithMember(db);
  return {
    ...people,
    organizationId: brandPersistedOrganizationId(organizationId),
  };
};

test("a member reads their own write to SharePoint, and no one else's", async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  const { owner, member, organizationId, workspaceId } = await matterOf();
  const [run = panic("Seeding made no run")] = await seedSharepointWriteRuns(
    db,
    { organizationId, size: 1, userId: member.userId, workspaceId },
  );
  await using api = serveRoutesForTest(sharepointRoute);
  const read = async (
    actor: HumanBrowser,
    runId: SafeId<"sharepointWriteRun">,
  ) => {
    const response = await api.fetch(
      `http://localhost/sharepoint/write-runs/${workspaceId}/${runId}`,
      { headers: actor.headers() },
    );
    const body: unknown = await response.json();
    return { status: response.status, body };
  };

  expect(await read(member, run.runId)).toMatchObject({
    status: 200,
    body: {
      run: {
        id: run.runId,
        entityId: run.entityId,
        status: SHAREPOINT_WRITE_RUN_STATUS.completed,
        outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
        error: null,
      },
      link: { itemId: run.itemId },
    },
  });

  // A colleague on the same matter gets the answer of a run that never was.
  const colleague = await read(owner, run.runId);
  expect(colleague).toMatchObject({
    status: 404,
    body: { code: SHAREPOINT_REFUSAL_CODE.writeRunNotFound },
  });
  expect(await read(member, createSafeId<"sharepointWriteRun">())).toEqual(
    colleague,
  );
});

test("a write costs the same to read however many the matter holds", async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  const measureAt = async (size: number) => {
    const { member, organizationId, workspaceId } = await matterOf();
    return await sharepointWriteRunScalingScenario.measure(
      await seedSharepointWriteRunScaling(db, {
        organizationId,
        size,
        userId: member.userId,
        workspaceId,
      }),
    );
  };
  const small = await measureAt(10);
  const large = await measureAt(200);
  expect(small.statements).toBeGreaterThan(0);
  expect(
    readScalingViolations({
      small,
      large,
      budget: { maxStatements: 3, maxTransactionRoundTrips: 0 },
    }),
  ).toEqual([]);
});
