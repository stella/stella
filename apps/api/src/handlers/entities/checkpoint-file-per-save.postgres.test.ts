import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/node";
import { dbClock } from "@stll/test-kit/db";
import { createTestState } from "@stll/test-state";

import { rlsDb, rootDb } from "@/api/db/root";
import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  entityVersions,
  legalHolds,
  usageEntitlements,
  usagePolicies,
  usageSeatAssignments,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import downloadMatterDraft from "@/api/handlers/entities/recovery-drafts/matter/download";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { removeOwedDraftFile } from "@/api/lib/entity-versions/edit-draft-files";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { insertOwedObjectDeletion } from "@/api/lib/files/object-cleanup-intent-fence";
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

const testState = createTestState({ file: import.meta.path, config: env });
const baseState = testState.forConfig(envBase);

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

  testState.beforeAll(async () => {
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

  const removeDocument = async (confirmedUnsavedText?: string) => {
    const { colleagueId, document, f } = fixture;
    return await Result.gen(() =>
      deleteEntitiesHandler({
        body: { entityIds: [document.entityId], confirmedUnsavedText },
        deletedByUserId: colleagueId,
        enqueueCleanup: async () => undefined,
        flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
        organizationId: f.organizationId,
        recordAuditEvent: f.recordAuditEvent,
        safeDb: f.safeDb,
        workspaceId: f.workspaceId,
      }),
    );
  };

  /** A colleague deletes without an answer; the refusal carries its value. */
  const refusedDeletion = async () => {
    const asked = await removeDocument();
    const error = asked.isErr() ? asked.error : null;
    const refusal = HandlerError.is(error)
      ? error
      : panic("The saved text was not asked about");
    expect(refusal).toMatchObject({
      status: 409,
      code: "unsaved_text_would_end",
    });
    return (
      refusal.endingText?.confirmation ?? panic("The question has no value")
    );
  };

  /** A colleague deletes the document, which ends the edit and keeps its text. */
  const deleteDocument = async () => {
    Result.unwrap(await removeDocument(await refusedDeletion()));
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

  /** The status a save was refused with, or that it failed or was stored. */
  const outcomeOf = (answer: Awaited<ReturnType<typeof trySend>>) => {
    if (Result.isError(answer)) {
      return "failed";
    }
    return isHttpStatusResponse(answer.value) ? answer.value.code : "stored";
  };

  const textAt = async (link: string) => {
    const downloaded = await fetch(link);
    return downloaded.ok
      ? textOf(new Uint8Array(await downloaded.arrayBuffer()))
      : downloaded.status;
  };

  const owedRemovals = async () =>
    await rootDb
      .select({
        id: bufferObjectCleanupIntents.id,
        objectKey: bufferObjectCleanupIntents.objectKey,
        status: bufferObjectCleanupIntents.status,
        nextAttemptAt: bufferObjectCleanupIntents.nextAttemptAt,
      })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.workspaceId, fixture.f.workspaceId))
      .orderBy(bufferObjectCleanupIntents.id);

  const cleanUpWhatIsDue = async () => {
    await reconcileBufferObjectCleanupIntents({
      safeDb: async (run) =>
        Result.ok(await rootDb.transaction(async (tx) => await run(tx))),
      limit: 100,
    });
  };

  /** Runs the cleanup as if every removal this matter owes were due. */
  const cleanUpEverythingOwed = async () => {
    await rootDb
      .update(bufferObjectCleanupIntents)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(bufferObjectCleanupIntents.workspaceId, fixture.f.workspaceId));
    await cleanUpWhatIsDue();
  };

  /** Runs the step while the commit that saves these bytes is not answered. */
  const whileCommitAnswerIsLost = async <T>(
    bytes: Uint8Array,
    step: () => Promise<T>,
  ) => {
    const { transaction } = rlsDb;
    const spy = spyOn(rlsDb, "transaction").mockImplementation(
      async (...args) => {
        const answer = await transaction(...args);
        const { session } = await fixture.read();
        if (session.checkpointSha256Hex === sha256Hex(bytes)) {
          spy.mockRestore();
          return panic("The connection was lost after the commit");
        }
        return answer;
      },
    );
    try {
      return await step();
    } finally {
      spy.mockRestore();
    }
  };

  /** Gives the organization a plan with room for this many bytes. */
  const limitStorage = async (bytes: number) => {
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
    baseState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
    const { organizationId, userId } = fixture.f;
    const usagePolicyId = createSafeId<"usagePolicy">();
    await rootDb.insert(usagePolicies).values({
      id: usagePolicyId,
      policyKey: `file-per-save-${usagePolicyId}`.slice(0, 64),
      displayName: "One file per save",
      monthlyUsageUnits: 0,
      storageBytesPerAssignment: BigInt(bytes),
    });
    await rootDb.insert(usageEntitlements).values({
      id: createSafeId<"usageEntitlement">(),
      organizationId,
      usagePolicyId,
      status: "active",
      seats: 1,
      currentPeriodStart: dbClock.ago(60_000),
      currentPeriodEnd: dbClock.fromNow(3_600_000),
      source: "manual",
    });
    await rootDb.insert(usageSeatAssignments).values({
      id: createSafeId<"usageSeatAssignment">(),
      organizationId,
      userId,
    });
    return {
      makeRoom: async (room: number) => {
        await rootDb
          .update(usagePolicies)
          .set({ storageBytesPerAssignment: BigInt(room) })
          .where(eq(usagePolicies.id, usagePolicyId));
      },
    };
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

  test("a deletion nobody confirmed leaves the edit, its text and its file as they were", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const before = await fixture.read();
    const files = storedDrafts();

    await refusedDeletion();
    await cleanUpEverythingOwed();

    expect(await fixture.read()).toEqual(before);
    expect(storedDrafts()).toEqual(files);
    expect(await savedText()).toBe("first");
    // The author never notices and goes on writing.
    await fixture.send(opened, second, rotatedSessionToken);
    expect(await savedText()).toBe("second");
  });

  test("a save the database cannot record leaves the earlier text to an edit that ends right then", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);

    const failed = await whileSavingFails(
      opened,
      second,
      async () => await trySend(opened, second, rotatedSessionToken),
    );
    expect(outcomeOf(failed)).toBe("failed");
    // An error does not say what was committed, so the new file stays owed.
    expect(storedTexts()).toEqual(["first", "second"]);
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
    expect(outcomeOf(late)).toBe("failed");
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
    const outcomes = answers.map(outcomeOf);
    expect(outcomes).toContain("stored");
    expect(outcomes).toContain(409);
    const kept = outcomes[0] === "stored" ? "second" : "third";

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

    expect(outcomeOf(await trySend(opened, second, rotatedSessionToken))).toBe(
      409,
    );
    expect(storedTexts()).toEqual(["first"]);
    expect(await owedRemovals()).toEqual([]);
    expect(await textAt(reopened.downloadUrl)).toBe("first");
  });

  test("the text an opening was given stays while its link is good, though a later opening saved", async () => {
    const opened = await openBrowser();
    await fixture.save(opened, first);
    const waiting = await openBrowser();
    const later = await openBrowser();
    const saved = await fixture.save(later, second);
    await fixture.save(later, third, saved.rotatedSessionToken);

    await cleanUpWhatIsDue();
    expect(await textAt(waiting.downloadUrl)).toBe("first");
    // Only the file a link was given out for waits, not one for each save.
    expect(storedTexts()).toEqual(["first", "third"]);

    // The time of the link has passed.
    await cleanUpEverythingOwed();
    expect(storedTexts()).toEqual(["third"]);
    expect(await owedRemovals()).toEqual([]);
  });

  /** Gives the document a version the open edit did not begin with. */
  const addNewerVersion = async () => {
    const { document, f } = fixture;
    const newer = createSafeId<"entityVersion">();
    await rootDb.insert(entityVersions).values({
      id: newer,
      entityId: document.entityId,
      workspaceId: f.workspaceId,
      versionNumber: 2,
    });
    await rootDb
      .update(entities)
      .set({ currentVersionId: newer })
      .where(eq(entities.id, document.entityId));
  };

  test.each([
    { ending: "finishing", text: "first", outcome: "finalized" },
    { ending: "finishing unchanged", text: "base", outcome: "no_changes" },
    { ending: "discarding", text: "first", outcome: "no_changes" },
  ] as const)(
    "$ending an edit leaves its file while a link to it is good",
    async ({ ending, text, outcome }) => {
      const opened = await openBrowser();
      await fixture.save(opened, text === "base" ? base : first);
      const waiting = await openBrowser();
      const { checkpointFileId, checkpointLinkExpiresAt } = (
        await fixture.read()
      ).session;
      const isStored = () =>
        [...storedDrafts().keys()].some((key) =>
          key.includes(checkpointFileId),
        );
      if (ending === "discarding") {
        await addNewerVersion();
      }

      expect(
        await fixture.finish(
          waiting,
          waiting.sessionToken,
          ending === "discarding" ? "discard" : undefined,
        ),
      ).toMatchObject({ outcome });
      await cleanUpWhatIsDue();
      expect(await textAt(waiting.downloadUrl)).toBe(text);
      const [owed, ...others] = await owedRemovals();
      expect(others).toEqual([]);
      expect(owed?.objectKey).toContain(checkpointFileId);
      expect(owed?.nextAttemptAt).toEqual(
        checkpointLinkExpiresAt ?? panic("No link was recorded"),
      );

      // The time of the link has passed.
      await cleanUpEverythingOwed();
      expect(isStored()).toBe(false);
      expect(await owedRemovals()).toEqual([]);
    },
  );

  test("finishing removes the file at once when its last link has run out", async () => {
    const opened = await openBrowser();
    await fixture.save(opened, first);
    const waiting = await openBrowser();
    await rootDb
      .update(desktopEditSessions)
      .set({ checkpointLinkExpiresAt: dbClock.ago(1000) })
      .where(eq(desktopEditSessions.id, opened.sessionId));
    const { checkpointFileId } = (await fixture.read()).session;

    expect(await fixture.finish(waiting)).toMatchObject({
      outcome: "finalized",
    });
    expect(
      [...storedDrafts().keys()].filter((key) =>
        key.includes(checkpointFileId),
      ),
    ).toEqual([]);
    expect(await owedRemovals()).toEqual([]);
  });

  describe.each(["matter", "entity"] as const)("a hold on the %s", (scope) => {
    const placeHold = async () => {
      const { document, f } = fixture;
      await rootDb.insert(legalHolds).values({
        id: createSafeId<"legalHold">(),
        organizationId: f.organizationId,
        scopeType: scope,
        ...(scope === "matter"
          ? { workspaceId: f.workspaceId }
          : { entityId: document.entityId }),
        placedBy: f.userId,
        reason: "Preserve matter evidence",
      });
    };
    const releaseHolds = async () => {
      await rootDb
        .delete(legalHolds)
        .where(eq(legalHolds.organizationId, fixture.f.organizationId));
    };
    const versionIsStored = () =>
      fixture.store.objects.has(`${envBase.S3_BUCKET}/${fixture.document.key}`);

    test("keeps the newest save and the versions, not the saves it replaced", async () => {
      const opened = await openBrowser();
      await placeHold();
      try {
        let token = opened.sessionToken;
        for (const text of [first, second, third]) {
          // db-await-in-loop: each save takes the token of the one before
          const saved = await fixture.save(opened, text, token);
          token = saved.rotatedSessionToken;
        }
        expect(storedTexts()).toEqual(["third"]);
        await cleanUpEverythingOwed();
        expect(await savedText()).toBe("third");
        expect(versionIsStored()).toBe(true);
        expect(await owedRemovals()).toEqual([]);
      } finally {
        await releaseHolds();
      }
    });

    test("set between a save and the removal still lets the replaced save go", async () => {
      const opened = await openBrowser();
      await fixture.save(opened, first);
      const waiting = await openBrowser();
      await fixture.save(waiting, second);
      expect(storedTexts()).toEqual(["first", "second"]);
      await placeHold();
      try {
        await cleanUpEverythingOwed();
        expect(storedTexts()).toEqual(["second"]);
        expect(await savedText()).toBe("second");
        expect(versionIsStored()).toBe(true);
        expect(await owedRemovals()).toEqual([]);
      } finally {
        await releaseHolds();
      }
    });
  });

  test("after a link that was not recorded, opening again gives a new one to the newest text", async () => {
    const opened = await openBrowser();
    await fixture.save(opened, first);
    const early = await openBrowser();
    // As a server does that does not record its links yet.
    await rootDb
      .update(desktopEditSessions)
      .set({ checkpointLinkExpiresAt: null })
      .where(eq(desktopEditSessions.id, opened.sessionId));
    await fixture.save(early, second);
    expect(await textAt(early.downloadUrl)).toBe(404);

    const again = await openBrowser();
    expect(again.downloadUrl).not.toBe(early.downloadUrl);
    expect(await textAt(again.downloadUrl)).toBe("second");
  });

  test("of two openings the later link decides how long the file waits", async () => {
    const opened = await openBrowser();
    await fixture.save(opened, first);
    const linkedUntil = async () =>
      (await fixture.read()).session.checkpointLinkExpiresAt;
    expect(await linkedUntil()).toBeNull();
    await openBrowser();
    const once = (await linkedUntil()) ?? panic("No link was recorded");
    const later = await openBrowser();
    const twice = (await linkedUntil()) ?? panic("No link was recorded");
    expect(twice.getTime()).toBeGreaterThan(once.getTime());

    // A link that is good for longer than a new one is never cut short.
    const farther = new Date(twice.getTime() + 3_600_000);
    await rootDb
      .update(desktopEditSessions)
      .set({ checkpointLinkExpiresAt: farther })
      .where(eq(desktopEditSessions.id, opened.sessionId));
    const last = await openBrowser();
    expect(await linkedUntil()).toEqual(farther);
    expect(last.sessionToken).not.toBe(later.sessionToken);

    await fixture.save(last, second);
    expect(await linkedUntil()).toBeNull();
    const [owed] = await owedRemovals();
    expect(owed?.nextAttemptAt).toEqual(farther);
  });

  test("a save whose commit is not answered keeps its text, and removes nothing itself", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const answer = await whileCommitAnswerIsLost(
      second,
      async () => await trySend(opened, second, rotatedSessionToken),
    );

    expect(outcomeOf(answer)).toBe("failed");
    expect(await savedText()).toBe("second");
    expect(storedTexts()).toEqual(["first", "second"]);
    await cleanUpWhatIsDue();
    expect(storedTexts()).toEqual(["second"]);
    expect(await savedText()).toBe("second");
  });

  test("an upload that arrives after its file was removed is gone in the end", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const lost = fixture.store.failNext({
      method: "PUT",
      code: "InternalError",
      status: 500,
      keyIncludes: fixture.f.workspaceId,
    });
    await fixture.save(opened, second, rotatedSessionToken);
    expect(lost.triggered).toBe(true);
    expect(await savedText()).toBe("second");
    const [uncertain, ...others] = await owedRemovals();
    expect(others).toEqual([]);
    const { objectKey } = uncertain ?? panic("The first upload is not owed");
    expect((await fixture.read()).session.checkpointFileId).not.toBe(
      objectKey.split("/").at(-1)?.split(".").at(0),
    );

    // The removal finds nothing, and the upload arrives after it.
    await cleanUpEverythingOwed();
    fixture.store.put(envBase.S3_BUCKET, objectKey, second);
    expect(await owedRemovals()).toHaveLength(1);
    await cleanUpEverythingOwed();
    expect([...storedDrafts().keys()]).not.toContain(objectKey);
    expect(await savedText()).toBe("second");
  });

  test("a removal owed for a file that an edit names is not carried out", async () => {
    const opened = await openBrowser();
    await fixture.save(opened, first);
    const [[objectKey] = panic("The text was not stored")] = storedDrafts();
    const { organizationId, workspaceId, safeDb } = fixture.f;
    const id = createSafeId<"pendingUpload">();
    await rootDb.transaction(async (tx) => {
      await insertOwedObjectDeletion(tx, {
        id,
        objectKey,
        organizationId,
        workspaceId,
      });
    });
    await removeOwedDraftFile({
      objectKey,
      intentIds: [id],
      organizationId,
      workspaceId,
      safeDb,
    });

    expect(await savedText()).toBe("first");
    expect(await owedRemovals()).toHaveLength(1);
  });

  test("finishing on a full plan is refused, keeps the text, and works once there is room", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const plan = await limitStorage(0);

    const refused = await fixture.finish(opened, rotatedSessionToken);
    expect(refused).toMatchObject({
      code: 413,
      response: { code: "FILE_USAGE_CAPACITY_EXCEEDED" },
    });
    expect((await fixture.read()).session.status).toBe("open");
    await cleanUpEverythingOwed();
    expect(await savedText()).toBe("first");
    // Another text still replaces the saved one.
    const { rotatedSessionToken: next } = await fixture.save(
      opened,
      second,
      rotatedSessionToken,
    );
    expect(await savedText()).toBe("second");

    await plan.makeRoom(1_000_000);
    expect(await fixture.finish(opened, next)).toMatchObject({
      outcome: "finalized",
    });
  });

  test("a first save finds no room while the same one is being stored, and is answered once it was", async () => {
    const opened = await openBrowser();
    const plan = await limitStorage(0);
    const full = {
      code: 413,
      response: { code: "FILE_USAGE_CAPACITY_EXCEEDED" },
    };
    expect(await fixture.send(opened, first)).toMatchObject(full);
    expect(storedTexts()).toEqual([]);

    await plan.makeRoom(first.byteLength);
    const upload = fixture.store.holdNext({
      method: "PUT",
      keyIncludes: fixture.f.workspaceId,
    });
    const storing = fixture.save(opened, first);
    await upload.reached;
    // The code tells a client that this says nothing about the other request.
    expect(await fixture.send(opened, first)).toMatchObject(full);
    upload.release();
    const stored = await storing;
    expect((await fixture.save(opened, first)).rotatedSessionToken).toBe(
      stored.rotatedSessionToken,
    );
    expect(storedTexts()).toEqual(["first"]);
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
    expect(outcomeOf(late)).toBe(404);
    expect(await owedRemovals()).toEqual([]);
    expect(storedTexts()).not.toContain("second");
    expect((await fixture.read()).session.checkpointSha256Hex).toBe(
      sha256Hex(first),
    );
  });

  /** An earlier server overwrites the file the edit names at that moment. */
  const saveInPlace = async (bytes: Uint8Array) => {
    const { session } = await fixture.read();
    const key =
      [...storedDrafts().keys()].find((stored) =>
        stored.includes(session.checkpointFileId),
      ) ?? panic("The edit names no stored file");
    fixture.store.put(envBase.S3_BUCKET, key, bytes);
    await rootDb
      .update(desktopEditSessions)
      .set({
        checkpointSha256Hex: sha256Hex(bytes),
        checkpointSizeBytes: bytes.byteLength,
      })
      .where(eq(desktopEditSessions.id, session.id));
  };

  test("a save after one that an earlier server wrote in place replaces it", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    await saveInPlace(second);
    expect(await savedText()).toBe("second");

    await fixture.save(opened, third, rotatedSessionToken);
    expect(await savedText()).toBe("third");
    expect(storedTexts()).toEqual(["third"]);
  });

  test("a text an earlier server writes in place outlives the removals already owed", async () => {
    const opened = await openBrowser();
    await fixture.save(opened, first);
    const reopened = await openBrowser();
    await fixture.save(reopened, second);
    await saveInPlace(third);

    // The link's file is owed, and never the one the edit names: an earlier
    // server's cleanup does not ask whether an edit still needs a file.
    const { session } = await fixture.read();
    const owed = await owedRemovals();
    expect(owed).toHaveLength(1);
    expect(owed[0]?.objectKey).not.toContain(session.checkpointFileId);

    await cleanUpWhatIsDue();
    expect(await textAt(reopened.downloadUrl)).toBe("first");
    await cleanUpEverythingOwed();
    expect(await savedText()).toBe("third");
    expect(storedTexts()).toEqual(["third"]);
    expect(await owedRemovals()).toEqual([]);
  });
});
