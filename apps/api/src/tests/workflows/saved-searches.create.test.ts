import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, savedSearches } from "@/api/db/schema";
import saveSearch from "@/api/handlers/saved-searches/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  saveSearch,
  "a saved search joins the person's own list once even when it is sent twice, and one over a matter they cannot open is refused",
  async (verify, fixture) => {
    const { people, request, ids, testDb } = await rlsActors(fixture);
    const { organizationId, userId } = people.lawyer;
    const criteria = {
      version: 1,
      query: "termination notice",
      types: ["document"],
      kinds: [],
      mimeTypes: [],
      editedByUserIds: [],
      sort: "relevance",
    };
    const input = (workspaceId: string) =>
      request(saveSearch, {
        by: "lawyer",
        method: "POST",
        route: "/v1/saved-searches",
        body: v.parse(saveSearch.config.body, {
          name: "Notices",
          criteria: { ...criteria, workspaceIds: [workspaceId] },
        }),
      });
    await verify({
      read: async () => ({
        searches: await testDb
          .select({
            id: savedSearches.id,
            userId: savedSearches.userId,
            name: savedSearches.name,
            criteria: savedSearches.criteria,
          })
          .from(savedSearches)
          .where(eq(savedSearches.organizationId, organizationId)),
        events: await testDb
          .select({
            userId: auditLogs.userId,
            action: auditLogs.action,
            resourceId: auditLogs.resourceId,
          })
          .from(auditLogs)
          .where(eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.SAVED_SEARCH)),
      }),
      before: { searches: [], events: [] },
      refused: input(ids.wsB1),
      refusal: {
        code: 422,
        response: {
          message:
            "Saved search includes an inaccessible or inactive workspace",
        },
      },
      retry: () => input(ids.wsA1),
      replay: "stored-response",
      seededIds: [],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({
          id,
          name: "Notices",
          criteria: { ...criteria, workspaceIds: [ids.wsA1] },
        }),
        timestampFormat: "iso",
        readStoredTimestamps: async (id) => {
          const [row] = await testDb
            .select({
              createdAt: savedSearches.createdAt,
              updatedAt: savedSearches.updatedAt,
            })
            .from(savedSearches)
            .where(eq(savedSearches.id, toSafeId<"savedSearch">(id)));
          return row ?? panic("The search is not stored");
        },
      },
      created: (id) => ({
        searches: [
          {
            id,
            userId,
            name: "Notices",
            criteria: { ...criteria, workspaceIds: [ids.wsA1] },
          },
        ],
        events: [{ userId, action: AUDIT_ACTION.CREATE, resourceId: id }],
      }),
    });
  },
);
