import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { workspaceContacts } from "@/api/db/schema";
import linkContact from "@/api/handlers/workspaces/contacts/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  linkContact,
  "a witness is linked once to the matter, and a contact of another organization is not",
  async (verify, fixture) => {
    const { testDb, ids } = fixture;
    const { context, trailOf, organizationId, workspaceId } =
      matterActor(fixture);
    const link = { role: "witness", isPrimary: false, notes: null } as const;
    const input = (contactId: typeof ids.contactA2) =>
      createTestHandlerContext<Parameters<typeof linkContact.handler>[0]>({
        ...context({
          method: "PUT",
          route: "/v1/workspaces/:workspaceId/contacts",
        }),
        params: { workspaceId },
        body: v.parse(linkContact.config.body, { contactId, role: link.role }),
      });
    const readCreatedAt = async (id: string) => {
      const [row] = await testDb
        .select({ createdAt: workspaceContacts.createdAt })
        .from(workspaceContacts)
        .where(eq(workspaceContacts.id, toSafeId<"workspaceContact">(id)));
      return row ?? panic("The contact was not linked");
    };
    await withLostCommitEffects(async () => {
      await verify({
        read: async () => {
          const saved = await testDb
            .select({
              id: workspaceContacts.id,
              contactId: workspaceContacts.contactId,
            })
            .from(workspaceContacts)
            .where(
              and(
                eq(workspaceContacts.workspaceId, workspaceId),
                eq(workspaceContacts.role, link.role),
              ),
            );
          return {
            saved,
            ...(await trailOf([...saved.map(({ id }) => id), workspaceId])),
          };
        },
        before: { saved: [], events: [], marks: [] },
        refused: input(ids.contactB),
        refusal: { code: 400, response: { message: "Contact not found" } },
        retry: () => input(ids.contactA2),
        replay: "stored-response",
        seededIds: [],
        createdResponse: {
          idKey: "id",
          expected: (id) => ({
            id,
            organizationId,
            workspaceId,
            contactId: ids.contactA2,
            ...link,
          }),
          readStoredTimestamps: readCreatedAt,
        },
        created: (id) => ({
          saved: [{ id, contactId: ids.contactA2 }],
          events: [
            {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT,
              resourceId: id,
            },
          ],
          marks: [
            { kind: SEARCH_PROJECTION_KIND.workspace, sourceId: workspaceId },
          ],
        }),
      });
    });
  },
);
