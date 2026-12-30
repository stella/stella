import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";

import { workspaceMembers, workspaces } from "@/api/db/schema";
import { ratesRoute } from "@/api/handlers/rates/routes";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { unique } from "@/api/tests/helpers/sso-identity-provider";
import { enrolTimeBilling } from "@/api/tests/helpers/time-billing-enrolment";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: in-process sign-in and the PGlite read-only probe.
setDefaultTimeout(120_000);
let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

test("a signed-in owner can read an empty suggestion list before the first rate", async () => {
  const person = await createHumanSession({
    email: `rate-${unique()}@example.test`,
    orgName: `Rates ${unique()}`,
    orgSlugPrefix: "rates",
  });
  const organizationId = toSafeId<"organization">(person.organizationId);
  const userId = person.userId;
  await enrolTimeBilling(db, [{ userId, organizationId }]);
  const workspaceId = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease",
    reference: workspaceId,
  });
  await db.insert(workspaceMembers).values({ workspaceId, userId });
  await using api = serveRoutesForTest(ratesRoute);
  const query = new URLSearchParams({ userId, date: "2026-02-01" });
  const response = await api.fetch(
    new Request(
      `http://localhost/rates/${workspaceId}/suggestions?${query.toString()}`,
      { headers: { cookie: person.cookieHeader } },
    ),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toEqual({ items: [] });
});
