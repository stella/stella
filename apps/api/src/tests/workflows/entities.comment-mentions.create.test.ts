import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { mentionLabel } from "@stll/api-contract/comment-draft";

import { user } from "@/api/db/auth-schema";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  notifications,
  properties,
  workspaceMembers,
} from "@/api/db/schema";
import createCommentMentions from "@/api/handlers/entities/comment-mentions/create";
import { createSafeId } from "@/api/lib/branded-types";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { expectRefusals, rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createCommentMentions,
  "a comment in an open document keeps whom its author names, never someone who cannot open the matter, and tells nobody before the document is saved",
  async (verify, fixture) => {
    const { ids, people, request, testDb } = await rlsActors(fixture);
    await testDb
      .delete(workspaceMembers)
      .where(
        inArray(workspaceMembers.userId, [
          people.lawyer.userId,
          people.intern.userId,
        ]),
      );
    await testDb
      .insert(workspaceMembers)
      .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId });
    const entityId = createSafeId<"entity">();
    const versionId = createSafeId<"entityVersion">();
    const propertyId = createSafeId<"property">();
    const sessionId = createSafeId<"desktopEditSession">();
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Lease",
    });
    await testDb
      .insert(entityVersions)
      .values({ id: versionId, workspaceId: ids.wsA1, entityId });
    await testDb.insert(properties).values({
      id: propertyId,
      workspaceId: ids.wsA1,
      name: "File",
      status: "fresh",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    });
    await testDb.insert(desktopEditSessions).values({
      id: sessionId,
      workspaceId: ids.wsA1,
      entityId,
      propertyId,
      baseVersionId: versionId,
      createdBy: people.lawyer.userId,
      fileType: "docx",
      fileName: "Lease.docx",
      checkpointFileId: createSafeId<"userFile">(),
      sessionTokenHash: hashDesktopEditSessionToken(sessionId),
      tokenExpiresAt: new Date("2099-01-01T00:00:00Z"),
    });

    const [owner] = await testDb
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, people.owner.userId));

    const naming = (by: "lawyer" | "owner", userId: string) =>
      request(createCommentMentions, {
        by,
        matter: ids.wsA1,
        method: "POST",
        route: "/v1/entities/:workspaceId/comment-mentions",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(createCommentMentions.config.body, {
          commentId: 7,
          holder: { type: "session", sessionId },
          userIds: [userId],
        }),
      });
    const read = async () => ({
      kept:
        (
          await testDb
            .select({ intents: desktopEditSessions.commentMentionIntents })
            .from(desktopEditSessions)
            .where(eq(desktopEditSessions.id, sessionId))
        )
          .at(0)
          // Each request gets an id of its own.
          ?.intents?.map(({ id: _, ...intent }) => intent) ?? null,
      told: await testDb
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.entityId, entityId)),
    });
    await expectRefusals(createCommentMentions, read, [
      {
        // Another person's draft takes no names.
        input: naming("owner", people.lawyer.userId),
        refusal: {
          code: 409,
          response: {
            code: "comment_mention_document_closed",
            message: "The document is no longer open for this comment",
          },
        },
      },
    ]);
    await verify({
      read,
      before: { kept: null, told: [] },
      refused: naming("lawyer", people.intern.userId),
      refusal: {
        code: 400,
        response: {
          code: "comment_mention_no_access",
          message: "A mentioned person cannot open this matter",
        },
      },
      retry: naming("lawyer", people.owner.userId),
      success: { kept: true },
      after: {
        kept: [
          {
            authorId: people.lawyer.userId,
            commentId: 7,
            label: mentionLabel(owner?.name ?? ""),
            userId: people.owner.userId,
            writtenAs: null,
          },
        ],
        told: [],
      },
    });
  },
);
