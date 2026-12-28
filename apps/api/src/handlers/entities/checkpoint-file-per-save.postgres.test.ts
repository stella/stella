import { panic, Result } from "better-result";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/node";

import { rootDb } from "@/api/db/root";
import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import downloadMatterDraft from "@/api/handlers/entities/recovery-drafts/matter/download";
import { isHttpStatusResponse } from "@/api/http/status";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { prepareEditSession } from "@/api/tests/helpers/desktop-edit-session";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";

import { deleteEntitiesHandler } from "./delete";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const draft = async (text: string) =>
  new Uint8Array(
    Result.unwrap(await markdownToStellaDocx(`# Retainer\n\n${text}`)),
  );

/**
 * Every save stores its text in a file of its own. The edit names the new file
 * in one transaction, so until then, and whenever that transaction does not
 * happen, the text saved before it stays readable.
 */
describe.skipIf(!enabled)("a file of its own for each save", () => {
  let base: Uint8Array;
  let first: Uint8Array;
  let second: Uint8Array;
  let third: Uint8Array;
  let fixture: Awaited<ReturnType<typeof prepareEditSession>>;
  let analytics: ReturnType<typeof installRecordingAnalytics>;
  let logs: ReturnType<typeof installRecordingLogger>;

  beforeAll(async () => {
    base = await draft("Original terms.");
    first = await draft("First revision.");
    second = await draft("Second revision.");
    third = await draft("Third revision.");
  });
  beforeEach(async () => {
    analytics = installRecordingAnalytics();
    logs = installRecordingLogger();
    fixture = await prepareEditSession({ base });
  });
  afterEach(async () => {
    try {
      await fixture.dispose();
    } finally {
      logs.restore();
      analytics.restore();
    }
  });

  const openBrowser = async () =>
    await fixture.open({ as: fixture.f.userId, onExpiry: "finalize" });

  /** A colleague deletes the document, which ends the edit and keeps its text. */
  const deleteDocument = async () => {
    const { colleagueId, document, f } = fixture;
    Result.unwrap(
      await Result.gen(() =>
        deleteEntitiesHandler({
          body: { entityIds: [document.entityId] },
          deletedByUserId: colleagueId,
          enqueueCleanup: async () => undefined,
          flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
          organizationId: f.organizationId,
          recordAuditEvent: f.recordAuditEvent,
          safeDb: f.safeDb,
          workspaceId: f.workspaceId,
        }),
      ),
    );
  };

  /** What the author gets who downloads the kept draft. */
  const downloadKeptDraft = async (
    sessionId: Awaited<ReturnType<typeof openBrowser>>["sessionId"],
  ) => {
    const { f } = fixture;
    const answer = await downloadMatterDraft.handler(
      createTestHandlerContext<
        Parameters<typeof downloadMatterDraft.handler>[0]
      >({
        safeDb: f.safeDb,
        scopedDb: f.scopedDb,
        audit: f.recordAuditEvent,
        workspaceId: f.workspaceId,
        memberRole: sessionMemberRole("member"),
        session: { activeOrganizationId: f.organizationId },
        user: { id: f.userId },
        request: new Request("https://example.test/recovery-draft"),
        params: { workspaceId: f.workspaceId, sessionId },
      }),
    );
    return answer instanceof Response
      ? new Uint8Array(await answer.arrayBuffer())
      : answer;
  };

  /** Which of the texts these bytes are, so a failure reads as one. */
  const textOf = (bytes: unknown) => {
    if (!(bytes instanceof Uint8Array)) {
      return "no text";
    }
    const texts = { base, first, second, third };
    const hash = sha256Hex(bytes);
    return (
      Object.entries(texts).find(([, text]) => sha256Hex(text) === hash)?.[0] ??
      "another text"
    );
  };

  const inOrder = (texts: Iterable<string>) =>
    [...texts].toSorted(compareCodeUnit);

  /** The stored drafts of this matter by key, without the document's file. */
  const storedDrafts = () => {
    const prefix = `${envBase.S3_BUCKET}/`;
    return new Map(
      [...fixture.store.objects].flatMap(([path, { bytes }]) => {
        const key = path.slice(prefix.length);
        return key.includes(fixture.f.workspaceId) &&
          key !== fixture.document.key
          ? [[key, textOf(bytes)] as const]
          : [];
      }),
    );
  };

  const storedTexts = () => inOrder(storedDrafts().values());

  /** The text in the file the edit names. */
  const savedText = async () => textOf((await fixture.read()).storedDraft);

  /** A save whose failure is a value: it may outlive the step that began it. */
  const trySend = async (...args: Parameters<typeof fixture.send>) =>
    await Result.tryPromise({
      try: async () => await fixture.send(...args),
      catch: (cause) => cause,
    });

  const wasRefused = (answer: Awaited<ReturnType<typeof trySend>>) =>
    Result.isError(answer) || isHttpStatusResponse(answer.value);

  const owedRemovals = async () =>
    await rootDb
      .select({
        id: bufferObjectCleanupIntents.id,
        objectKey: bufferObjectCleanupIntents.objectKey,
        status: bufferObjectCleanupIntents.status,
      })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.workspaceId, fixture.f.workspaceId))
      .orderBy(bufferObjectCleanupIntents.id);

  /** Runs the cleanup as if every removal this matter owes were due. */
  const cleanUpEverythingOwed = async () => {
    await rootDb
      .update(bufferObjectCleanupIntents)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(bufferObjectCleanupIntents.workspaceId, fixture.f.workspaceId));
    await reconcileBufferObjectCleanupIntents({
      safeDb: async (run) =>
        Result.ok(await rootDb.transaction(async (tx) => await run(tx))),
      limit: 100,
    });
  };

  /** Runs the step while the database refuses to record the bytes as saved. */
  const whileSavingFails = async <T>(
    { sessionId }: Awaited<ReturnType<typeof openBrowser>>,
    bytes: Uint8Array,
    step: () => Promise<T>,
  ) => {
    const name = `refuse_save_${sessionId.replaceAll("-", "")}`;
    await rootDb.execute(
      sql.raw(`
        CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $refuse$
        BEGIN
          RAISE EXCEPTION 'the save cannot be recorded' USING ERRCODE = 'disk_full';
        END
        $refuse$`),
    );
    try {
      await rootDb.execute(
        sql.raw(`
          CREATE TRIGGER ${name} BEFORE UPDATE ON desktop_edit_sessions
          FOR EACH ROW WHEN (
            NEW.id = '${sessionId}' AND NEW.checkpoint_sha256_hex = '${sha256Hex(bytes)}'
          ) EXECUTE FUNCTION ${name}()`),
      );
      return await step();
    } finally {
      await rootDb.execute(sql.raw(`DROP FUNCTION ${name}() CASCADE`));
    }
  };

  test("a save the database cannot record leaves the earlier text to an edit that ends right then", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);

    const failed = await whileSavingFails(
      opened,
      second,
      async () => await trySend(opened, second, rotatedSessionToken),
    );
    expect(wasRefused(failed)).toBe(true);
    await deleteDocument();

    expect(textOf(await downloadKeptDraft(opened.sessionId))).toBe("first");
    await cleanUpEverythingOwed();
    expect(textOf(await downloadKeptDraft(opened.sessionId))).toBe("first");
    expect(storedTexts()).toEqual(["first"]);
  });

  test("a save that stops between storing and recording its file changes nothing, and its file goes", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const before = await fixture.read();

    const { left, saving } = await rootDb.transaction(async (holder) => {
      await holder
        .select({ id: desktopEditSessions.id })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.id, opened.sessionId))
        .for("update");
      const sent = trySend(opened, second, rotatedSessionToken);
      await waitForExternalState({
        description: "the save waits to record its file",
        read: async () =>
          (await countHeldLockWaiters(
            async (text) => await holder.execute(sql.raw(text)),
          )) > 0,
      });
      // All that a process which ends here leaves behind.
      const stored = storedDrafts();
      const owed = await owedRemovals();
      await cleanUpEverythingOwed();
      return {
        left: { stored, owed, afterCleanup: storedTexts() },
        saving: { sent },
      };
    });
    // The save goes on after its file was removed, and must not name it.
    const late = await saving.sent;

    expect(inOrder(left.stored.values())).toEqual(["first", "second"]);
    expect(
      left.owed.map(({ objectKey }) => left.stored.get(objectKey)),
    ).toEqual(["second"]);
    expect(left.afterCleanup).toEqual(["first"]);
    expect(wasRefused(late)).toBe(true);
    expect((await fixture.read()).session).toEqual(before.session);
    expect(await savedText()).toBe("first");
    // The edit goes on with the token it had.
    await fixture.save(opened, third, rotatedSessionToken);
    expect(await savedText()).toBe("third");
  });

  test("of two saves at the same moment one is kept, and the other's file goes", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);

    const answers = await Promise.all([
      trySend(opened, second, rotatedSessionToken),
      trySend(opened, third, rotatedSessionToken),
    ]);
    expect(answers.filter(wasRefused)).toHaveLength(1);
    const kept = wasRefused(answers[0]) ? "third" : "second";

    expect(await savedText()).toBe(kept);
    expect(storedTexts()).toEqual([kept]);
    expect(await owedRemovals()).toEqual([]);
  });

  test("a removal claimed for the file of an edit without a text never meets its first save", async () => {
    const opened = await openBrowser();
    const { session } = await fixture.read();
    await fixture.save(opened, first);

    const saved = await fixture.read();
    expect(saved.session.checkpointFileId).not.toBe(session.checkpointFileId);
    expect(await savedText()).toBe("first");
  });

  test("many saves leave one file and no owed removal behind", async () => {
    const opened = await openBrowser();
    let token = opened.sessionToken;
    for (const text of [first, second, third, first, second]) {
      // db-await-in-loop: each save takes the token of the one before
      const saved = await fixture.save(opened, text, token);
      token = saved.rotatedSessionToken;
      expect(storedTexts()).toEqual([textOf(text)]);
      expect(await owedRemovals()).toEqual([]);
    }
  });

  test("an older file that cannot be removed at once stays owed, and goes later", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const { session } = await fixture.read();
    fixture.store.failNext({
      method: "DELETE",
      code: "InternalError",
      status: 500,
      keyIncludes: session.checkpointFileId,
      times: 10,
    });
    await fixture.save(opened, second, rotatedSessionToken);
    expect(storedTexts()).toEqual(["first", "second"]);
    const owed = await owedRemovals();
    expect(owed).toHaveLength(1);
    expect(owed[0]?.objectKey).toContain(session.checkpointFileId);

    await waitForExternalState({
      description: "the cleanup removes the older file",
      read: async () => {
        await cleanUpEverythingOwed();
        return (await owedRemovals()).length === 0;
      },
    });
    expect(storedTexts()).toEqual(["second"]);
    expect(await savedText()).toBe("second");
  });

  test("a save that lost the edit to a newer opening leaves no file, and the opened text stays", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const reopened = await openBrowser();
    expect(reopened.resumedFromCheckpoint).toBe(true);

    expect(wasRefused(await trySend(opened, second, rotatedSessionToken))).toBe(
      true,
    );
    expect(storedTexts()).toEqual(["first"]);
    expect(await owedRemovals()).toEqual([]);
    const downloaded = await fetch(reopened.downloadUrl);
    expect(textOf(new Uint8Array(await downloaded.arrayBuffer()))).toBe(
      "first",
    );
  });

  test("a save whose file arrives after the edit finished changes nothing, and its file goes", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const upload = fixture.store.holdNext({
      method: "PUT",
      keyIncludes: fixture.f.workspaceId,
    });
    const saving = trySend(opened, second, rotatedSessionToken);
    await upload.reached;
    const finished = await fixture.finish(opened, rotatedSessionToken);
    upload.release();
    const late = await saving;

    expect(finished).toMatchObject({ outcome: "finalized" });
    expect(wasRefused(late)).toBe(true);
    expect(await owedRemovals()).toEqual([]);
    expect(storedTexts()).not.toContain("second");
    expect((await fixture.read()).session.checkpointSha256Hex).toBe(
      sha256Hex(first),
    );
  });

  test("a save after one that an earlier server wrote in place replaces it", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    // Such a server overwrites the file the edit names at that moment.
    const [[key] = panic("The first text was not stored")] = storedDrafts();
    fixture.store.put(envBase.S3_BUCKET, key, second);
    await rootDb
      .update(desktopEditSessions)
      .set({
        checkpointSha256Hex: sha256Hex(second),
        checkpointSizeBytes: second.byteLength,
      })
      .where(eq(desktopEditSessions.id, opened.sessionId));
    expect(await savedText()).toBe("second");

    await fixture.save(opened, third, rotatedSessionToken);
    expect(await savedText()).toBe("third");
    expect(storedTexts()).toEqual(["third"]);
  });
});
