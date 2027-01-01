import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import { rlsDb, rootDb } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  entityDeletionCleanupRequests,
  legalHolds,
  organizationFileUsage,
  unsavedDocumentCopies,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import { checkpointDesktopEditSessionHandler } from "@/api/handlers/entities/checkpoint-desktop-edit-session";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import type readEndingText from "@/api/handlers/entities/ending-text/get";
import readEntity from "@/api/handlers/entities/get";
import openDesktopEditSession from "@/api/handlers/entities/open-desktop-edit-session";
import { deleteWorkspaceHandler } from "@/api/handlers/workspaces/delete";
import { isHttpStatusResponse } from "@/api/http/status";
import { deleteDesktopEditSessionsAndHandoffs } from "@/api/lib/account-deletion-steps";
import { runInProcessScope } from "@/api/lib/async-context/context-stores";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { anonymizeDeletedAccountRow } from "@/api/lib/db/account-row";
import {
  lockOrganizationObjectIntentsForLifecycle,
  lockWorkspaceLifecycle,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { validateEntityRemovalState } from "@/api/lib/entities/entity-removal-state";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { completeWorkspaceDeletion } from "@/api/lib/organization-storage-teardown";
import {
  lockLegalHoldOrganization,
  retainedMatterIdsForAccount,
} from "@/api/lib/workspaces/legal-holds/holds";
import {
  lockMattersForSealing,
  sealMattersForDeletion,
} from "@/api/lib/workspaces/status-transition";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";
import {
  readScalingViolations,
  writeScalingViolations,
} from "@/api/tests/read-scaling/measurement";
import {
  endingTextScalingScenario,
  unsavedCopyDeleteScalingScenario,
  unsavedCopyDownloadScalingScenario,
  unsavedCopyKeepScalingScenario,
  unsavedCopyListScalingScenario,
} from "@/api/tests/read-scaling/unsaved-copies";

import deleteCopy from "./delete";
import downloadCopy from "./download";
import keepCopy from "./keep";
import listCopies from "./list";

const clock = createTestClock();
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Author = SafeId<"user">;
type CopyId = SafeId<"unsavedDocumentCopy">;

const docx = async (text: string) =>
  new Uint8Array(Result.unwrap(await markdownToStellaDocx(text)));

const prepare = async () => {
  const f = storedDocumentConsumerFixture();
  const store = startFakeS3();
  const colleagueId = mintAuthProviderId<"user">();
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
    role: "member",
    createdAt: new Date(clock.now()),
  });
  const joinMatter = async () => {
    await rootDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: f.workspaceId,
      userId: colleagueId,
    });
  };
  await joinMatter();
  const document = await f.addDocument({
    fileName: "Retainer.docx",
    mimeType: DOCX_MIME_TYPE,
  });
  const { entityId } = document;
  const propertyId =
    (
      await rootDb.query.properties.findFirst({
        where: { workspaceId: { eq: f.workspaceId } },
      })
    )?.id ?? panic("The matter has no file column");
  const base = await docx("Original terms.");
  store.put(envBase.S3_BUCKET, document.key, base, DOCX_MIME_TYPE);

  const scopedFor = (as: Author) =>
    createScopedDb(rlsDb, [f.workspaceId], f.organizationId, as);
  const context = (as: Author) => {
    const scopedDb = scopedFor(as);
    return {
      scopedDb,
      safeDb: safeDbFromScoped(scopedDb),
      audit: f.recordAuditEvent,
      workspaceId: f.workspaceId,
      session: { activeOrganizationId: f.organizationId },
      user: { id: as },
      request: new Request("https://example.test/unsaved-copies"),
    };
  };
  const copyInput = (as: Author, copyId: CopyId) => ({
    ...context(as),
    params: { workspaceId: f.workspaceId, entityId, copyId },
  });
  const listInput = (as: Author, before?: CopyId) =>
    createTestHandlerContext<Parameters<typeof listCopies.handler>[0]>({
      ...context(as),
      query: before ? { before } : {},
      params: { workspaceId: f.workspaceId, entityId },
    });
  const endingInput = (as: Author) =>
    createTestHandlerContext<Parameters<typeof readEndingText.handler>[0]>({
      ...context(as),
      body: { type: "items", entityIds: [entityId] },
      params: { workspaceId: f.workspaceId },
    });
  const openInput = (as: Author, target = entityId) =>
    createTestHandlerContext<
      Parameters<typeof openDesktopEditSession.handler>[0]
    >({
      ...context(as),
      body: {
        entityId: target,
        propertyId,
        onExpiry: "finalize",
        force: true,
      },
    });
  const downloadInput = (as: Author, copyId: CopyId, revision = 1) =>
    createTestHandlerContext<Parameters<typeof downloadCopy.handler>[0]>({
      ...copyInput(as, copyId),
      query: { revision },
    });
  const run = createSafeId<"desktopEditSession">();
  const keepInput = (
    as: Author,
    copyId: CopyId,
    revision: number,
    bytes: Uint8Array,
    format: "docx" | "editor-state" = "docx",
    sessionId = run,
  ) =>
    createTestHandlerContext<Parameters<typeof keepCopy.handler>[0]>({
      ...copyInput(as, copyId),
      body: {
        sessionId,
        propertyId,
        file: new File([new Uint8Array(bytes)], "Retainer.docx"),
        format,
        revision,
      },
    });
  const keep = async (...args: Parameters<typeof keepInput>) => {
    const answer = await keepCopy.handler(keepInput(...args));
    return isHttpStatusResponse(answer) ? answer.code : 200;
  };
  const deleteInput = (as: Author, copyId: CopyId, revision: number) =>
    createTestHandlerContext<Parameters<typeof deleteCopy.handler>[0]>({
      ...copyInput(as, copyId),
      body: { revision },
    });
  const rows = async () =>
    await rootDb
      .select()
      .from(unsavedDocumentCopies)
      .where(eq(unsavedDocumentCopies.workspaceId, f.workspaceId));
  const keyOf = (row: Awaited<ReturnType<typeof rows>>[number]) =>
    unsavedCopyObjectKey({
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      fileId: row.fileId,
      format: row.format,
    });
  return {
    f,
    store,
    base,
    documentKey: document.key,
    entityId,
    author: f.userId,
    colleagueId,
    keep,
    keepInput,
    deleteInput,
    rows,
    keyOf,
    joinMatter,
    endingInput,
    listInput,
    openInput,
    hasCopies: async (as: Author) => {
      const answer = await readEntity.handler(
        createTestHandlerContext<Parameters<typeof readEntity.handler>[0]>({
          ...context(as),
          params: { workspaceId: f.workspaceId, entityId },
        }),
      );
      return isHttpStatusResponse(answer)
        ? answer.code
        : answer.hasUnsavedCopies;
    },
    downloadInput,
    scopedFor,
    stored: (key: string) => store.objects.has(`${envBase.S3_BUCKET}/${key}`),
    leaveMatter: async (who: Author) => {
      await rootDb
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, f.workspaceId),
            eq(workspaceMembers.userId, who),
          ),
        );
    },
    seen: async (as: Author) => {
      const answer = await listCopies.handler(listInput(as));
      return isHttpStatusResponse(answer)
        ? panic(`The list was refused with ${answer.code}`)
        : answer.copies.map(({ id, revision }) => ({ id, revision }));
    },
    download: async (as: Author, copyId: CopyId, revision = 1) => {
      const answer = await downloadCopy.handler(
        downloadInput(as, copyId, revision),
      );
      return answer instanceof Response
        ? new Uint8Array(await answer.arrayBuffer())
        : answer.code;
    },
    drop: async (as: Author, copyId: CopyId, revision: number) => {
      const answer = await deleteCopy.handler(
        deleteInput(as, copyId, revision),
      );
      return isHttpStatusResponse(answer) ? answer.code : 200;
    },
    /** Opens the document for editing and answers with a way to save it. */
    edit: async (as: Author) => {
      const opened = await openDesktopEditSession.handler(openInput(as));
      if (isHttpStatusResponse(opened)) {
        return panic(`The edit session did not open: ${opened.code}`);
      }
      let { sessionToken } = opened;
      let latest = sessionToken;
      return {
        sessionId: opened.sessionId,
        save: async (
          bytes: Uint8Array,
          held?: { id: CopyId; revision: number },
          { replay = false }: { replay?: boolean } = {},
        ) => {
          const saved = await checkpointDesktopEditSessionHandler({
            sessionId: opened.sessionId,
            body: {
              file: new File([new Uint8Array(bytes)], "Retainer.docx", {
                type: DOCX_MIME_TYPE,
              }),
              sessionToken: replay ? sessionToken : latest,
              ...(held !== undefined && {
                unsavedCopyId: held.id,
                unsavedCopyRevision: held.revision,
              }),
            },
            request: new Request("http://localhost/desktop-edit/checkpoint", {
              method: "POST",
            }),
            server: null,
          });
          if (isHttpStatusResponse(saved)) {
            return saved.code;
          }
          if (!replay) {
            sessionToken = latest;
            latest = saved.rotatedSessionToken;
          }
          return 200;
        },
      };
    },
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

describe.skipIf(!enabled)("unsaved copies (PostgreSQL)", () => {
  let fixture: Awaited<ReturnType<typeof prepare>>;
  let first: Awaited<ReturnType<typeof docx>>;
  let second: Awaited<ReturnType<typeof docx>>;
  const copyId = () => createSafeId<"unsavedDocumentCopy">();

  beforeEach(async () => {
    [first, second] = await Promise.all([docx("First."), docx("Second.")]);
    fixture = await prepare();
  });
  afterEach(async () => {
    await fixture.dispose();
  });

  test("the document reports only the current reader's copies", async () => {
    const { author, colleagueId, keep, hasCopies, drop } = fixture;
    const id = copyId();
    expect(await hasCopies(author)).toBe(false);
    expect(await fixture.seen(author)).toEqual([]);
    expect(await keep(author, id, 1, first)).toBe(200);
    expect(await hasCopies(author)).toBe(true);
    expect(await hasCopies(colleagueId)).toBe(false);
    expect(await drop(author, id, 1)).toBe(200);
    expect(await hasCopies(author)).toBe(false);
  });

  test("a colleague sees only their own copy of the same document", async () => {
    const { author, colleagueId, keep, seen, download, drop } = fixture;
    const mine = copyId();
    const theirs = copyId();
    expect(await keep(author, mine, 1, first)).toBe(200);
    expect(await keep(colleagueId, theirs, 1, second)).toBe(200);

    expect(await seen(author)).toEqual([{ id: mine, revision: 1 }]);
    expect(await seen(colleagueId)).toEqual([{ id: theirs, revision: 1 }]);
    expect(await download(colleagueId, theirs)).toEqual(second);
    expect(await download(colleagueId, mine)).toBe(404);
    expect(await drop(colleagueId, mine, 1)).toBe(404);
    // The id of a colleague's copy cannot be taken over either.
    expect(await keep(colleagueId, mine, 2, second)).toBe(409);
    expect(await download(author, mine)).toEqual(first);
  });

  test("losing the matter closes a copy until the assignment returns", async () => {
    const { colleagueId, keep, seen, download, drop } = fixture;
    const theirs = copyId();
    expect(await keep(colleagueId, theirs, 1, second)).toBe(200);
    expect(await seen(colleagueId)).toEqual([{ id: theirs, revision: 1 }]);
    await fixture.leaveMatter(colleagueId);
    expect(await seen(colleagueId)).toEqual([]);
    expect(await download(colleagueId, theirs)).toBe(404);
    expect(await keep(colleagueId, theirs, 2, second)).toBe(404);
    expect(await drop(colleagueId, theirs, 1)).toBe(404);
    // Closed, not lost: it is there again with the access.
    await fixture.joinMatter();
    expect(await download(colleagueId, theirs)).toEqual(second);
  });

  test("leaving the organization closes copies even with a prior matter assignment", async () => {
    const { colleagueId, keep, seen, download, rows } = fixture;
    const id = copyId();
    expect(await keep(colleagueId, id, 1, first)).toBe(200);
    expect(await seen(colleagueId)).toEqual([{ id, revision: 1 }]);
    await rootDb.delete(member).where(eq(member.userId, colleagueId));
    expect(await seen(colleagueId)).toEqual([]);
    expect(await download(colleagueId, id)).toBe(404);
    expect((await rows()).map((row) => row.id)).toEqual([id]);
  });

  test("switching organizations closes the list even for the same author and pinned matter", async () => {
    const { author, keep, listInput, seen } = fixture;
    const other = storedDocumentConsumerFixture();
    await other.seed();
    try {
      await rootDb.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId: other.organizationId,
        userId: author,
        role: "owner",
        createdAt: new Date(clock.now()),
      });
      const id = copyId();
      expect(await keep(author, id, 1, first)).toBe(200);
      const input = listInput(author);
      const answer = await listCopies.handler({
        ...input,
        session: {
          ...input.session,
          activeOrganizationId: other.organizationId,
        },
      });
      expect(answer).toEqual({ copies: [], nextCursor: null });
      expect(await seen(author)).toEqual([{ id, revision: 1 }]);
    } finally {
      await other.dispose();
    }
  });

  test("the database refuses a change of a colleague's row", async () => {
    const { author, colleagueId, f, keep, rows, scopedFor } = fixture;
    expect(await keep(author, copyId(), 1, first)).toBe(200);
    const before = await rows();
    const changed = await scopedFor(colleagueId)(async (tx) => ({
      updated: await tx
        .update(unsavedDocumentCopies)
        .set({ createdBy: colleagueId })
        .where(eq(unsavedDocumentCopies.workspaceId, f.workspaceId))
        .returning({ id: unsavedDocumentCopies.id }),
      deleted: await tx
        .delete(unsavedDocumentCopies)
        .where(eq(unsavedDocumentCopies.workspaceId, f.workspaceId))
        .returning({ id: unsavedDocumentCopies.id }),
    }));
    expect(changed).toEqual({ updated: [], deleted: [] });
    expect(await rows()).toEqual(before);
  });

  test("only the main file column offers a version", async () => {
    const { author, keep, keepInput, listInput } = fixture;
    const main = copyId();
    const other = copyId();
    expect(await keep(author, main, 1, first)).toBe(200);
    const input = keepInput(author, other, 1, second);
    const propertyId = createSafeId<"property">();
    const saved = await keepCopy.handler({
      ...input,
      body: { ...input.body, propertyId },
    });
    expect(isHttpStatusResponse(saved)).toBe(false);
    const answer = await listCopies.handler(listInput(author));
    if (isHttpStatusResponse(answer)) {
      panic("The list was refused");
    }
    expect(answer.copies.find(({ id }) => id === main)?.isMainFile).toBe(true);
    expect(answer.copies.find(({ id }) => id === other)).toMatchObject({
      propertyId,
      isMainFile: false,
    });
  });

  test("a newer state of the same run replaces it, an older one does not", async () => {
    const { author, keep, download, rows, keyOf, seen, stored } = fixture;
    const id = copyId();
    expect(await keep(author, id, 2, first)).toBe(200);
    const replaced = (await rows()).map(keyOf);
    expect(await keep(author, id, 1, second)).toBe(200);
    expect(await download(author, id, 2)).toEqual(first);
    expect(await keep(author, id, 3, second)).toBe(200);
    expect(await seen(author)).toEqual([{ id, revision: 3 }]);
    expect(await download(author, id, 2)).toBe(404);
    expect(await download(author, id, 3)).toEqual(second);
    // The old object is recorded for removal, the current one is not.
    const doomed = await rootDb
      .select({ key: bufferObjectCleanupIntents.objectKey })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.workspaceId, fixture.f.workspaceId));
    const current = (await rows()).map(keyOf);
    expect(doomed.map(({ key }) => key)).toEqual(
      expect.arrayContaining(replaced),
    );
    expect(doomed.map(({ key }) => key)).not.toContain(current[0]);
    expect(current.every(stored)).toBe(true);
  });

  test("states of one run sent at once leave the newest and its file", async () => {
    const { author, keep, download, rows, keyOf, stored } = fixture;
    const id = copyId();
    const states = await Promise.all(
      [1, 2, 3, 4, 5].map(async (n) => await docx(`State ${n}.`)),
    );
    const answers = await Promise.all(
      states.map(async (bytes, at) => await keep(author, id, at + 1, bytes)),
    );
    expect(answers).toEqual([200, 200, 200, 200, 200]);
    expect(await download(author, id, 5)).toEqual(
      states.at(-1) ?? panic("No state was sent"),
    );
    expect((await rows()).map(keyOf).every(stored)).toBe(true);
  });

  test("only a save of the same run that holds this state ends it", async () => {
    const { author, base, colleagueId, edit, keep, seen } = fixture;
    const mine = copyId();
    const other = copyId();
    expect(await keep(author, mine, 3, first)).toBe(200);
    expect(await keep(author, other, 1, second)).toBe(200);
    const kept = [
      { id: mine, revision: 3 },
      { id: other, revision: 1 },
    ];
    const sorted = async () =>
      (await seen(author)).toSorted((a, b) => b.revision - a.revision);

    // A colleague saves, also when they name the copy as their own.
    const theirs = await edit(colleagueId);
    expect(await theirs.save(first)).toBe(200);
    expect(await theirs.save(second, { id: mine, revision: 9 })).toBe(200);
    expect(await sorted()).toEqual(kept);

    // Another tab or device of the author, which never had this text.
    const anotherTab = await edit(author);
    expect(await anotherTab.save(base, { id: mine, revision: 3 })).toBe(200);
    expect(await sorted()).toEqual(kept);

    // The same run, with a draft from before the kept state.
    const session = await edit(author);
    expect(await keep(author, mine, 4, first, "docx", session.sessionId)).toBe(
      409,
    );
    const own = copyId();
    expect(await keep(author, own, 5, first, "docx", session.sessionId)).toBe(
      200,
    );
    kept.unshift({ id: own, revision: 5 });
    expect(await session.save(first, { id: own, revision: 2 })).toBe(200);
    expect(await sorted()).toEqual(kept);

    expect(
      await session.save(await docx("First. New terms."), {
        id: own,
        revision: 5,
      }),
    ).toBe(200);
    expect(await sorted()).toEqual(kept.slice(1));
  });

  test("a replay or unchanged draft cannot end a later copy", async () => {
    const { author, edit, keep, seen } = fixture;
    const id = copyId();
    const session = await edit(author);
    expect(await session.save(first)).toBe(200);
    expect(await keep(author, id, 1, second, "docx", session.sessionId)).toBe(
      200,
    );
    expect(
      await session.save(first, { id, revision: 1 }, { replay: true }),
    ).toBe(200);
    expect(await seen(author)).toEqual([{ id, revision: 1 }]);
    expect(await session.save(first, { id, revision: 1 })).toBe(200);
    expect(await seen(author)).toEqual([{ id, revision: 1 }]);
  });

  test("a refused save leaves it", async () => {
    const { author, edit, keep, seen } = fixture;
    const id = copyId();
    const session = await edit(author);
    expect(await keep(author, id, 1, first)).toBe(200);
    expect(
      await session.save(new Uint8Array([1, 2, 3]), { id, revision: 1 }),
    ).toBeGreaterThanOrEqual(400);
    expect(await seen(author)).toEqual([{ id, revision: 1 }]);
  });

  test("its author deletes the state they saw, never a newer one", async () => {
    const { author, drop, keep, seen } = fixture;
    const id = copyId();
    expect(await keep(author, id, 2, first)).toBe(200);
    expect(await drop(author, id, 1)).toBe(409);
    expect(await seen(author)).toEqual([{ id, revision: 2 }]);
    expect(await drop(author, id, 2)).toBe(200);
    expect(await seen(author)).toEqual([]);
  });

  test("a file that was not stored leaves no row and the earlier copy", async () => {
    const { author, download, keep, rows, store } = fixture;
    const id = copyId();
    expect(await keep(author, id, 1, first)).toBe(200);
    store.failNext({ method: "PUT", status: 403, code: "AccessDenied" });
    expect(await keep(author, id, 2, second)).toBeGreaterThanOrEqual(500);
    expect((await rows()).map(({ revision }) => revision)).toEqual([1]);
    expect(await download(author, id)).toEqual(first);
  });

  test("a role change during upload preserves the earlier copy", async () => {
    const { colleagueId, keep, rows, store } = fixture;
    const id = copyId();
    expect(await keep(colleagueId, id, 1, first)).toBe(200);
    const held = store.holdNext({ method: "PUT", keyIncludes: "/" });
    const writing = keep(colleagueId, id, 2, second);
    await held.reached;
    try {
      await rootDb
        .update(member)
        .set({ role: "external" })
        .where(eq(member.userId, colleagueId));
    } finally {
      held.release();
    }
    expect(await writing).toBe(404);
    expect((await rows()).map(({ revision }) => revision)).toEqual([1]);
  });

  test("a matter closed during the upload is a clear no", async () => {
    const { colleagueId, f, keep, rows, store } = fixture;
    const held = store.holdNext({ method: "PUT", keyIncludes: "/" });
    const keeping = keep(colleagueId, copyId(), 1, first);
    await held.reached;
    try {
      await rootDb
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.archived })
        .where(eq(workspaces.id, f.workspaceId));
    } finally {
      held.release();
    }
    expect(await keeping).toBe(409);
    expect(await rows()).toEqual([]);
  });

  test("a file whose row never came is recorded for removal", async () => {
    const { colleagueId, keep, leaveMatter, rows, store } = fixture;
    // The access ends while the file is on its way.
    const held = store.holdNext({ method: "PUT", keyIncludes: "/" });
    const keeping = keep(colleagueId, copyId(), 1, first);
    await held.reached;
    await leaveMatter(colleagueId);
    held.release();
    expect(await keeping).toBe(404);
    expect(await rows()).toEqual([]);
    const written = [...store.objects.keys()].filter(
      (key) => key !== `${envBase.S3_BUCKET}/${fixture.documentKey}`,
    );
    const doomed = await rootDb
      .select({ key: bufferObjectCleanupIntents.objectKey })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.workspaceId, fixture.f.workspaceId));
    for (const key of written) {
      expect(
        doomed.some((intent) => `${envBase.S3_BUCKET}/${intent.key}` === key),
      ).toBe(true);
    }
  });

  test("an organization over its storage plan still keeps the text", async () => {
    const { author, download, f, keep } = fixture;
    await rootDb
      .insert(organizationFileUsage)
      .values({ organizationId: f.organizationId, committedBytes: 2n ** 50n })
      .onConflictDoUpdate({
        target: organizationFileUsage.organizationId,
        set: { committedBytes: 2n ** 50n },
      });
    const id = copyId();
    expect(await keep(author, id, 1, first)).toBe(200);
    expect(await download(author, id)).toEqual(first);
  });

  test("the document as the editor keeps it is stored and answered as it was", async () => {
    const { author, download, keep } = fixture;
    const id = copyId();
    const state = new TextEncoder().encode('{"version":1,"lines":["Text"]}');
    expect(await keep(author, id, 1, state, "editor-state")).toBe(200);
    expect(await download(author, id)).toEqual(state);
    const broken = new TextEncoder().encode("[1");
    expect(await keep(author, id, 2, broken, "editor-state")).toBe(422);
    expect(await keep(author, id, 2, state)).toBe(422);
    expect(await download(author, id)).toEqual(state);
  });

  test("a hold keeps earlier revisions through replacement and release", async () => {
    const { author, f, entityId, keep, download, drop, seen, rows, keyOf } =
      fixture;
    const id = copyId();
    expect(await keep(author, id, 1, first)).toBe(200);
    const previous = (await rows()).map(keyOf);
    const holdId = createSafeId<"legalHold">();
    await rootDb.insert(legalHolds).values({
      id: holdId,
      organizationId: f.organizationId,
      scopeType: "entity",
      entityId,
      placedBy: author,
      reason: "Preserve document revisions",
    });
    try {
      expect(await keep(author, id, 2, second)).toBe(200);
      expect(await keep(author, id, 1, first)).toBe(200);
      const kept = await seen(author);
      expect(kept).toHaveLength(2);
      expect(kept.at(0)).toEqual({ id, revision: 2 });
      expect(await download(author, id, 2)).toEqual(second);
      const older = kept.at(1) ?? panic("Missing earlier copy");
      expect(older.id).not.toBe(id);
      expect(await download(author, older.id)).toEqual(first);
      expect(await drop(author, older.id, 1)).toBe(409);
      expect((await rows()).map(keyOf)).toEqual(
        expect.arrayContaining(previous),
      );
    } finally {
      await rootDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
    const released = await seen(author);
    expect(released).toHaveLength(2);
    const older = released.at(1) ?? panic("Release removed the earlier copy");
    expect(await drop(author, older.id, 1)).toBe(200);
    expect(await seen(author)).toEqual([{ id, revision: 2 }]);
  });

  test("a held copy survives deletion, a good save and removal of its document or matter", async () => {
    const { author, download, drop, edit, entityId, f, keep, scopedFor, seen } =
      fixture;
    const id = copyId();
    const session = await edit(author);
    expect(await keep(author, id, 1, first, "docx", session.sessionId)).toBe(
      200,
    );
    const holdId = createSafeId<"legalHold">();
    await rootDb.insert(legalHolds).values({
      id: holdId,
      organizationId: f.organizationId,
      scopeType: "entity",
      entityId,
      placedBy: author,
      reason: "Preserve matter evidence",
    });
    try {
      expect(await drop(author, id, 1)).toBe(409);
      expect(await session.save(first, { id, revision: 1 })).toBe(200);
      expect(await seen(author)).toEqual([{ id, revision: 1 }]);
      const document = await Result.gen(() =>
        deleteEntitiesHandler({
          safeDb: safeDbFromScoped(scopedFor(author)),
          organizationId: f.organizationId,
          workspaceId: f.workspaceId,
          deletedByUserId: author,
          recordAuditEvent: f.recordAuditEvent,
          body: { entityIds: [entityId] },
        }),
      );
      const matter = await Result.tryPromise(
        async () =>
          await withAggregateTransaction(
            rootDb,
            async (tx) =>
              await completeWorkspaceDeletion({
                tx,
                organizationId: f.organizationId,
                workspaceId: f.workspaceId,
              }),
          ),
      );
      for (const removal of [document, matter]) {
        expect(removal.isErr()).toBe(true);
        if (removal.isErr()) {
          expect(resolveHandlerError(removal.error)).toMatchObject({
            status: 409,
            code: LEGAL_HOLD_ACTIVE,
          });
        }
      }
      expect(await download(author, id)).toEqual(first);
    } finally {
      await rootDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
    expect(await drop(author, id, 1)).toBe(200);
  });

  test("the document cannot leave its matter before the author decided", async () => {
    const { author, colleagueId, drop, entityId, f, keep, scopedFor } = fixture;
    const id = copyId();
    expect(await keep(author, id, 1, first)).toBe(200);
    const move = async () =>
      await scopedFor(colleagueId)(
        async (tx) =>
          await validateEntityRemovalState({
            tx,
            workspaceId: f.workspaceId,
            entityIds: [entityId],
            operation: "move",
            now: new Date(clock.now()),
          }),
      );
    const refused = await move();
    expect(Result.isError(refused) && refused.error.code).toBe(
      "entity_transfer_source_unsaved_copy",
    );
    expect(await drop(author, id, 1)).toBe(200);
    expect(Result.isOk(await move())).toBe(true);
  });

  test("deleting the document names the copies of everyone for removal", async () => {
    const { author, colleagueId, entityId, f, keep, keyOf, rows, scopedFor } =
      fixture;
    expect(await keep(author, copyId(), 1, first)).toBe(200);
    expect(await keep(colleagueId, copyId(), 1, second)).toBe(200);
    expect(await fixture.seen(author)).toHaveLength(1);
    const keys = (await rows()).map(keyOf);
    expect(keys).toHaveLength(2);
    const remove = async (confirmedUnsavedText?: string) =>
      await Result.gen(() =>
        deleteEntitiesHandler({
          safeDb: safeDbFromScoped(scopedFor(colleagueId)),
          organizationId: f.organizationId,
          workspaceId: f.workspaceId,
          deletedByUserId: colleagueId,
          recordAuditEvent: f.recordAuditEvent,
          body: { entityIds: [entityId], confirmedUnsavedText },
          enqueueCleanup: async () => await Promise.resolve(),
          flushSearchRepairs: async () =>
            await Promise.resolve({ failed: 0, repaired: 0 }),
        }),
      );
    const asked = await remove();
    const error = asked.isErr() ? asked.error : null;
    const refusal = HandlerError.is(error)
      ? error
      : panic("The unsaved copies were not asked about");
    expect(refusal.code).toBe("unsaved_text_would_end");
    expect((await rows()).map(keyOf)).toEqual(keys);
    const deleted = await remove(refusal.endingText?.confirmation);
    expect(Result.isOk(deleted)).toBe(true);
    for (const reader of [author, colleagueId]) {
      const answer = await listCopies.handler(fixture.listInput(reader));
      expect(isHttpStatusResponse(answer) && answer.code).toBe(404);
    }
    expect(await rows()).toEqual([]);
    const requests = await rootDb
      .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
      .from(entityDeletionCleanupRequests)
      .where(eq(entityDeletionCleanupRequests.workspaceId, f.workspaceId));
    expect(requests.flatMap(({ s3Keys }) => s3Keys)).toEqual(
      expect.arrayContaining(keys),
    );
  });

  test("no copy slips in between the question and the deletion", async () => {
    const { author, colleagueId, entityId, f, keep, rows, scopedFor, store } =
      fixture;
    const objects = new Set(store.objects.keys());
    const late: Promise<number>[] = [];
    const deletions: Transaction[] = [];
    const deleted = await Result.gen(() =>
      deleteEntitiesHandler({
        safeDb: safeDbFromScoped(
          async (run) =>
            await scopedFor(author)(async (tx) => {
              deletions.push(tx);
              return await run(tx);
            }),
        ),
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
        deletedByUserId: author,
        // The deletion has asked, found nothing, and still holds its locks.
        recordAuditEvent: async () => {
          const holder =
            deletions.at(-1) ?? panic("The deletion has no transaction");
          if (late.length > 0) {
            return;
          }
          late.push(
            runInProcessScope(
              async () => await keep(colleagueId, copyId(), 1, first),
            ),
          );
          await waitForExternalState({
            description: "the copy waits for the deletion",
            read: async () =>
              (await countHeldLockWaiters(
                async (text) => await holder.execute(sql.raw(text)),
              )) > 0,
          });
        },
        body: { entityIds: [entityId] },
        enqueueCleanup: async () => await Promise.resolve(),
        flushSearchRepairs: async () =>
          await Promise.resolve({ failed: 0, repaired: 0 }),
      }),
    );

    expect(Result.isOk(deleted)).toBe(true);
    expect(await Promise.all(late)).toEqual([404]);
    expect(await rows()).toEqual([]);
    expect(
      [...store.objects.keys()].filter((key) => !objects.has(key)),
    ).toEqual([]);
  });

  test("no copy slips in between the question and the deletion of its matter", async () => {
    const { author, colleagueId, f, keep, rows, store } = fixture;
    const objects = new Set(store.objects.keys());
    const late: Promise<number>[] = [];
    const deleted = await Result.gen(() =>
      deleteWorkspaceHandler({
        actorUserId: author,
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
        confirmedUnsavedText: undefined,
        // The deletion has asked, found nothing, and still holds its locks.
        recordAuditEvent: async (holder) => {
          if (late.length > 0) {
            return;
          }
          late.push(
            runInProcessScope(
              async () => await keep(colleagueId, copyId(), 1, first),
            ),
          );
          await waitForExternalState({
            description: "the copy waits for the deletion",
            read: async () =>
              (await countHeldLockWaiters(
                async (text) =>
                  await holder
                    .select({ waiters: sql<number>`held.waiters` })
                    .from(sql`(${sql.raw(text)}) AS held`),
              )) > 0,
          });
        },
      }),
    );

    expect(Result.isOk(deleted)).toBe(true);
    // A clear no, so that the editor offers the text as a download.
    expect(await Promise.all(late)).toEqual([409]);
    expect(await rows()).toEqual([]);
    expect(
      [...store.objects.keys()].filter((key) => !objects.has(key)),
    ).toEqual([]);
  });

  test("a task holds neither an edit nor a copy, so its deletion never asks", async () => {
    const { author, f, keepInput, openInput, rows } = fixture;
    // Even with a file in it, which no request can give it.
    const { entityId: taskId } = await f.addDocument({
      fileName: "Call the landlord.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    await rootDb
      .update(entities)
      .set({ kind: "task" })
      .where(eq(entities.id, taskId));

    const input = keepInput(author, copyId(), 1, first);
    const kept = await keepCopy.handler({
      ...input,
      params: { ...input.params, entityId: taskId },
    });
    const opened = await openDesktopEditSession.handler(
      openInput(author, taskId),
    );

    expect(isHttpStatusResponse(kept) && kept.code).toBe(404);
    expect(isHttpStatusResponse(opened) && opened.code).toBe(400);
    expect(await rows()).toEqual([]);
    expect(
      await rootDb.$count(
        desktopEditSessions,
        eq(desktopEditSessions.entityId, taskId),
      ),
    ).toBe(0);
  });

  const deleteAccount = async () => {
    const { colleagueId, leaveMatter } = fixture;
    // A departed member can still own a draft in a former matter. The copy
    // itself must bring that organization under the account's hold fences.
    await leaveMatter(colleagueId);
    await rootDb.delete(member).where(eq(member.userId, colleagueId));
    return await rootDb.transaction(async (tx) => {
      const account = { tx, organizationIds: [], userId: colleagueId };
      await openAccountDeletion(account);
      const s3KeysToDelete: string[] = [];
      await deleteDesktopEditSessionsAndHandoffs({
        tx,
        currentUserId: colleagueId,
        s3KeysToDelete,
      });
      const retained = await retainedMatterIdsForAccount(account);
      await anonymizeDeletedAccountRow(tx, colleagueId);
      return { s3KeysToDelete, retained };
    });
  };

  test("soft account deletion queues only the departing author's copies", async () => {
    const { author, colleagueId, keep, rows, keyOf, download } = fixture;
    const mine = copyId();
    expect(await keep(author, mine, 1, first)).toBe(200);
    expect(await keep(colleagueId, copyId(), 1, second)).toBe(200);
    const theirs = (await rows()).filter(
      (row) => row.createdBy === colleagueId,
    );
    expect(theirs).toHaveLength(1);
    expect(await deleteAccount()).toEqual({
      s3KeysToDelete: theirs.map(keyOf),
      retained: { type: "read", workspaceIds: [] },
    });
    expect((await rows()).map((row) => row.id)).toEqual([mine]);
    expect(await download(author, mine)).toEqual(first);
  });

  test("hard account deletion cascades like a private draft", async () => {
    const { colleagueId, keep, rows } = fixture;
    expect(await keep(colleagueId, copyId(), 1, second)).toBe(200);
    await rootDb.delete(member).where(eq(member.userId, colleagueId));
    await rootDb.delete(user).where(eq(user.id, colleagueId));
    expect(await rows()).toEqual([]);
  });

  test.each(["matter", "entity"] as const)(
    "a %s hold keeps the departing author's copy closed",
    async (scopeType) => {
      const {
        author,
        colleagueId,
        entityId,
        f,
        keep,
        keyOf,
        rows,
        stored,
        download,
      } = fixture;
      const id = copyId();
      expect(await keep(colleagueId, id, 1, second)).toBe(200);
      const before = await rows();
      expect(before).toHaveLength(1);
      const holdId = createSafeId<"legalHold">();
      await rootDb.insert(legalHolds).values({
        id: holdId,
        organizationId: f.organizationId,
        scopeType,
        ...(scopeType === "entity"
          ? { entityId }
          : { workspaceId: f.workspaceId }),
        placedBy: author,
        reason: "Preserve matter evidence",
      });
      try {
        expect(await deleteAccount()).toEqual({
          s3KeysToDelete: [],
          retained: { type: "read", workspaceIds: [f.workspaceId] },
        });
        expect(await rows()).toEqual(before);
        expect(before.map(keyOf).every(stored)).toBe(true);
        expect(await download(author, id)).toBe(404);
        expect(await download(colleagueId, id)).toBe(404);
      } finally {
        await rootDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
      }
    },
  );

  test("every use costs the same however many copies there are", async () => {
    const {
      author,
      deleteInput,
      downloadInput,
      endingInput,
      entityId,
      f,
      keep,
      keepInput,
      listInput,
    } = fixture;
    const id = copyId();
    expect(await keep(author, id, 1, first)).toBe(200);
    const measureWith = async (more: number) => {
      const spare = copyId();
      await rootDb.insert(unsavedDocumentCopies).values(
        Array.from({ length: more }, () => ({
          id: copyId(),
          workspaceId: f.workspaceId,
          entityId,
          sessionId: createSafeId<"desktopEditSession">(),
          propertyId: createSafeId<"property">(),
          createdBy: author,
          fileName: "Retainer.docx",
          revision: 1,
          format: "docx" as const,
          fileId: createSafeId<"userFile">(),
          sizeBytes: 1,
          sha256Hex: "a".repeat(64),
        })),
      );
      return {
        page: await unsavedCopyListScalingScenario.measure(listInput(author)),
        question: await endingTextScalingScenario.measure(endingInput(author)),
        file: await unsavedCopyDownloadScalingScenario.measure(
          downloadInput(author, id),
        ),
        kept: await unsavedCopyKeepScalingScenario.measure(
          keepInput(author, spare, 1, second),
        ),
        deleted: await unsavedCopyDeleteScalingScenario.measure(
          deleteInput(author, spare, 1),
        ),
      };
    };
    const small = await measureWith(9);
    const large = await measureWith(89);
    expect(small.page.rows).toBe(10);
    expect(large.page.rows).toBe(99);
    expect(
      readScalingViolations({
        small: small.page,
        large: large.page,
        budget: { maxStatements: 8, maxTransactionRoundTrips: 4 },
      }),
    ).toEqual([]);
    expect(
      readScalingViolations({
        small: small.question,
        large: large.question,
        // The scope of the transaction, the items, the edits and the copies.
        budget: { maxStatements: 8, maxTransactionRoundTrips: 4 },
      }),
    ).toEqual([]);
    for (const part of ["file", "kept", "deleted"] as const) {
      expect(
        writeScalingViolations({
          small: small[part],
          large: large[part],
          budget: { maxStatements: 24, maxTransactionRoundTrips: 6 },
        }),
        part,
      ).toEqual([]);
    }
    expect(await keep(author, copyId(), 1, second)).toBe(200);
    // One more is refused, the earlier ones stay.
    expect(await keep(author, copyId(), 1, second)).toBe(409);
    const holdId = createSafeId<"legalHold">();
    await rootDb.insert(legalHolds).values({
      id: holdId,
      organizationId: f.organizationId,
      scopeType: "matter",
      workspaceId: f.workspaceId,
      placedBy: author,
      reason: "Preserve every draft",
    });
    try {
      expect(await keep(author, id, 2, second)).toBe(200);
      expect(await keep(author, copyId(), 1, first)).toBe(200);
      const pageOfCopies = async (before?: CopyId) => {
        const response = await listCopies.handler(listInput(author, before));
        return isHttpStatusResponse(response)
          ? panic("The author cannot read held copies")
          : response;
      };
      const page = await pageOfCopies();
      expect(page.copies).toHaveLength(100);
      const last = page.copies.at(-1) ?? panic("Missing last copy");
      expect(page.nextCursor).toBe(last.id);
      const rest = await pageOfCopies(last.id);
      expect(rest.nextCursor).toBeNull();
      expect(
        new Set([...page.copies, ...rest.copies].map((row) => row.id)).size,
      ).toBe(102);
    } finally {
      await rootDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
    expect(await keep(author, copyId(), 1, second)).toBe(409);
    expect(await keep(author, id, 3, second)).toBe(200);
  });

  test.each([false, true])(
    "matter deletion queues the kept file with a desktop session present: %s",
    async (withSession) => {
      const { author, edit, f, keep, rows, keyOf } = fixture;
      if (withSession) {
        await edit(author);
      }
      expect(await keep(author, copyId(), 1, first)).toBe(200);
      const keys = (await rows()).map(keyOf);
      expect(keys).toHaveLength(1);
      const { requestIds } = await withAggregateTransaction(
        rootDb,
        async (tx) => {
          const { organizationId, workspaceId } = f;
          await lockOrganizationObjectIntentsForLifecycle(tx, organizationId);
          await lockLegalHoldOrganization({ tx, organizationId });
          await lockWorkspaceLifecycle(tx, workspaceId);
          const lock = await lockMattersForSealing({
            tx,
            organizationId,
            workspaceIds: [workspaceId],
          });
          expect(
            await sealMattersForDeletion({ lock, from: ["active"] }),
          ).toHaveLength(1);
          return await completeWorkspaceDeletion({
            tx,
            organizationId,
            workspaceId,
          });
        },
      );
      expect(await rows()).toEqual([]);
      const requests = await rootDb
        .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
        .from(entityDeletionCleanupRequests)
        .where(inArray(entityDeletionCleanupRequests.id, requestIds));
      expect(requests.flatMap(({ s3Keys }) => s3Keys)).toEqual(
        expect.arrayContaining(keys),
      );
    },
  );
});
