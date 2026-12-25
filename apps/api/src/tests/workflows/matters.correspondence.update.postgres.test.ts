import { panic } from "better-result";
import { expect } from "bun:test";
import { and, eq } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import {
  auditLogs,
  correspondence,
  entities,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import updateCorrespondence from "@/api/handlers/workspaces/correspondence/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { unwrapStatus } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { recordMatterAnnouncements } from "@/api/tests/helpers/matter-announcements";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  updateCorrespondence,
  "a letter goes only to someone on the matter, its open pages hear of it, and a colleague leaving at the same moment is not given one",
  async (verify, databaseUrl) => {
    await withContendingWriters(
      databaseUrl,
      async ({ holder, waiter, race }) => {
        const { db } = waiter;
        const {
          organizationId,
          actorUserId: userId,
          targetUserId: colleagueId,
          members,
          cleanup,
        } = await seedMemberBillingScaling(db, 3);
        const announcements = recordMatterAnnouncements(
          RESOURCE_TYPE.CORRESPONDENCE,
        );
        try {
          const outsiderId =
            members.find(
              (member) =>
                member.userId !== userId && member.userId !== colleagueId,
            )?.userId ?? panic("The third member is missing");
          const matterId = createSafeId<"workspace">();
          await db.insert(workspaces).values({
            id: matterId,
            organizationId,
            name: "Lease",
            reference: matterId,
          });
          await db.insert(workspaceMembers).values([
            { workspaceId: matterId, userId },
            { workspaceId: matterId, userId: colleagueId },
          ]);
          const scopedDb = createScopedDb(
            markRlsDatabase(db),
            [matterId],
            organizationId,
            userId,
          );
          const file = async (subject: string) =>
            await scopedDb(async (tx) => {
              const id = createSafeId<"correspondence">();
              const sourceEntityId = createSafeId<"entity">();
              await tx.insert(entities).values({
                id: sourceEntityId,
                workspaceId: matterId,
                kind: "document",
                name: subject,
              });
              const [row] = await tx
                .insert(correspondence)
                .values({
                  id,
                  organizationId,
                  workspaceId: matterId,
                  channel: "email",
                  direction: "in",
                  source: "upload",
                  sourceEntityId,
                  originalSignature: { status: "unverified" },
                  messageId: `<${id}@example.test>`,
                  contentHash: "a".repeat(64),
                  dedupKey: id.replaceAll("-", "").repeat(2),
                  from: { address: "client@example.test", name: null },
                  to: [{ address: "office@example.test", name: null }],
                  cc: [],
                  subject,
                  receivedAt: new Date("2026-11-02T10:00:00Z"),
                  references: [],
                  bodyText: "",
                })
                .returning();
              return row ?? panic("The letter is not stored");
            });
          const letter = await file("Lease notice");
          const beside = await file("Invoice query");

          const assign = (
            correspondenceId: typeof letter.id,
            assigneeId: typeof userId,
          ) => {
            const request = new Request("https://example.test/correspondence", {
              method: "PATCH",
            });
            return createTestHandlerContext<
              Parameters<typeof updateCorrespondence.handler>[0]
            >({
              audit: createAuditRecorder({
                organizationId,
                workspaceId: matterId,
                userId,
                request,
                server: null,
              }),
              safeDb: createSafeDb(
                markRlsDatabase(db),
                [matterId],
                organizationId,
                userId,
              ),
              scopedDb,
              getWorkspaceAccess: async (id) =>
                await Promise.resolve(
                  id === matterId
                    ? { id, status: WORKSPACE_STATUS.active }
                    : null,
                ),
              memberRole: sessionMemberRole("owner"),
              session: { activeOrganizationId: organizationId },
              user: { id: userId },
              workspaceId: matterId,
              request,
              route:
                "/v1/workspaces/:workspaceId/correspondence/:correspondenceId" satisfies ApiRoutePath,
              params: { workspaceId: matterId, correspondenceId },
              body: { handlingState: "handled", assigneeId },
            });
          };

          const announced = new Set<string>();
          const read = async () => {
            for (const matter of await announcements.take()) {
              announced.add(matter);
            }
            return await scopedDb(async (tx) => ({
              letters: new Set(
                await tx
                  .select({
                    id: correspondence.id,
                    subject: correspondence.subject,
                    handlingState: correspondence.handlingState,
                    assigneeId: correspondence.assigneeId,
                  })
                  .from(correspondence)
                  .where(eq(correspondence.workspaceId, matterId)),
              ),
              events: await tx
                .select({
                  userId: auditLogs.userId,
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
                  changes: auditLogs.changes,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(
                      auditLogs.resourceType,
                      AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
                    ),
                  ),
                ),
              announced: new Set(announced),
            }));
          };
          const open = ({ id, subject }: typeof letter) => ({
            id,
            subject,
            handlingState: "new" as const,
            assigneeId: null,
          });
          const handled = {
            handlingState: "handled" as const,
            assigneeId: colleagueId,
          };
          const notOnMatter = {
            code: 400,
            response: { message: "Assignee must belong to the matter" },
          };
          const after = {
            letters: new Set([{ ...open(letter), ...handled }, open(beside)]),
            events: [
              {
                userId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: letter.id,
                changes: {
                  handlingState: { old: "new", new: "handled" },
                  assigneeId: { old: null, new: colleagueId },
                },
              },
            ],
            announced: new Set([matterId]),
          };
          const {
            organizationId: _organizationId,
            workspaceId: _workspaceId,
            contentHash: _contentHash,
            dedupKey: _dedupKey,
            intake: _intake,
            authenticatedSenderAddress: _authenticatedSenderAddress,
            spf: _spf,
            dkim: _dkim,
            dmarc: _dmarc,
            alignedIdentifier: _alignedIdentifier,
            ...shown
          } = letter;
          await verify({
            read,
            before: {
              letters: new Set([open(letter), open(beside)]),
              events: [],
              announced: new Set(),
            },
            refused: assign(letter.id, outsiderId),
            refusal: notOnMatter,
            retry: assign(letter.id, colleagueId),
            storedSuccess: async () => {
              const [stored] = await scopedDb(
                async (tx) =>
                  await tx
                    .select({ updatedAt: correspondence.updatedAt })
                    .from(correspondence)
                    .where(eq(correspondence.id, letter.id)),
              );
              return { record: { ...shown, ...handled, ...stored } };
            },
            after,
          });

          // The colleague leaves the matter while the other letter is handed
          // to them: the assignment waits for the removal, then is refused.
          announced.clear();
          const response = await race(async ({ block }) => {
            await holder.db.transaction(async (tx) => {
              await tx
                .delete(workspaceMembers)
                .where(
                  and(
                    eq(workspaceMembers.workspaceId, matterId),
                    eq(workspaceMembers.userId, colleagueId),
                  ),
                );
              await block(
                async () =>
                  await updateCorrespondence.handler(
                    assign(beside.id, colleagueId),
                  ),
              );
            });
          });
          expect(unwrapStatus(response)).toEqual({
            code: notOnMatter.code,
            value: notOnMatter.response,
          });
          expect(await read()).toEqual({ ...after, announced: new Set() });
        } finally {
          announcements.stop();
          await cleanup();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
