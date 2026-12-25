import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { entitiesRoute } from "@/api/handlers/entities/routes";
import { workspacesRoute } from "@/api/handlers/workspaces/routes";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { createMatterWithMember } from "@/api/tests/helpers/matter-with-member";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  HIDDEN_TEXT_FOUND,
  hiddenTextScalingScenario,
  seedCheckedPdf,
  seedFileProperty,
  seedHiddenTextScaling,
} from "@/api/tests/read-scaling/hidden-text";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-in, membership routes and PGlite run in-process.
setDefaultTimeout(120_000);
let db: TestDatabase;
beforeAll(async () => {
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

test("a finding is read by the people on the matter, and by no one else", async () => {
  const { owner, member, organizationId, workspaceId } = await matterOf();
  const matter = { organizationId, workspaceId };
  const propertyId = await seedFileProperty(db, matter);
  const found = await seedCheckedPdf(db, {
    ...matter,
    propertyId,
    check: HIDDEN_TEXT_FOUND,
  });
  const locked = await seedCheckedPdf(db, {
    ...matter,
    propertyId,
    check: null,
    encrypted: true,
  });
  const unread = await seedCheckedPdf(db, {
    ...matter,
    propertyId,
    check: null,
  });
  const word = await seedCheckedPdf(db, {
    ...matter,
    propertyId,
    check: null,
    mimeType: DOCX_MIME_TYPE,
  });
  await using api = serveRoutesForTest([...entitiesRoute, ...workspacesRoute]);
  const read = async (
    actor: HumanBrowser,
    { entityId, fieldId }: Pick<typeof found, "entityId" | "fieldId">,
  ) => {
    const response = await api.fetch(
      `http://localhost/entities/${workspaceId}/entity/${entityId}/field/${fieldId}/hidden-text`,
      { headers: actor.headers() },
    );
    return { status: response.status, body: await response.text() };
  };
  const answer = async (document: typeof found) => {
    const { status, body } = await read(member, document);
    expect(status, body).toBe(200);
    const parsed: unknown = JSON.parse(body);
    return parsed;
  };

  expect(await answer(found)).toEqual({
    status: "found",
    findings: {
      hidden: HIDDEN_TEXT_FOUND.hidden,
      hiddenTotal: 1,
      hidingPages: [2],
    },
  });
  expect(await answer(locked)).toEqual({
    status: "not_checked",
    reason: "encrypted",
  });
  expect(await answer(unread)).toEqual({ status: "none" });
  expect(await answer(word)).toEqual({ status: "not_pdf" });
  // A file of another document is not found through this one.
  expect(
    await read(member, { entityId: unread.entityId, fieldId: found.fieldId }),
  ).toMatchObject({
    status: 404,
  });

  const removal = await api.fetch(
    `http://localhost/workspaces/${workspaceId}/members/${member.userId}`,
    { method: "DELETE", headers: owner.headers() },
  );
  expect(removal.status, await removal.text()).toBe(200);
  const refused = await read(member, found);
  expect(refused.status).toBe(404);
  expect(refused.body).not.toContain("Liability");
});

test("a finding costs the same to read however many documents the matter holds", async () => {
  const measureAt = async (size: number) => {
    const { owner, organizationId, workspaceId } = await matterOf();
    return await hiddenTextScalingScenario.measure(
      await seedHiddenTextScaling(db, {
        organizationId,
        size,
        userId: owner.userId,
        workspaceId,
      }),
    );
  };
  const small = await measureAt(10);
  const large = await measureAt(200);
  expect(small.rows).toBe(1);
  expect(large.rows).toBe(1);
  expect(small.statements).toBeGreaterThan(0);
  expect(
    readScalingViolations({
      small,
      large,
      budget: { maxStatements: 12, maxTransactionRoundTrips: 6 },
    }),
  ).toEqual([]);
});
