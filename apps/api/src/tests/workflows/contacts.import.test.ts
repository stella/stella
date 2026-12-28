import { eq } from "drizzle-orm";
import * as v from "valibot";

import { contactImportRequests, contacts } from "@/api/db/schema";
import importContacts from "@/api/handlers/contacts/import";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  importContacts,
  "a new import request stores its contact, and a request ID used for other rows stores nothing",
  async (verify, fixture) => {
    const { testDb } = fixture;
    const { context, trailOf, organizationId, userId } = matterActor(fixture);
    const displayName = "Ludmila Hrubešová";
    const usedRequestId = createSafeId<"contactImportRequest">();
    await testDb.insert(contactImportRequests).values({
      id: createSafeId<"contactImportRequest">(),
      organizationId,
      userId,
      idempotencyKey: usedRequestId,
      requestFingerprint: "0".repeat(64),
      result: { results: [] },
    });
    const input = (importRequestId: typeof usedRequestId) =>
      createTestHandlerContext<Parameters<typeof importContacts.handler>[0]>({
        ...context({ method: "POST", route: "/v1/contacts/import" }),
        body: v.parse(importContacts.config.body, {
          importRequestId,
          taxIdScheme: "none",
          rows: [{ type: "person", displayName }],
        }),
      });
    await withLostCommitEffects(async () => {
      await verify({
        read: async () => {
          const saved = await testDb
            .select({
              id: contacts.id,
              organizationId: contacts.organizationId,
              createdBy: contacts.createdBy,
            })
            .from(contacts)
            .where(eq(contacts.displayName, displayName));
          return { saved, ...(await trailOf(saved.map(({ id }) => id))) };
        },
        before: { saved: [], events: [], marks: [] },
        refused: input(usedRequestId),
        refusal: {
          code: 409,
          response: {
            message: "Import request was already used for different contacts",
          },
        },
        retry: input(createSafeId<"contactImportRequest">()),
        seededIds: [],
        createdResponse: {
          idIn: "results",
          idKey: "contactId",
          expected: (contactId) => ({
            results: [{ index: 0, status: "created", contactId }],
            replayed: false,
          }),
        },
        created: (id) => ({
          saved: [{ id, organizationId, createdBy: userId }],
          events: [
            {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
              resourceId: id,
            },
          ],
          marks: [{ kind: SEARCH_PROJECTION_KIND.contact, sourceId: id }],
        }),
      });
    });
  },
);
