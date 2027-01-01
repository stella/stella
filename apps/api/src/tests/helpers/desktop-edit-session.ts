import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import { lifecycleIs } from "@/api/db/literal-comparison";
import { rootDb } from "@/api/db/root";
import {
  auditLogs,
  desktopEditSessions,
  entityVersions,
  fields,
  workspaceMembers,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { checkpointDesktopEditSessionHandler } from "@/api/handlers/entities/checkpoint-desktop-edit-session";
import { finalizeDesktopEditSessionHandler } from "@/api/handlers/entities/finalize-desktop-edit-session";
import openDesktopEditSession from "@/api/handlers/entities/open-desktop-edit-session";
import releaseDesktopEditLock from "@/api/handlers/entities/release-desktop-edit-lock";
import requestDesktopEditTakeover from "@/api/handlers/entities/request-desktop-edit-takeover";
import { respondDesktopEditTakeoverHandler } from "@/api/handlers/entities/respond-desktop-edit-takeover";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { observeFinishTails } from "@/api/tests/helpers/finish-tails";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";

export const prepareEditSession = async ({
  base,
  mimeType = DOCX_MIME_TYPE,
}: {
  base: Uint8Array;
  mimeType?: typeof DOCX_MIME_TYPE | typeof PDF_MIME_TYPE;
}) => {
  const f = storedDocumentConsumerFixture();
  const store = startFakeS3();
  const colleagueId = mintAuthProviderId<"user">();
  const tails = observeFinishTails(mimeType === PDF_MIME_TYPE ? "pdf" : "docx");
  const removeFixture = async () => {
    try {
      await f.dispose();
      await rootDb.delete(user).where(eq(user.id, colleagueId));
    } finally {
      store.stop();
    }
  };
  const dispose = async () => {
    try {
      const finished = await rootDb
        .select({ id: desktopEditSessions.id })
        .from(desktopEditSessions)
        .where(
          and(
            eq(desktopEditSessions.workspaceId, f.workspaceId),
            lifecycleIs(desktopEditSessions.status, "finalized"),
          ),
        );
      await tails.settled(finished.length);
    } finally {
      tails.restore();
      await removeFixture();
    }
  };
  try {
    await f.seed();
    await rootDb.insert(user).values({
      id: colleagueId,
      name: "Markéta Dvorská",
      email: `${colleagueId}@example.test`,
    });
    await rootDb.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId: f.organizationId,
      userId: colleagueId,
      role: "owner",
      createdAt: new Date(createTestClock().now()),
    });
    await rootDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: f.workspaceId,
      userId: colleagueId,
    });
    const fileName =
      mimeType === PDF_MIME_TYPE ? "Retainer.pdf" : "Retainer.docx";
    const document = await f.addDocument({ fileName, mimeType });
    const field =
      (await rootDb.query.fields.findFirst({
        where: { id: { eq: document.fieldId } },
      })) ?? panic("The fixture document has no file field");
    if (field.content.type !== "file") {
      return panic("The fixture document field holds no file");
    }
    await rootDb
      .update(fields)
      .set({
        content: {
          ...field.content,
          sizeBytes: base.byteLength,
          sha256Hex: sha256Hex(base),
        },
      })
      .where(eq(fields.id, document.fieldId));
    store.put(envBase.S3_BUCKET, document.key, base, mimeType);

    const signedIn = (as: typeof f.userId) => ({
      safeDb: f.safeDb,
      scopedDb: f.scopedDb,
      audit: f.recordAuditEvent,
      workspaceId: f.workspaceId,
      session: { activeOrganizationId: f.organizationId },
      user: { id: as },
    });
    const target = {
      entityId: document.entityId,
      propertyId: field.propertyId,
    };
    type OpenOptions = {
      as: typeof f.userId;
      onExpiry: "expire" | "finalize";
      force?: boolean;
      shownFieldId?: typeof document.fieldId;
    };
    const requestOpen = async ({
      as,
      onExpiry,
      force,
      shownFieldId,
    }: OpenOptions) =>
      await openDesktopEditSession.handler(
        createTestHandlerContext<
          Parameters<typeof openDesktopEditSession.handler>[0]
        >({
          ...signedIn(as),
          body: { ...target, onExpiry, ...(force && { force }), shownFieldId },
        }),
      );
    const open = async (options: OpenOptions) => {
      const opened = await requestOpen(options);
      return isHttpStatusResponse(opened)
        ? panic("The edit session did not open")
        : opened;
    };
    const send = async (
      { sessionId, sessionToken }: Awaited<ReturnType<typeof open>>,
      bytes: Uint8Array,
      token = sessionToken,
      suggestions?: string,
    ) =>
      await checkpointDesktopEditSessionHandler({
        sessionId,
        body: {
          file: new File([new Uint8Array(bytes)], fileName, {
            type: mimeType,
          }),
          sessionToken: token,
          ...(suggestions !== undefined && { suggestions }),
        },
        request: new Request("http://localhost/desktop-edit/checkpoint", {
          method: "POST",
        }),
        server: null,
      });
    return {
      f,
      colleagueId,
      document,
      store,
      open,
      requestOpen,
      requestTakeover: async (as: typeof f.userId) =>
        await requestDesktopEditTakeover.handler(
          createTestHandlerContext<
            Parameters<typeof requestDesktopEditTakeover.handler>[0]
          >({
            ...signedIn(as),
            body: target,
          }),
        ),
      release: async (as: typeof f.userId) =>
        await releaseDesktopEditLock.handler(
          createTestHandlerContext<
            Parameters<typeof releaseDesktopEditLock.handler>[0]
          >({
            ...signedIn(as),
            body: target,
          }),
        ),
      answerTakeover: async (
        { sessionId }: Awaited<ReturnType<typeof open>>,
        sessionToken: string,
        approved: boolean,
      ) =>
        await respondDesktopEditTakeoverHandler({
          sessionId,
          body: { sessionToken, approved },
          request: new Request("http://localhost/desktop-edit/takeover", {
            method: "POST",
          }),
          server: null,
        }),
      send,
      /** A checkpoint that must be stored, and the token it answers with. */
      save: async (...args: Parameters<typeof send>) => {
        const saved = await send(...args);
        return isHttpStatusResponse(saved)
          ? panic(`The checkpoint was refused with ${saved.code}`)
          : saved;
      },
      finish: async (
        { sessionId, sessionToken }: Awaited<ReturnType<typeof open>>,
        token = sessionToken,
        onConflict?: "discard",
      ) =>
        await finalizeDesktopEditSessionHandler({
          sessionId,
          body: { sessionToken: token, onConflict },
          request: new Request("http://localhost/desktop-edit/finalize", {
            method: "POST",
          }),
          server: null,
        }),
      read: async () => {
        const session =
          (await rootDb.query.desktopEditSessions.findFirst({
            where: { entityId: { eq: document.entityId } },
          })) ?? panic("The edit session is missing");
        const key = createFileKey({
          fileId: session.checkpointFileId,
          mimeType,
          organizationId: f.organizationId,
          workspaceId: f.workspaceId,
        });
        return {
          session,
          storedDraft: store.objects.get(`${envBase.S3_BUCKET}/${key}`)?.bytes,
          draftWrites: store.requests.filter(
            (sent) => sent.method === "PUT" && sent.key === key,
          ).length,
          audits: await rootDb
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.workspaceId, f.workspaceId))
            .orderBy(auditLogs.id),
          versions: await rootDb
            .select({ id: entityVersions.id })
            .from(entityVersions)
            .where(eq(entityVersions.entityId, document.entityId)),
        };
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
};
