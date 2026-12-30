/**
 * Deleting a matter ends every draft and unsaved copy in it, so the person is
 * asked first. The deletion runs with the owner's rights, the question with
 * the person's own.
 */
import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  desktopEditSessions,
  unsavedDocumentCopies,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";

import { deleteWorkspaceHandler } from "./delete";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

const COLLEAGUE = "Markéta Dvorská";

const prepare = async () => {
  const store = startFakeS3();
  const f = storedDocumentConsumerFixture();
  await f.seed();
  const colleagueId = mintAuthProviderId<"user">();
  await rootDb.insert(user).values({
    id: colleagueId,
    name: COLLEAGUE,
    email: `${colleagueId}@example.test`,
  });
  await rootDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: f.organizationId,
    userId: colleagueId,
    role: "member",
    createdAt: new Date(clock.now()),
  });
  await rootDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: f.workspaceId,
    userId: colleagueId,
  });
  const { entityId, entityVersionId } = await f.addDocument({
    fileName: "Retainer.docx",
    mimeType: DOCX_MIME_TYPE,
  });
  const propertyId =
    (
      await rootDb.query.properties.findFirst({
        where: { workspaceId: { eq: f.workspaceId } },
      })
    )?.id ?? panic("The matter has no file column");

  const draftOf = (createdBy: SafeId<"user">) => {
    const id = createSafeId<"desktopEditSession">();
    return {
      id,
      workspaceId: f.workspaceId,
      propertyId,
      createdBy,
      fileType: "docx" as const,
      fileName: "Retainer.docx",
      checkpointFileId: createSafeId<"userFile">(),
      checkpointSha256Hex: "b".repeat(64),
      checkpointSizeBytes: 8,
      checkpointUpdatedAt: new Date(clock.now()),
      sessionTokenHash: hashDesktopEditSessionToken(id),
      tokenExpiresAt: new Date(clock.now() + 3_600_000),
    };
  };

  return {
    f,
    colleagueId,
    openDraft: async () => {
      await rootDb.insert(desktopEditSessions).values({
        ...draftOf(colleagueId),
        entityId,
        baseVersionId: entityVersionId,
        onExpiry: "finalize",
      });
    },
    /** A draft that stayed for its author when its document was deleted. */
    keptDraft: async () => {
      await rootDb.insert(desktopEditSessions).values({
        ...draftOf(colleagueId),
        entityId: null,
        baseVersionId: null,
        status: "revoked",
        closeReason: "document_deleted",
        closedAt: new Date(clock.now()),
      });
    },
    unsavedCopy: async () => {
      await rootDb.insert(unsavedDocumentCopies).values({
        id: createSafeId<"unsavedDocumentCopy">(),
        workspaceId: f.workspaceId,
        entityId,
        sessionId: createSafeId<"desktopEditSession">(),
        propertyId,
        createdBy: colleagueId,
        fileName: "Retainer.docx",
        revision: 1,
        format: "docx",
        fileId: createSafeId<"userFile">(),
        sizeBytes: 8,
        sha256Hex: "c".repeat(64),
      });
    },
    leaveOrganization: async () => {
      await rootDb.delete(member).where(eq(member.userId, colleagueId));
    },
    /** What the person gets: the refusal, or null once the matter is gone. */
    remove: async (confirmedUnsavedText?: string) => {
      const outcome = await Result.gen(() =>
        deleteWorkspaceHandler({
          actorUserId: f.userId,
          organizationId: f.organizationId,
          recordAuditEvent: f.recordAuditEvent,
          workspaceId: f.workspaceId,
          confirmedUnsavedText,
        }),
      );
      if (Result.isOk(outcome)) {
        return null;
      }
      return HandlerError.is(outcome.error)
        ? outcome.error
        : panic("The deletion failed without an answer");
    },
    isThere: async () =>
      (await rootDb.$count(workspaces, eq(workspaces.id, f.workspaceId))) === 1,
    dispose: async () => {
      try {
        await f.dispose();
        await rootDb.delete(user).where(eq(user.id, colleagueId));
      } finally {
        store.stop();
      }
    },
  };
};

const TEXTS = ["openDraft", "keptDraft", "unsavedCopy"] as const;

describe.skipIf(!enabled)("deleting a matter asks first (PostgreSQL)", () => {
  let matter: Awaited<ReturnType<typeof prepare>>;

  beforeEach(async () => {
    matter = await prepare();
  });
  afterEach(async () => {
    await matter.dispose();
  });

  test("a matter without unpublished text goes at once", async () => {
    expect(await matter.remove()).toBeNull();
    expect(await matter.isThere()).toBe(false);
  });

  test.each(TEXTS)(
    "%s: nothing goes before the person said yes",
    async (text) => {
      await matter[text]();

      const refused = await matter.remove();

      expect(refused).toMatchObject({
        status: 409,
        code: "unsaved_text_would_end",
        endingText: {
          kept: { own: false, names: [], others: 0 },
          lost: { own: false, names: [COLLEAGUE], others: 0 },
        },
      });
      expect(await matter.isThere()).toBe(true);

      expect(await matter.remove(refused?.endingText?.confirmation)).toBeNull();
      expect(await matter.isThere()).toBe(false);
    },
  );

  test("text that arrives after the question asks again", async () => {
    await matter.openDraft();
    const first = await matter.remove();
    await matter.unsavedCopy();

    const second = await matter.remove(first?.endingText?.confirmation);

    expect(second?.code).toBe("unsaved_text_would_end");
    expect(second?.endingText?.confirmation).not.toBe(
      first?.endingText?.confirmation,
    );
    expect(await matter.isThere()).toBe(true);
  });

  test("a name the person cannot read is counted, never told", async () => {
    await matter.unsavedCopy();
    await matter.leaveOrganization();

    const refused = await matter.remove();

    expect(refused?.endingText?.lost).toEqual({
      own: false,
      names: [],
      others: 1,
    });
    expect(`${refused?.message} ${refused?.hint}`).not.toContain(COLLEAGUE);
    expect(await matter.isThere()).toBe(true);
  });
});
