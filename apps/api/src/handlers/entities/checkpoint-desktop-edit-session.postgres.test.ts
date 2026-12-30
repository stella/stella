import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { assertProperty } from "@stll/property-testing";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import { member } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  desktopEditSessions,
  documentReviewFindings,
  documentReviewRuns,
  docxSuggestions,
  entities,
  entityVersions,
  workspaces,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import listDocumentReviewRuns from "@/api/handlers/document-reviews/list-runs";
import listDocxSuggestions from "@/api/handlers/docx-suggestions/list";
import rejectPendingDocxSuggestions from "@/api/handlers/docx-suggestions/reject-pending";
import resolveDocxSuggestion from "@/api/handlers/docx-suggestions/resolve";
import revertDocxSuggestion from "@/api/handlers/docx-suggestions/revert";
import renameEntity from "@/api/handlers/entities/rename";
import { deleteEntityVersionHandler } from "@/api/handlers/entities/versions/delete";
import restoreVersion from "@/api/handlers/entities/versions/restore";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  BROWSER_EDIT_LEASE_MS,
  hashDesktopEditSessionToken,
  SESSION_TOKEN_TTL_MS,
} from "@/api/lib/desktop-edit-sessions";
import * as queue from "@/api/lib/document-processing-enqueue";
import type {
  SuggestionDecision,
  SuggestionRefusal,
  SuggestionRejection,
} from "@/api/lib/docx/suggestion-state";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/files/utils";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { prepareEditSession } from "@/api/tests/helpers/desktop-edit-session";
import { docxSuggestionStateFields } from "@/api/tests/helpers/docx-suggestion-state-fields";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";

import { deleteEntitiesHandler } from "./delete";
import { finalizeExpiredDocxDraft } from "./finalize-desktop-edit-session";
import { statusDesktopEditSessionHandler } from "./status-desktop-edit-session";

const clock = createTestClock();
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const TAKEN_OVER = {
  code: 409,
  response: { code: "desktop_edit_session_taken_over" },
};

const draft = async (text: string) =>
  new Uint8Array(
    Result.unwrap(await markdownToStellaDocx(`# Retainer\n\n${text}`)),
  );

const SUGGESTION_VALUES = {
  opPayload: {
    id: "term",
    type: "replaceInBlock",
    blockId: "block-1",
    find: "30 days",
    replace: "45 days",
  },
  severity: "medium",
  area: "payment",
} as const;

/** Its text stays in a document as a clause of its own. */
const CLAUSE = {
  opPayload: {
    id: "interest",
    type: "insertAfterBlock",
    blockId: "block-1",
    text: "Late payment bears interest.",
  },
} as const;

const applied = (...ids: string[]) =>
  JSON.stringify(ids.map((id) => ({ id, appliedMode: "tracked-changes" })));

describe.skipIf(!enabled)("a repeated edit-session request", () => {
  let base: Uint8Array;
  let first: Uint8Array;
  let second: Uint8Array;
  let fixture: Awaited<ReturnType<typeof prepareEditSession>>;
  let analytics: ReturnType<typeof installRecordingAnalytics>;
  let logs: ReturnType<typeof installRecordingLogger>;

  beforeAll(async () => {
    base = await draft("Original terms.");
    first = await draft("First revision.");
    second = await draft("Second revision.");
    expect(new Set([base, first, second].map(sha256Hex)).size).toBe(3);
  });
  beforeEach(async () => {
    setSystemTime(new Date(clock.now()));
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
      setSystemTime();
    }
  });
  afterAll(() => setSystemTime());

  const openBrowser = async () =>
    await fixture.open({ as: fixture.f.userId, onExpiry: "finalize" });

  /** A colleague makes the first version current again, as a new version. */
  const restoreFirstVersion = async () => {
    const { colleagueId, document, f } = fixture;
    const enqueue = spyOn(
      queue,
      "enqueueDocumentProcessingRun",
    ).mockImplementation(
      committedEnqueue("enqueueDocumentProcessingRun", async () => undefined),
    );
    try {
      const restored = await restoreVersion.handler(
        createTestHandlerContext<Parameters<typeof restoreVersion.handler>[0]>({
          safeDb: f.safeDb,
          scopedDb: f.scopedDb,
          audit: f.recordAuditEvent,
          workspaceId: f.workspaceId,
          session: { activeOrganizationId: f.organizationId },
          user: { id: colleagueId },
          params: {
            workspaceId: f.workspaceId,
            entityId: document.entityId,
            versionId: document.entityVersionId,
          },
        }),
      );
      return "versionId" in restored
        ? restored.versionId
        : panic("The older version was not restored");
    } finally {
      enqueue.mockRestore();
    }
  };

  test.each([
    { editor: "the browser", onExpiry: "finalize" },
    { editor: "Word", onExpiry: "expire" },
  ] as const)(
    "reopening in $editor with nothing saved starts from the current version, and the edit can be stored",
    async ({ onExpiry }) => {
      const as = fixture.f.userId;
      const opened = await fixture.open({ as, onExpiry });
      const currentVersionId = await restoreFirstVersion();

      const reopened = await fixture.open({ as, onExpiry });
      expect(reopened).toMatchObject({
        baseVersionNumber: opened.baseVersionNumber + 1,
        newerVersionNumber: null,
        resumedFromCheckpoint: false,
      });
      // A copy made from the older version must not continue under this edit.
      expect(reopened.sessionId).not.toBe(opened.sessionId);
      expect(await fixture.send(opened, second)).toMatchObject({ code: 404 });

      const { rotatedSessionToken } = await fixture.save(reopened, first);
      expect(await fixture.finish(reopened, rotatedSessionToken)).toMatchObject(
        { outcome: "finalized" },
      );
      const sessions = await rootDb
        .select({
          id: desktopEditSessions.id,
          baseVersionId: desktopEditSessions.baseVersionId,
          status: desktopEditSessions.status,
        })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.workspaceId, fixture.f.workspaceId))
        .orderBy(desktopEditSessions.id);
      expect(sessions).toEqual([
        {
          id: opened.sessionId,
          baseVersionId: fixture.document.entityVersionId,
          status: "cancelled",
        },
        {
          id: reopened.sessionId,
          baseVersionId: currentVersionId,
          status: "finalized",
        },
      ]);
    },
  );

  test.each([
    { editor: "the browser", onExpiry: "finalize" },
    { editor: "Word", onExpiry: "expire" },
  ] as const)(
    "reopening in $editor resumes what was saved and names the newer version",
    async ({ onExpiry }) => {
      const as = fixture.f.userId;
      const opened = await fixture.open({ as, onExpiry });
      await fixture.save(opened, first);
      expect(await fixture.open({ as, onExpiry })).toMatchObject({
        newerVersionNumber: null,
        resumedFromCheckpoint: true,
      });
      await restoreFirstVersion();

      expect(await fixture.open({ as, onExpiry })).toMatchObject({
        baseVersionNumber: opened.baseVersionNumber,
        newerVersionNumber: opened.baseVersionNumber + 1,
        resumedFromCheckpoint: true,
        sessionId: opened.sessionId,
      });
      expect((await fixture.read()).storedDraft).toEqual(first);
    },
  );

  test("reopening with nothing saved and no newer version keeps the edit", async () => {
    const opened = await openBrowser();
    expect(await openBrowser()).toMatchObject({
      baseVersionNumber: opened.baseVersionNumber,
      newerVersionNumber: null,
      sessionId: opened.sessionId,
    });
  });

  test("a save, a finish and the status say whether the document is gone or only the edit ended", async () => {
    const answers = async (opened: Awaited<ReturnType<typeof openBrowser>>) => [
      await fixture.send(opened, first),
      await fixture.finish(opened),
      await statusDesktopEditSessionHandler({
        headers: { authorization: `Bearer ${opened.sessionToken}` },
        sessionId: opened.sessionId,
      }),
    ];
    const opened = await openBrowser();
    await restoreFirstVersion();
    const current = await openBrowser();
    const ended = {
      code: 404,
      response: { code: "desktop_edit_session_ended" },
    };
    // Nothing was saved in it, so a finish has nothing left to publish.
    const nothingToPublish = { outcome: "no_changes" };
    expect(await answers(opened)).toMatchObject([
      ended,
      nothingToPublish,
      ended,
    ]);

    await rootDb
      .delete(entities)
      .where(eq(entities.id, fixture.document.entityId));
    const removed = {
      code: 404,
      response: { code: "desktop_edit_session_document_removed" },
    };
    expect(await answers(current)).toMatchObject([removed, removed, removed]);
  });

  test("answers the stored draft and token again without writing", async () => {
    const opened = await openBrowser();
    const stored = await fixture.save(opened, first);
    const before = await fixture.read();
    expect(before.storedDraft).toEqual(first);
    setSystemTime(new Date(clock.now() + 30_000));

    for (const attempt of [1, 2]) {
      const replayed = await fixture.save(opened, first);
      expect(replayed.rotatedSessionToken, `attempt ${attempt}`).toBe(
        stored.rotatedSessionToken,
      );
      expect(replayed.checkpointedAt).toBe(stored.checkpointedAt);
    }

    // Byte for byte the same row: neither the lease nor any time moved.
    expect(await fixture.read()).toEqual(before);

    const next = await fixture.save(opened, second, stored.rotatedSessionToken);
    expect(next.noop).toBe(false);
    expect((await fixture.read()).storedDraft).toEqual(second);
  });

  test("stores concurrent duplicates once and gives both the same token", async () => {
    const opened = await openBrowser();
    // Both requests are accepted before either has stored its file.
    const uploads = [1, 2].map(() =>
      fixture.store.holdNext({
        method: "PUT",
        keyIncludes: fixture.f.workspaceId,
      }),
    );
    const requests = [fixture.save(opened, first), fixture.save(opened, first)];
    await Promise.all(uploads.map(async ({ reached }) => await reached));
    for (const upload of uploads) {
      upload.release();
    }
    const [one, other] = await Promise.all(requests);

    expect(one?.rotatedSessionToken).toBe(
      other?.rotatedSessionToken ?? panic("A duplicate got no token"),
    );
    const state = await fixture.read();
    expect(state.session.checkpointSha256Hex).toBe(sha256Hex(first));
    // One of the two files is the draft, and the other is gone.
    const drafts = [...fixture.store.objects.keys()].filter(
      (path) =>
        path.includes(fixture.f.workspaceId) &&
        !path.endsWith(fixture.document.key),
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toContain(state.session.checkpointFileId);
  });

  test("refuses other content, and a delayed copy, under a consumed token", async () => {
    const opened = await openBrowser();
    const stored = await fixture.save(opened, first);
    expect(await fixture.send(opened, second)).toMatchObject(TAKEN_OVER);
    expect((await fixture.read()).storedDraft).toEqual(first);

    await fixture.save(opened, second, stored.rotatedSessionToken);
    const before = await fixture.read();
    expect(await fixture.send(opened, first)).toMatchObject(TAKEN_OVER);
    expect(await fixture.read()).toEqual(before);
  });

  test("advances the token for unchanged content and retires the oldest one", async () => {
    const opened = await openBrowser();
    const one = await fixture.save(opened, first);
    const two = await fixture.save(opened, first, one.rotatedSessionToken);
    expect(two.noop).toBe(true);
    expect(two.rotatedSessionToken).toMatch(/^[0-9a-f]{64}$/u);
    const tokens = [
      opened.sessionToken,
      one.rotatedSessionToken,
      two.rotatedSessionToken,
    ];
    expect(new Set(tokens).size).toBe(3);

    expect(await fixture.send(opened, first)).toMatchObject(TAKEN_OVER);
    const replayed = await fixture.save(opened, first, one.rotatedSessionToken);
    expect(replayed.rotatedSessionToken).toBe(two.rotatedSessionToken);
  });

  test.each(["same person", "colleague"] as const)(
    "refuses the earlier holder after a take-over by the %s",
    async (holder) => {
      const onExpiry = holder === "colleague" ? "expire" : "finalize";
      const opened = await fixture.open({ as: fixture.f.userId, onExpiry });
      const stored = await fixture.save(opened, first);
      const taken = await fixture.open({
        as: holder === "colleague" ? fixture.colleagueId : fixture.f.userId,
        onExpiry,
        force: holder === "colleague",
      });
      expect(taken.sessionId).toBe(opened.sessionId);
      const before = await fixture.read();

      for (const token of [opened.sessionToken, stored.rotatedSessionToken]) {
        expect(await fixture.send(opened, first, token)).toMatchObject(
          TAKEN_OVER,
        );
        expect(await fixture.finish(opened, token)).toMatchObject(TAKEN_OVER);
      }
      expect(await fixture.read()).toEqual(before);

      // Only the new holder's finish is answered, now and when repeated.
      const finished = await fixture.finish(taken);
      expect(finished).toMatchObject({ outcome: "finalized" });
      expect(await fixture.finish(taken)).toEqual(finished);
      for (const token of [opened.sessionToken, stored.rotatedSessionToken]) {
        expect(await fixture.finish(opened, token)).toMatchObject({
          code: 404,
        });
      }
    },
  );

  test("refuses a token presented for another person's session", async () => {
    const opened = await fixture.open({
      as: fixture.f.userId,
      onExpiry: "expire",
    });
    const stored = await fixture.save(opened, first);
    // The same row under another creator: the token chain names its user.
    await rootDb
      .update(desktopEditSessions)
      .set({ createdBy: fixture.colleagueId })
      .where(eq(desktopEditSessions.id, opened.sessionId));
    expect(await fixture.send(opened, first)).toMatchObject(TAKEN_OVER);

    const colleagues = await prepareEditSession({ base });
    try {
      const other = await colleagues.open({
        as: colleagues.f.userId,
        onExpiry: "expire",
      });
      await colleagues.save(other, first);
      for (const token of [opened.sessionToken, stored.rotatedSessionToken]) {
        expect(await colleagues.send(other, first, token)).toMatchObject(
          TAKEN_OVER,
        );
        expect(await colleagues.finish(other, token)).toMatchObject(TAKEN_OVER);
      }
    } finally {
      await colleagues.dispose();
    }
  });

  test.each([
    ["revoked", 404],
    ["cancelled", 404],
    ["expired", 404],
    ["lease ended", 401],
    ["permission lost", 403],
    ["matter archived", 409],
    ["matter deleting", 409],
  ] as const)(
    "refuses an autosave sent again once the session is over: %s",
    async (ending, code) => {
      const opened = await openBrowser();
      const { rotatedSessionToken } = await fixture.save(opened, first);
      const target = eq(desktopEditSessions.id, opened.sessionId);
      switch (ending) {
        case "revoked":
        case "cancelled":
        case "expired":
          await rootDb
            .update(desktopEditSessions)
            .set({ status: ending, closedAt: new Date(clock.now()) })
            .where(target);
          break;
        case "lease ended":
          await rootDb
            .update(desktopEditSessions)
            .set({ tokenExpiresAt: new Date(clock.now() - 1000) })
            .where(target);
          break;
        case "permission lost":
          await rootDb
            .delete(member)
            .where(
              and(
                eq(member.userId, fixture.f.userId),
                eq(member.organizationId, fixture.f.organizationId),
              ),
            );
          break;
        case "matter archived":
        case "matter deleting":
          await rootDb
            .update(workspaces)
            .set({
              status: ending === "matter archived" ? "archived" : "deleting",
            })
            .where(eq(workspaces.id, fixture.f.workspaceId));
          break;
        default:
          ending satisfies never;
      }
      const before = await fixture.read();
      expect(await fixture.send(opened, first)).toMatchObject({ code });
      const read = spyOn(Blob.prototype, "arrayBuffer");
      try {
        expect(
          await fixture.send(opened, second, rotatedSessionToken),
        ).toMatchObject({ code });
        // The matter's status is only read once the bytes may be stored.
        expect(read.mock.calls).toHaveLength(code === 409 ? 1 : 0);
      } finally {
        read.mockRestore();
      }
      expect(await fixture.read()).toEqual(before);
    },
  );

  type SavedEdit = {
    opened: Awaited<ReturnType<typeof openBrowser>>;
    token: string;
  };

  /** Every step a client sends on an edit, and who sends it. */
  const EDIT_STEPS = {
    "a new save": {
      onExpiry: "finalize",
      by: "holder",
      send: async ({ opened, token }) =>
        await fixture.send(opened, second, token),
    },
    "a save sent again": {
      onExpiry: "finalize",
      by: "holder",
      send: async ({ opened }) => await fixture.send(opened, first),
    },
    "a finish": {
      onExpiry: "finalize",
      by: "holder",
      send: async ({ opened, token }) => await fixture.finish(opened, token),
    },
    "a finish from Word": {
      onExpiry: "expire",
      by: "holder",
      send: async ({ opened, token }) => await fixture.finish(opened, token),
    },
    "a discard": {
      onExpiry: "finalize",
      by: "holder",
      send: async ({ opened, token }) =>
        await fixture.finish(opened, token, "discard"),
    },
    "a release": {
      onExpiry: "expire",
      by: "holder",
      send: async () => await fixture.release(fixture.f.userId),
    },
    "an opening": {
      onExpiry: "finalize",
      by: "colleague",
      send: async () =>
        await fixture.requestOpen({
          as: fixture.colleagueId,
          onExpiry: "finalize",
        }),
    },
    "a reopening": {
      onExpiry: "finalize",
      by: "holder",
      send: async () =>
        await fixture.requestOpen({
          as: fixture.f.userId,
          onExpiry: "finalize",
        }),
    },
    "an approved takeover": {
      onExpiry: "expire",
      by: "holder",
      send: async ({ opened, token }) =>
        await fixture.answerTakeover(opened, token, true),
    },
    "a denied takeover": {
      onExpiry: "expire",
      by: "holder",
      send: async ({ opened, token }) =>
        await fixture.answerTakeover(opened, token, false),
    },
    "a takeover request": {
      onExpiry: "finalize",
      by: "colleague",
      send: async () => await fixture.requestTakeover(fixture.colleagueId),
    },
    "a forced takeover": {
      onExpiry: "expire",
      by: "colleague",
      send: async () =>
        await fixture.requestOpen({
          as: fixture.colleagueId,
          onExpiry: "expire",
          force: true,
        }),
    },
  } as const satisfies Record<
    string,
    {
      onExpiry: "expire" | "finalize";
      by: "holder" | "colleague";
      send: (edit: SavedEdit) => Promise<unknown>;
    }
  >;

  const ONLY_THE_EDIT = [
    "a release",
    "an approved takeover",
    "a denied takeover",
    "a takeover request",
  ];
  /** The steps that do not lock it before they ask for access. */
  const NOT_WAITING_FOR = {
    matter: ONLY_THE_EDIT,
    edit: ["an opening"],
    document: [
      ...ONLY_THE_EDIT,
      "a new save",
      "a save sent again",
      "an opening",
      "a reopening",
      "a forced takeover",
    ],
  };

  test.each(
    Object.entries(EDIT_STEPS).flatMap(([step, sent]) =>
      (["matter", "edit", "document"] as const)
        .filter((lock) => !NOT_WAITING_FOR[lock].includes(step))
        .map((lock) => ({ step, lock, ...sent })),
    ),
  )(
    "refuses $step when access ends while it waits for the $lock",
    async ({ step, lock, by, onExpiry, send }) => {
      const opened = await fixture.open({ as: fixture.f.userId, onExpiry });
      const { rotatedSessionToken } = await fixture.save(opened, first);
      const session = eq(desktopEditSessions.id, opened.sessionId);
      if (step === "a discard") {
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
      }
      if (step === "an approved takeover" || step === "a denied takeover") {
        await rootDb
          .update(desktopEditSessions)
          .set({
            takeoverRequestedBy: fixture.colleagueId,
            takeoverRequestedAt: new Date(clock.now()),
          })
          .where(session);
      }
      const before = await fixture.read();
      const { sent } = await rootDb.transaction(async (holder) => {
        if (lock === "matter") {
          await holder
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.id, fixture.f.workspaceId))
            .for("update");
        } else if (lock === "document") {
          await holder
            .select({ id: entities.id })
            .from(entities)
            .where(eq(entities.id, fixture.document.entityId))
            .for("update");
        } else {
          await holder
            .select({ id: desktopEditSessions.id })
            .from(desktopEditSessions)
            .where(session)
            .for("update");
        }
        const waiting = send({ opened, token: rotatedSessionToken });
        await waitForExternalState({
          description: `the authorized step waits for the ${lock}`,
          read: async () =>
            (await countHeldLockWaiters(
              async (text) => await holder.execute(sql.raw(text)),
            )) > 0,
        });
        await holder
          .delete(member)
          .where(
            eq(
              member.userId,
              by === "holder" ? fixture.f.userId : fixture.colleagueId,
            ),
          );
        return { sent: waiting };
      });
      expect(await sent).toMatchObject({ code: 403 });
      expect(await fixture.read()).toEqual(before);
    },
  );

  test("an approval leaves the edit with its holder once the asker has no access", async () => {
    const opened = await fixture.open({
      as: fixture.f.userId,
      onExpiry: "expire",
    });
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const { session: held } = await fixture.read();
    await fixture.requestTakeover(fixture.colleagueId);
    expect((await fixture.read()).session.takeoverRequestedBy).toBe(
      fixture.colleagueId,
    );
    await rootDb.delete(member).where(eq(member.userId, fixture.colleagueId));

    const NOTHING_PENDING = {
      code: 404,
      response: { message: "No pending takeover request." },
    };
    expect(
      await fixture.answerTakeover(opened, rotatedSessionToken, true),
    ).toMatchObject(NOTHING_PENDING);
    // The same edit as before the request: its holder, token and draft.
    expect((await fixture.read()).session).toEqual(held);
    expect(
      await fixture.answerTakeover(opened, rotatedSessionToken, true),
    ).toMatchObject(NOTHING_PENDING);
    await fixture.save(opened, second, rotatedSessionToken);
  });

  test.each([
    ["save", "lapses", 401, "desktop_edit_session_token_expired"],
    ["save", "ends", 404, "desktop_edit_session_ended"],
    ["save", "is gone", 404, "desktop_edit_session_document_removed"],
    ["save", "is kept", 404, "desktop_edit_session_document_removed"],
    [
      "save",
      "loses its holder",
      403,
      "desktop_edit_session_permission_revoked",
    ],
    ["finish", "lapses", 401, "desktop_edit_session_token_expired"],
    ["finish", "ends", 404, "desktop_edit_session_ended"],
    ["finish", "is gone", 404, "desktop_edit_session_document_removed"],
    ["finish", "is kept", 404, "desktop_edit_session_document_removed"],
    [
      "finish",
      "loses its holder",
      403,
      "desktop_edit_session_permission_revoked",
    ],
  ] as const)(
    "a %s that waits while its edit %s says which it was",
    async (request, change, code, reason) => {
      const opened = await openBrowser();
      const { rotatedSessionToken } = await fixture.save(opened, first);
      const { sent } = await rootDb.transaction(async (holder) => {
        await holder
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, fixture.f.workspaceId))
          .for("update");
        const waiting =
          request === "save"
            ? fixture.send(opened, second, rotatedSessionToken)
            : fixture.finish(opened, rotatedSessionToken);
        await waitForExternalState({
          description: "the authorized request waits for the matter's row",
          read: async () =>
            (await countHeldLockWaiters(
              async (text) => await holder.execute(sql.raw(text)),
            )) > 0,
        });
        switch (change) {
          case "lapses":
            setSystemTime(new Date(clock.now() + 2 * BROWSER_EDIT_LEASE_MS));
            break;
          case "ends":
            await holder
              .update(desktopEditSessions)
              .set({ status: "cancelled", closedAt: new Date(clock.now()) })
              .where(eq(desktopEditSessions.id, opened.sessionId));
            break;
          case "is gone":
            await holder
              .delete(entities)
              .where(eq(entities.id, fixture.document.entityId));
            break;
          case "is kept":
            await holder
              .update(desktopEditSessions)
              .set({
                status: "revoked",
                closedAt: new Date(clock.now()),
                entityId: null,
                baseVersionId: null,
              })
              .where(eq(desktopEditSessions.id, opened.sessionId));
            await holder
              .delete(entities)
              .where(eq(entities.id, fixture.document.entityId));
            break;
          case "loses its holder":
            await holder
              .update(desktopEditSessions)
              .set({
                status: "revoked",
                closedAt: new Date(clock.now()),
                closeReason: "access_removed",
              })
              .where(eq(desktopEditSessions.id, opened.sessionId));
            await holder
              .delete(member)
              .where(eq(member.userId, fixture.f.userId));
            break;
          default:
            change satisfies never;
        }
        return { sent: waiting };
      });
      expect(await sent).toMatchObject({ code, response: { code: reason } });
    },
  );

  test.each([
    ["within a day", "answered"],
    ["after a day", "refused"],
    ["permission lost", "refused"],
    ["version deleted", "refused"],
    ["matter archived", "refused"],
    ["matter deleting", "refused"],
    ["discard", "refused"],
    ["earlier token", "refused"],
  ] as const)("a finish sent again, %s, is %s", async (ending, answer) => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const finished = await fixture.finish(opened, rotatedSessionToken);
    const versionId =
      !isHttpStatusResponse(finished) && finished.outcome === "finalized"
        ? finished.versionId
        : panic("The draft did not become a version");
    setSystemTime(
      new Date(
        clock.now() +
          SESSION_TOKEN_TTL_MS -
          (ending === "after a day" ? 0 : 1000),
      ),
    );
    if (ending === "permission lost") {
      await rootDb.delete(member).where(eq(member.userId, fixture.f.userId));
    }
    if (ending === "matter archived" || ending === "matter deleting") {
      await rootDb
        .update(workspaces)
        .set({ status: ending === "matter archived" ? "archived" : "deleting" })
        .where(eq(workspaces.id, fixture.f.workspaceId));
    }
    if (ending === "version deleted") {
      await rootDb
        .update(entityVersions)
        .set({ deletedAt: new Date(clock.now()) })
        .where(eq(entityVersions.id, versionId));
    }
    const before = await fixture.read();
    const again = await fixture.finish(
      opened,
      ending === "earlier token" ? opened.sessionToken : rotatedSessionToken,
      ending === "discard" ? "discard" : undefined,
    );
    if (answer === "answered") {
      expect(again).toEqual(finished);
    } else {
      expect(again).toMatchObject({ code: 404 });
    }
    expect(await fixture.read()).toEqual(before);
    expect(before.versions).toHaveLength(2);
  });

  test("a document renamed during an edit keeps its new name when the edit is saved under the old one", async () => {
    const { document, f } = fixture;
    const named = async () => {
      const { currentVersionId, name } =
        (await rootDb.query.entities.findFirst({
          where: { id: { eq: document.entityId } },
        })) ?? panic("The document is missing");
      const cells = await rootDb.query.fields.findMany({
        where: {
          entityVersionId: {
            eq: currentVersionId ?? panic("The document has no version"),
          },
        },
      });
      return {
        document: name,
        files: cells.flatMap(({ content }) =>
          content.type === "file" ? [content.fileName] : [],
        ),
      };
    };
    const word = { as: f.userId, onExpiry: "expire" } as const;
    await fixture.open(word);
    await renameEntity.handler(
      createTestHandlerContext<Parameters<typeof renameEntity.handler>[0]>({
        safeDb: f.safeDb,
        scopedDb: f.scopedDb,
        audit: f.recordAuditEvent,
        workspaceId: f.workspaceId,
        session: { activeOrganizationId: f.organizationId },
        user: { id: fixture.colleagueId },
        body: { entityId: document.entityId, name: "Agreement.docx" },
      }),
    );
    const renamed = await named();
    expect(renamed.files).toEqual(["Agreement.docx"]);

    // The computer goes on with its copy, and sends it as "Retainer.docx".
    const reopened = await fixture.open(word);
    const { rotatedSessionToken } = await fixture.save(reopened, first);
    expect(await fixture.finish(reopened, rotatedSessionToken)).toMatchObject({
      outcome: "finalized",
    });

    expect((await fixture.read()).versions).toHaveLength(2);
    expect(await named()).toEqual(renamed);
  });

  test("concurrent finishes publish one version and both name it", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    const [one, other] = await Promise.all([
      fixture.finish(opened, rotatedSessionToken),
      fixture.finish(opened, rotatedSessionToken),
    ]);
    expect(one).toMatchObject({ outcome: "finalized" });
    expect(other).toEqual(one);
    expect((await fixture.read()).versions).toHaveLength(2);
  });

  test.each([
    { leading: "save", ending: "deletion" },
    { leading: "deletion", ending: "deletion" },
    { leading: "save", ending: "withdrawal" },
    { leading: "withdrawal", ending: "withdrawal" },
  ] as const)(
    "a save and the $ending of its document or version at once keep the last accepted text ($leading first)",
    async ({ leading, ending }) => {
      const { colleagueId, document, f, store } = fixture;
      // A version can only be withdrawn while the document has another one.
      const versionId = await restoreFirstVersion();
      const opened = await openBrowser();
      const { rotatedSessionToken } = await fixture.save(opened, first);
      const saveAgain = async () =>
        await fixture.send(opened, second, rotatedSessionToken);
      const withdrawVersion = async (confirmedUnsavedText?: string) =>
        await Result.gen(() =>
          deleteEntityVersionHandler({
            confirmedUnsavedText,
            safeDb: f.safeDb,
            workspaceId: f.workspaceId,
            entityId: document.entityId,
            versionId,
            deletedByUserId: colleagueId,
            recordAuditEvent: f.recordAuditEvent,
            processPromotedVersion: async () => undefined,
          }),
        );
      const deleteDocument = async (confirmedUnsavedText?: string) =>
        await Result.gen(() =>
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
      const end = async (
        confirmedUnsavedText?: string,
      ): Promise<Result<unknown, unknown>> =>
        ending === "deletion"
          ? await deleteDocument(confirmedUnsavedText)
          : await withdrawVersion(confirmedUnsavedText);
      // The answer names the edit, so the text saved after it stays covered.
      const asked = await end();
      const error = asked.isErr() ? asked.error : null;
      const refusal = HandlerError.is(error)
        ? error
        : panic("The saved text was not asked about");
      expect(refusal.code).toBe("unsaved_text_would_end");
      const confirmed =
        refusal.endingText?.confirmation ?? panic("The question has no value");
      // Both start while the edit's row is held, so neither ends before the
      // other has begun.
      const { saving, removing } = await rootDb.transaction(async (holder) => {
        await holder
          .select({ id: desktopEditSessions.id })
          .from(desktopEditSessions)
          .where(eq(desktopEditSessions.id, opened.sessionId))
          .for("update");
        const leader =
          leading === "save"
            ? { saving: saveAgain(), removing: undefined }
            : { saving: undefined, removing: end(confirmed) };
        await waitForExternalState({
          description: `the ${leading} waits for the edit`,
          read: async () =>
            (await countHeldLockWaiters(
              async (text) => await holder.execute(sql.raw(text)),
            )) > 0,
        });
        return {
          saving: leader.saving ?? saveAgain(),
          removing: leader.removing ?? end(confirmed),
        };
      });
      const answer = await saving;
      Result.unwrap(await removing);

      const kept =
        (await rootDb.query.desktopEditSessions.findFirst({
          where: { id: { eq: opened.sessionId } },
        })) ?? panic("The kept draft is missing");
      // Whoever waits for the edit first gets it first.
      expect(isHttpStatusResponse(answer)).toBe(leading !== "save");
      const last = leading === "save" ? second : first;
      expect(kept).toMatchObject({
        status: "revoked",
        ...(ending === "deletion"
          ? {
              closeReason: "document_deleted",
              entityId: null,
              baseVersionId: null,
            }
          : {
              closeReason: "version_withdrawn",
              entityId: document.entityId,
              baseVersionId: versionId,
            }),
        checkpointSha256Hex: sha256Hex(last),
      });
      const key = createFileKey({
        fileId: kept.checkpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
      });
      expect(store.objects.get(`${envBase.S3_BUCKET}/${key}`)?.bytes).toEqual(
        last,
      );
    },
  );

  test("a cancelled draft that never became a version is not called unchanged", async () => {
    const opened = await openBrowser();
    const { rotatedSessionToken } = await fixture.save(opened, first);
    await rootDb
      .update(desktopEditSessions)
      .set({ status: "cancelled", closedAt: new Date(clock.now()) })
      .where(eq(desktopEditSessions.id, opened.sessionId));
    expect(await fixture.finish(opened, rotatedSessionToken)).toMatchObject({
      code: 404,
    });
  });

  test.each([
    {
      editor: "the browser",
      onExpiry: "finalize",
      refusal: { code: "desktop_edit_session_draft_diverged" },
      session: "open",
    },
    {
      editor: "Word",
      onExpiry: "expire",
      refusal: {
        code: "desktop_edit_session_ended",
        message:
          "This file changed in stella while you were editing. Your local copy is preserved.",
      },
      session: "cancelled",
    },
  ] as const)(
    "an older version restored during an edit in $editor stays current, and the edit is kept",
    async ({ onExpiry, refusal, session }) => {
      const { document, f } = fixture;
      const opened = await fixture.open({ as: f.userId, onExpiry });
      const early = await fixture.save(opened, first);
      const restoredId = await restoreFirstVersion();
      const late = await fixture.save(
        opened,
        second,
        early.rotatedSessionToken,
      );

      expect(
        await fixture.finish(opened, late.rotatedSessionToken),
      ).toMatchObject({ code: 409, response: refusal });

      const state = await fixture.read();
      expect(state.session.status).toBe(session);
      expect(state.storedDraft).toEqual(second);
      expect(state.versions.map(({ id }) => id).toSorted()).toEqual(
        [document.entityVersionId, restoredId].toSorted(),
      );
      const entity = await rootDb.query.entities.findFirst({
        where: { id: { eq: document.entityId } },
        columns: { currentVersionId: true },
      });
      expect(entity?.currentVersionId).toBe(restoredId);
      if (session === "open") {
        expect(await openBrowser()).toMatchObject({
          resumedFromCheckpoint: true,
          sessionId: opened.sessionId,
        });
      }
    },
  );

  test("keeps every token out of audits, logs, reports and refusals", async () => {
    const opened = await openBrowser();
    const stored = await fixture.save(opened, first);
    await fixture.save(opened, first);
    const next = await fixture.save(opened, second, stored.rotatedSessionToken);
    const refusals = [
      await fixture.send(opened, first),
      await fixture.finish(opened),
    ];
    const finished = await fixture.finish(opened, next.rotatedSessionToken);
    const repeated = await fixture.finish(opened, next.rotatedSessionToken);
    const { audits, session } = await fixture.read();
    expect(audits.length).toBeGreaterThan(0);

    const written = JSON.stringify({
      analytics: analytics.events,
      audits,
      finished,
      logs: logs.records,
      refusals,
      repeated,
      session,
    });
    for (const token of [
      opened.sessionToken,
      stored.rotatedSessionToken,
      next.rotatedSessionToken,
    ]) {
      expect(written).not.toContain(token);
    }
    const reported = JSON.stringify({
      analytics: analytics.events,
      audits,
      logs: logs.records,
      refusals,
    });
    expect(reported).not.toContain(
      hashDesktopEditSessionToken(next.rotatedSessionToken),
    );
  });
});

describe.skipIf(!enabled)("suggestions accepted in an edit session", () => {
  let base: Uint8Array;
  let first: Uint8Array;
  let second: Uint8Array;
  let fixture: Awaited<ReturnType<typeof prepareEditSession>>;

  beforeAll(async () => {
    base = await draft("Original terms.");
    first = await draft("First revision.");
    second = await draft("Second revision.");
  });
  beforeEach(async () => {
    setSystemTime(new Date(clock.now()));
    fixture = await prepareEditSession({ base });
  });
  afterEach(async () => {
    try {
      await fixture.dispose();
    } finally {
      setSystemTime();
    }
  });

  const openBrowser = async () =>
    await fixture.open({ as: fixture.f.userId, onExpiry: "finalize" });

  const propose = async (
    values: Partial<typeof docxSuggestions.$inferInsert> = {},
  ) => {
    const id = createSafeId<"docxSuggestion">();
    await rootDb.insert(docxSuggestions).values({
      ...SUGGESTION_VALUES,
      id,
      workspaceId: fixture.f.workspaceId,
      entityId: fixture.document.entityId,
      ...values,
    });
    return id;
  };
  const stored = async (id: SafeId<"docxSuggestion">) =>
    (
      await rootDb
        .select()
        .from(docxSuggestions)
        .where(eq(docxSuggestions.id, id))
    ).at(0) ?? panic("The suggestion is missing");
  const context = (as: SafeId<"user"> = fixture.f.userId) => ({
    safeDb: fixture.f.safeDb,
    scopedDb: fixture.f.scopedDb,
    audit: fixture.f.recordAuditEvent,
    workspaceId: fixture.f.workspaceId,
    session: { activeOrganizationId: fixture.f.organizationId },
    user: { id: as },
  });
  type Decision = Parameters<typeof resolveDocxSuggestion.handler>[0]["body"];
  const decide = async (
    suggestionId: SafeId<"docxSuggestion">,
    body: Decision,
    as?: SafeId<"user">,
  ) =>
    await resolveDocxSuggestion.handler(
      createTestHandlerContext<
        Parameters<typeof resolveDocxSuggestion.handler>[0]
      >({
        ...context(as),
        params: { entityId: fixture.document.entityId, suggestionId },
        body,
      }),
    );
  const accept = async (
    id: SafeId<"docxSuggestion">,
    editSessionId?: SafeId<"desktopEditSession">,
    as?: SafeId<"user">,
  ) =>
    await decide(
      id,
      {
        status: "accepted",
        appliedMode: "tracked-changes",
        ...(editSessionId !== undefined && { editSessionId }),
      },
      as,
    );
  const revert = async (
    suggestionId: SafeId<"docxSuggestion">,
    as?: SafeId<"user">,
  ) =>
    await revertDocxSuggestion.handler(
      createTestHandlerContext<
        Parameters<typeof revertDocxSuggestion.handler>[0]
      >({
        ...context(as),
        params: { entityId: fixture.document.entityId, suggestionId },
      }),
    );
  const rejectPending = async (
    ids: SafeId<"docxSuggestion">[],
    as: SafeId<"user">,
  ) =>
    await rejectPendingDocxSuggestions.handler(
      createTestHandlerContext<
        Parameters<typeof rejectPendingDocxSuggestions.handler>[0]
      >({
        ...context(as),
        params: { entityId: fixture.document.entityId },
        body: { suggestionIds: ids },
      }),
    );
  const listFor = async (as: SafeId<"user">) => {
    const listed = await listDocxSuggestions.handler(
      createTestHandlerContext<
        Parameters<typeof listDocxSuggestions.handler>[0]
      >({
        ...context(as),
        params: { entityId: fixture.document.entityId },
        query: {},
      }),
    );
    return isHttpStatusResponse(listed)
      ? panic("The suggestions were not listed")
      : listed.items;
  };
  const holderSeenBy = async (
    as: SafeId<"user">,
    id: SafeId<"docxSuggestion">,
  ) => {
    const item = (await listFor(as)).find((row) => row.id === id);
    return { status: item?.status, draftHolder: item?.draftHolder };
  };
  const saveWith = async (
    opened: Awaited<ReturnType<typeof openBrowser>>,
    bytes: Uint8Array,
    suggestions?: string,
    token = opened.sessionToken,
  ) => await fixture.save(opened, bytes, token, suggestions);

  test("an acceptance is recorded with the version that holds its text", async () => {
    const opened = await openBrowser();
    const [kept, undone, late] = [
      await propose(),
      await propose(),
      await propose(),
    ];
    for (const id of [kept, undone, late]) {
      expect(await accept(id, opened.sessionId)).toEqual({ updated: true });
    }
    expect(await stored(kept)).toMatchObject({
      status: "pending",
      resolvedAt: null,
    });
    expect(await holderSeenBy(fixture.f.userId, kept)).toEqual({
      status: "pending",
      draftHolder: null,
    });
    // From here on a colleague's own decision would be refused.
    expect(await holderSeenBy(fixture.colleagueId, kept)).toEqual({
      status: "pending",
      draftHolder: "other",
    });

    const one = await saveWith(opened, first, applied(kept, undone));
    expect(one.suggestions).toEqual({ type: "recorded", refusedIds: [] });
    expect((await stored(undone)).draftHeldAt).not.toBeNull();
    expect(await holderSeenBy(fixture.f.userId, kept)).toEqual({
      status: "pending",
      draftHolder: "self",
    });
    expect(await holderSeenBy(fixture.colleagueId, kept)).toEqual({
      status: "pending",
      draftHolder: "other",
    });

    // The next save no longer names one: its text was undone.
    const two = await saveWith(
      opened,
      second,
      applied(kept),
      one.rotatedSessionToken,
    );
    expect((await stored(undone)).draftHeldAt).toBeNull();
    const finished = await fixture.finish(opened, two.rotatedSessionToken);
    expect(finished).toMatchObject({ outcome: "finalized" });

    const decided = await stored(kept);
    expect(decided).toMatchObject({
      status: "accepted",
      appliedMode: "tracked-changes",
      resolvedByUserId: fixture.f.userId,
    });
    for (const id of [undone, late]) {
      expect((await stored(id)).status).toBe("pending");
      expect(await holderSeenBy(fixture.f.userId, id)).toEqual({
        status: "pending",
        draftHolder: null,
      });
    }
    setSystemTime(new Date(clock.now() + 1000));
    expect(await fixture.finish(opened, two.rotatedSessionToken)).toEqual(
      finished,
    );
    expect(await stored(kept)).toEqual(decided);
  });

  test("a save keeps its text whatever its list says", async () => {
    const opened = await openBrowser();
    const elsewhere = await fixture.f.addDocument({
      fileName: "Annex.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const other = storedDocumentConsumerFixture();
    try {
      await other.seed();
      const otherDocument = await other.addDocument({
        fileName: "Retainer.docx",
        mimeType: DOCX_MIME_TYPE,
      });
      const mine = await propose();
      // Its acceptance has not arrived, or never will: the save names it.
      const early = await propose();
      const decided = await propose(docxSuggestionStateFields("rejected"));
      const inAnnex = await propose({
        entityId: elsewhere.entityId,
        editSessionId: opened.sessionId,
      });
      const otherTenant = await propose({
        workspaceId: other.workspaceId,
        entityId: otherDocument.entityId,
        editSessionId: opened.sessionId,
      });
      const unknown = createSafeId<"docxSuggestion">();
      expect(await accept(mine, opened.sessionId)).toEqual({ updated: true });
      const foreign = [decided, inAnnex, otherTenant, unknown];
      const before = await Promise.all(foreign.slice(0, -1).map(stored));

      const saved = await saveWith(
        opened,
        first,
        applied(mine, early, ...foreign),
      );
      expect(saved.suggestions).toEqual({
        type: "recorded",
        refusedIds: foreign,
      });
      expect((await fixture.read()).storedDraft).toEqual(first);
      expect((await stored(mine)).draftHeldAt).not.toBeNull();
      expect(await stored(early)).toMatchObject({
        status: "pending",
        appliedMode: "tracked-changes",
        editSessionId: opened.sessionId,
      });
      expect(await Promise.all(foreign.slice(0, -1).map(stored))).toEqual(
        before,
      );

      const next = await saveWith(
        opened,
        second,
        "[not a list",
        saved.rotatedSessionToken,
      );
      expect(next.suggestions).toEqual({ type: "unreadable" });
      expect((await fixture.read()).storedDraft).toEqual(second);
      expect(
        await fixture.finish(opened, next.rotatedSessionToken),
      ).toMatchObject({
        outcome: "finalized",
      });
      expect((await stored(mine)).status).toBe("pending");
      expect(await Promise.all(foreign.slice(0, -1).map(stored))).toEqual(
        before,
      );
    } finally {
      await other.dispose();
    }
  });

  test("a save sent again answers its list once and refuses another one", async () => {
    const opened = await openBrowser();
    const [mine, other] = [await propose(), await propose()];
    await accept(mine, opened.sessionId);
    await accept(other, opened.sessionId);
    const unknown = createSafeId<"docxSuggestion">();
    const saved = await saveWith(opened, first, applied(mine, unknown));
    const row = await stored(mine);
    setSystemTime(new Date(clock.now() + 30_000));

    expect(await saveWith(opened, first, applied(mine, unknown))).toMatchObject(
      {
        noop: true,
        rotatedSessionToken: saved.rotatedSessionToken,
        suggestions: { type: "recorded", refusedIds: [unknown] },
      },
    );
    expect(await stored(mine)).toEqual(row);
    for (const list of [applied(mine, other), applied(), undefined]) {
      expect(
        await fixture.send(opened, first, opened.sessionToken, list),
      ).toMatchObject(TAKEN_OVER);
    }
    expect((await stored(other)).draftHeldAt).toBeNull();

    // The same bytes under the current token carry the newer list.
    const next = await saveWith(
      opened,
      first,
      applied(mine, other),
      saved.rotatedSessionToken,
    );
    expect(next.noop).toBe(true);
    expect((await stored(other)).draftHeldAt).not.toBeNull();
    const heldIds = [mine, other].toSorted();
    expect(
      (await fixture.read()).audits.flatMap(({ changes }) =>
        changes !== null && "heldSuggestionIds" in changes
          ? [changes["heldSuggestionIds"]]
          : [],
      ),
    ).toEqual([
      { old: [], new: [mine] },
      { old: [mine], new: heldIds },
    ]);
  });

  test("an acceptance that names no session is recorded at once", async () => {
    const opened = await openBrowser();
    const [mine, claimed] = [await propose(), await propose()];
    const accepted = {
      status: "accepted",
      appliedMode: "tracked-changes",
      resolvedByUserId: fixture.f.userId,
      editSessionId: null,
      draftHeldAt: null,
    } as const;
    // The client says neither which session it edits in nor, on a save, what
    // its document holds.
    expect(await accept(mine)).toEqual({ updated: true });
    expect(await stored(mine)).toMatchObject(accepted);
    await accept(claimed, opened.sessionId);
    expect(await accept(claimed)).toEqual({ updated: true });
    expect(await stored(claimed)).toMatchObject(accepted);
    const decided = [await stored(mine), await stored(claimed)];

    const saved = await saveWith(opened, first);
    expect(saved.suggestions).toEqual({ type: "absent" });
    await fixture.finish(opened, saved.rotatedSessionToken);
    expect([await stored(mine), await stored(claimed)]).toEqual(decided);
  });

  test("a save that lists nothing leaves its claims open", async () => {
    const opened = await openBrowser();
    const mine = await propose();
    await accept(mine, opened.sessionId);
    const saved = await saveWith(opened, first);
    expect(saved.suggestions).toEqual({ type: "absent" });
    await fixture.finish(opened, saved.rotatedSessionToken);
    expect(await holderSeenBy(fixture.colleagueId, mine)).toEqual({
      status: "pending",
      draftHolder: null,
    });
  });

  test("an acceptance in a shared room stays out of a lapsed draft", async () => {
    const opened = await openBrowser();
    const [drafted, shared] = [await propose(), await propose()];
    await accept(drafted, opened.sessionId);
    await saveWith(opened, first, applied(drafted));
    const lapsed = new Date(clock.now() + SESSION_TOKEN_TTL_MS + 1000);
    setSystemTime(lapsed);

    // A room has no edit session to name.
    expect(await accept(shared)).toEqual({ updated: true });
    const decided = await stored(shared);
    expect(decided).toMatchObject({ status: "accepted", editSessionId: null });
    // The draft still holds this one, and is what accepts it.
    expect(await accept(drafted)).toEqual({
      updated: false,
      reason: "held_in_draft",
    });
    expect(await publishExpired(opened.sessionId, lapsed)).toMatchObject({
      outcome: "finalized",
    });
    expect((await stored(drafted)).status).toBe("accepted");
    expect(await stored(shared)).toEqual(decided);
  });

  test.each(["cancelled", "revoked", "deleted"] as const)(
    "a %s session offers the suggestion again",
    async (ending) => {
      const opened = await openBrowser();
      const mine = await propose();
      await accept(mine, opened.sessionId);
      await saveWith(opened, first, applied(mine));
      const colleague = fixture.colleagueId;
      const taken = { updated: false, reason: "applied_by_other" } as const;
      expect(await decide(mine, { status: "rejected" }, colleague)).toEqual(
        taken,
      );
      expect(await accept(mine, undefined, colleague)).toEqual(taken);
      const unknown = createSafeId<"docxSuggestion">();
      expect(await rejectPending([mine, unknown], colleague)).toEqual({
        rejectedIds: [],
        refused: [
          { id: mine, reason: "applied_by_other" },
          { id: unknown, reason: "not_found" },
        ],
        ownDraftText: "none",
      });

      const session = eq(desktopEditSessions.id, opened.sessionId);
      if (ending === "deleted") {
        await rootDb.delete(desktopEditSessions).where(session);
      } else {
        await rootDb
          .update(desktopEditSessions)
          .set({ status: ending, closedAt: new Date(clock.now()) })
          .where(session);
      }
      for (const reader of [fixture.f.userId, colleague]) {
        expect(await holderSeenBy(reader, mine)).toEqual({
          status: "pending",
          draftHolder: null,
        });
      }
      expect(await accept(mine, opened.sessionId)).toEqual({
        updated: false,
        reason: "session_ended",
      });
      // It is pending already, whatever session it still names.
      expect(await revert(mine)).toEqual({
        updated: false,
        reason: "already_open",
      });
      expect(await decide(mine, { status: "rejected" }, colleague)).toEqual({
        updated: true,
        ownDraftText: "none",
      });
    },
  );

  const publishExpired = async (
    sessionId: SafeId<"desktopEditSession">,
    now: Date,
  ) => {
    const session =
      (await rootDb.query.desktopEditSessions.findFirst({
        where: { id: { eq: sessionId } },
      })) ?? panic("The edit session is missing");
    return await finalizeExpiredDocxDraft(
      {
        sessionId,
        tokenHash: session.sessionTokenHash,
        type: "expiry",
        cutoff: now,
        signal: new AbortController().signal,
      },
      rootDb,
    );
  };

  test("a lapsed draft keeps what it holds until it is published", async () => {
    const opened = await openBrowser();
    const [mine, late] = [await propose(), await propose()];
    const colleague = fixture.colleagueId;
    await accept(mine, opened.sessionId);
    await saveWith(opened, first, applied(mine));
    const lapsed = new Date(clock.now() + SESSION_TOKEN_TTL_MS + 1000);
    setSystemTime(lapsed);

    const taken = { updated: false, reason: "applied_by_other" } as const;
    expect(await decide(mine, { status: "rejected" }, colleague)).toEqual(
      taken,
    );
    expect(await rejectPending([mine], colleague)).toMatchObject({
      rejectedIds: [],
    });
    expect(await revert(mine, colleague)).toEqual(taken);
    expect(await holderSeenBy(colleague, mine)).toEqual({
      status: "pending",
      draftHolder: "other",
    });
    // The owner may still resume the draft, so this joins it as well.
    expect(await accept(late, opened.sessionId)).toEqual({ updated: true });
    expect(await stored(late)).toMatchObject({
      status: "pending",
      editSessionId: opened.sessionId,
    });

    expect(await publishExpired(opened.sessionId, lapsed)).toMatchObject({
      outcome: "finalized",
    });
    expect((await stored(mine)).status).toBe("accepted");
    expect((await stored(late)).status).toBe("pending");
  });

  test("a held suggestion decided without clearing its hold stays decided", async () => {
    const opened = await openBrowser();
    const mine = await propose();
    await accept(mine, opened.sessionId);
    const saved = await saveWith(opened, first, applied(mine));
    // How a server decides that does not know the hold, during a release.
    await rootDb
      .update(docxSuggestions)
      .set({
        status: "accepted",
        appliedMode: "direct",
        resolvedByUserId: fixture.f.userId,
        resolvedAt: new Date(clock.now()),
      })
      .where(eq(docxSuggestions.id, mine));
    const decided = await stored(mine);
    expect(decided.draftHeldAt).not.toBeNull();

    const next = await saveWith(
      opened,
      second,
      applied(mine),
      saved.rotatedSessionToken,
    );
    expect(next.suggestions).toEqual({ type: "recorded", refusedIds: [mine] });
    await fixture.finish(opened, next.rotatedSessionToken);
    expect(await stored(mine)).toEqual(decided);
    expect(await revert(mine)).toEqual({ updated: true });
    expect(await stored(mine)).toMatchObject({
      status: "pending",
      editSessionId: null,
      draftHeldAt: null,
    });
  });

  test("accepting a held suggestion again keeps it in the draft", async () => {
    const opened = await openBrowser();
    const mine = await propose();
    await accept(mine, opened.sessionId);
    const saved = await saveWith(opened, first, applied(mine));
    const row = await stored(mine);
    setSystemTime(new Date(clock.now() + 1000));
    expect(await accept(mine, opened.sessionId)).toEqual({ updated: true });
    expect(await stored(mine)).toEqual(row);
    await fixture.finish(opened, saved.rotatedSessionToken);
    expect((await stored(mine)).status).toBe("accepted");
  });

  test("a save without a suggestion opens it to everyone", async () => {
    const opened = await openBrowser();
    const [undone, rejected] = [await propose(), await propose()];
    const colleague = fixture.colleagueId;
    await accept(undone, opened.sessionId);
    await accept(rejected, opened.sessionId);
    const saved = await saveWith(opened, first, applied(undone, rejected));
    // The stored draft would still publish their text.
    const inDraft = { updated: false, reason: "held_in_draft" } as const;
    expect(await revert(undone)).toEqual(inDraft);
    expect(await decide(rejected, { status: "rejected" })).toEqual(inDraft);

    const next = await saveWith(
      opened,
      second,
      applied(),
      saved.rotatedSessionToken,
    );
    expect(await stored(undone)).toMatchObject({
      status: "pending",
      appliedMode: null,
      editSessionId: null,
      draftHeldAt: null,
    });
    expect(await decide(undone, { status: "rejected" }, colleague)).toEqual({
      updated: true,
      ownDraftText: "none",
    });
    expect(await decide(rejected, { status: "rejected" })).toEqual({
      updated: true,
      ownDraftText: "none",
    });
    await fixture.finish(opened, next.rotatedSessionToken);
    for (const id of [undone, rejected]) {
      expect(await stored(id)).toMatchObject({
        status: "rejected",
        appliedMode: null,
      });
    }
  });

  test("a suggestion ends accepted exactly when its text is published", async () => {
    const which = fc.integer({ min: 0, max: 2 });
    let revision = 0;
    let elapsed = 0;
    await assertProperty(
      "a suggestion ends accepted exactly when its text is published",
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({
              // A room or an agent accepts without naming a session.
              type: fc.constantFrom(
                "accept",
                "accept-unnamed",
                "reject",
                "revert",
              ),
              which,
            }),
            fc.record({
              type: fc.constantFrom("colleague-reject", "colleague-revert"),
              which,
            }),
            fc.record({
              type: fc.constant("save"),
              contains: fc.uniqueArray(which),
            }),
            fc.record({ type: fc.constantFrom("lapse", "resume") }),
          ),
          { minLength: 3, maxLength: 12 },
        ),
        fc.constantFrom("finish", "expire", "cancel"),
        async (steps, ending) => {
          const pass = (milliseconds: number) => {
            elapsed += milliseconds;
            const now = new Date(clock.now() + elapsed);
            setSystemTime(now);
            return now;
          };
          pass(1000);
          const colleague = fixture.colleagueId;
          const clause = await propose(CLAUSE);
          const ids = [await propose(), await propose(), clause];
          const at = (index: number) =>
            ids.at(index) ?? panic("A generated suggestion is missing");
          let opened = await openBrowser();
          let token = opened.sessionToken;
          // Kept from the rules alone, never read back from the handlers.
          type Place = "free" | "claimed" | "held" | "accepted" | "rejected";
          type Actor = "self" | "colleague";
          const places = new Map<SafeId<"docxSuggestion">, Place>(
            ids.map((id) => [id, "free"]),
          );
          /** A session counts while its lease runs or a draft is stored. */
          const session = { live: true, saved: false };
          const held = () =>
            ids.filter((id) => places.get(id) === "held").toSorted();
          const freeClaims = () => {
            for (const [id, place] of places) {
              if (place === "claimed") {
                places.set(id, "free");
              }
            }
          };
          const resume = async () => {
            const resumed = await openBrowser();
            const continues = session.live || session.saved;
            expect(resumed.sessionId === opened.sessionId).toBe(continues);
            if (!continues) {
              expect(held()).toEqual([]);
              freeClaims();
              session.saved = false;
            }
            session.live = true;
            opened = resumed;
            token = resumed.sessionToken;
            return resumed;
          };
          const placeOf = (id: SafeId<"docxSuggestion">): Place => {
            const place = places.get(id) ?? panic("An unknown suggestion");
            return place === "claimed" && !session.live && !session.saved
              ? "free"
              : place;
          };
          const isDecided = (place: Place | undefined) =>
            place === "accepted" || place === "rejected";
          const refusal = (reason: SuggestionRefusal) =>
            ({ updated: false, reason }) as const;
          const expectAccept = (
            id: SafeId<"docxSuggestion">,
          ): SuggestionDecision => {
            if (!session.live && !session.saved) {
              return refusal("session_ended");
            }
            const place = placeOf(id);
            if (isDecided(place)) {
              return refusal("decided");
            }
            if (place === "free") {
              places.set(id, "claimed");
            }
            return { updated: true };
          };
          const expectUnnamedAccept = (
            id: SafeId<"docxSuggestion">,
          ): SuggestionDecision => {
            const place = placeOf(id);
            if (isDecided(place)) {
              return refusal("decided");
            }
            if (place === "held") {
              return refusal("held_in_draft");
            }
            places.set(id, "accepted");
            return { updated: true };
          };
          const expectReject = (
            id: SafeId<"docxSuggestion">,
            by: Actor,
          ): SuggestionRejection => {
            const place = placeOf(id);
            if (isDecided(place)) {
              return refusal("decided");
            }
            if (by === "colleague" && place !== "free") {
              return refusal("applied_by_other");
            }
            if (place === "held") {
              return refusal("held_in_draft");
            }
            places.set(id, "rejected");
            // The colleague never learns that somebody has a draft.
            const mayContain = by === "self" && session.saved && id === clause;
            return {
              updated: true,
              ownDraftText: mayContain ? "possible" : "none",
            };
          };
          const expectRevert = (
            id: SafeId<"docxSuggestion">,
            by: Actor,
          ): SuggestionDecision => {
            const place = placeOf(id);
            if (place === "free") {
              return refusal("already_open");
            }
            if (!isDecided(place)) {
              if (by === "colleague") {
                return refusal("applied_by_other");
              }
              if (place === "held") {
                return refusal("held_in_draft");
              }
            }
            places.set(id, "free");
            return { updated: true };
          };

          const step = async (event: (typeof steps)[number]) => {
            switch (event.type) {
              case "accept": {
                const id = at(event.which);
                expect(await accept(id, opened.sessionId)).toEqual(
                  expectAccept(id),
                );
                return;
              }
              case "accept-unnamed": {
                const id = at(event.which);
                expect(await accept(id)).toEqual(expectUnnamedAccept(id));
                return;
              }
              case "reject":
              case "colleague-reject": {
                const id = at(event.which);
                const own = event.type === "reject";
                expect(
                  await decide(
                    id,
                    { status: "rejected" },
                    own ? undefined : colleague,
                  ),
                ).toEqual(expectReject(id, own ? "self" : "colleague"));
                return;
              }
              case "revert":
              case "colleague-revert": {
                const id = at(event.which);
                const own = event.type === "revert";
                expect(await revert(id, own ? undefined : colleague)).toEqual(
                  expectRevert(id, own ? "self" : "colleague"),
                );
                return;
              }
              case "save": {
                revision += 1;
                const listed = event.contains.map(at);
                const saved = await fixture.send(
                  opened,
                  await draft(`Revision ${revision}.`),
                  token,
                  applied(...listed),
                );
                // A lapsed session stores nothing until it is resumed.
                expect(isHttpStatusResponse(saved)).toBe(!session.live);
                if (isHttpStatusResponse(saved)) {
                  return;
                }
                session.saved = true;
                token = saved.rotatedSessionToken;
                expect(saved.suggestions).toEqual({
                  type: "recorded",
                  // Only a decided one may be refused; nobody else edits.
                  refusedIds: listed.filter((id) => isDecided(places.get(id))),
                });
                // The text of a decided one stays as the person's own edit.
                for (const id of ids) {
                  if (!isDecided(places.get(id))) {
                    places.set(id, listed.includes(id) ? "held" : "free");
                  }
                }
                return;
              }
              case "lapse":
                pass(SESSION_TOKEN_TTL_MS + 1000);
                session.live = false;
                return;
              case "resume": {
                const { heldSuggestions } = await resume();
                expect(heldSuggestions.map(({ id }) => id)).toEqual(held());
                return;
              }
              default:
                event satisfies never;
                panic("Unhandled step");
            }
          };
          for (const event of steps) {
            await step(event);
            expect(
              (await listFor(fixture.f.userId))
                .filter(({ draftHolder }) => draftHolder === "self")
                .map(({ id }) => id)
                .toSorted(),
            ).toEqual(held());
          }

          switch (ending) {
            case "finish":
              await fixture.finish(await resume());
              break;
            case "expire":
              await publishExpired(
                opened.sessionId,
                pass(SESSION_TOKEN_TTL_MS + 1000),
              );
              break;
            case "cancel":
              break;
            default:
              ending satisfies never;
              panic("Unhandled ending");
          }
          await rootDb
            .update(desktopEditSessions)
            .set({ status: "cancelled", closedAt: new Date(clock.now()) })
            .where(
              and(
                eq(desktopEditSessions.entityId, fixture.document.entityId),
                eq(desktopEditSessions.status, "open"),
              ),
            );
          for (const id of ids) {
            const place = places.get(id);
            const { status } = await stored(id);
            if (place === "accepted" || place === "rejected") {
              expect(status).toBe(place);
            } else {
              const published = place === "held" && ending !== "cancel";
              expect(status).toBe(published ? "accepted" : "pending");
            }
          }
          await rootDb
            .delete(docxSuggestions)
            .where(eq(docxSuggestions.entityId, fixture.document.entityId));
        },
      ),
      { numRuns: 8 },
    );
  });

  test("a resumed draft names what it holds", async () => {
    const opened = await openBrowser();
    const [mine, unsaved] = [await propose(), await propose()];
    await accept(mine, opened.sessionId);
    await accept(unsaved, opened.sessionId);
    await saveWith(opened, first, applied(mine));
    const resumed = await openBrowser();
    expect(resumed).toMatchObject({
      resumedFromCheckpoint: true,
      sessionId: opened.sessionId,
      heldSuggestions: [{ id: mine, appliedMode: "tracked-changes" }],
    });
  });

  test("the review finding follows the draft and is decided once", async () => {
    const { f, document } = fixture;
    const version =
      (await rootDb.query.entityVersions.findFirst({
        where: { entityId: { eq: document.entityId } },
      })) ?? panic("The document has no version");
    const runId = createSafeId<"documentReviewRun">();
    const findingId = createSafeId<"documentReviewFinding">();
    const positionId = Bun.randomUUIDv7();
    const target = {
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      entityId: document.entityId,
      fileFieldId: document.fieldId,
      entityVersionId: version.id,
    };
    await rootDb.insert(documentReviewRuns).values({
      ...target,
      id: runId,
      contentSha256: sha256Hex(base),
      basis: {
        playbook: {
          definitionId: null,
          versionId: null,
          provenance: "ephemeral",
          definitionSnapshot: {
            name: "Payment terms",
            positions: { version: 3, items: [] },
          },
        },
        perspective: { type: "party", role: "Purchaser", name: null },
        references: [],
      },
      status: "completed",
      startedAt: new Date(clock.now()),
      finishedAt: new Date(clock.now()),
      total: 1,
      completed: 1,
      requestedBy: f.userId,
    });
    await rootDb.insert(documentReviewFindings).values({
      ...target,
      id: findingId,
      runId,
      positionId,
      positionTitle: "Payment term",
      outcome: "deviation",
      payload: {
        finding: {
          positionId,
          issue: "Payment term",
          severity: "blocker",
          standardSource: "reference",
          verdict: "deviation",
          delta: { kind: "language" },
          extracted: null,
          rationale: null,
          citations: [],
          fix: {
            kind: "replaceInBlock",
            blockId: "block-1",
            find: "30 days",
            replace: "45 days",
          },
        },
      },
    });
    const readReview = async (as?: SafeId<"user">) => {
      const listed = await listDocumentReviewRuns.handler(
        createTestHandlerContext<
          Parameters<typeof listDocumentReviewRuns.handler>[0]
        >({
          ...context(as),
          query: {
            entityId: document.entityId,
            fileFieldId: document.fieldId,
            includeLatest: true,
          },
        }),
      );
      if (isHttpStatusResponse(listed)) {
        return panic("The review runs were not listed");
      }
      return {
        counts: listed.items.at(0)?.decisionCounts,
        decision: listed.latest?.findings.at(0)?.decision,
      };
    };
    const open = {
      counts: { open: 1, accepted: 0, dismissed: 0 },
      decision: "open",
    } as const;
    const accepted = {
      counts: { open: 0, accepted: 1, dismissed: 0 },
      decision: "accepted",
    } as const;
    const findingAudits = async () =>
      (await fixture.read()).audits.filter(
        ({ resourceId }) => resourceId === runId,
      );

    const opened = await openBrowser();
    const mine = await propose({ originReviewFindingId: findingId });
    await accept(mine, opened.sessionId);
    expect(await readReview()).toEqual(open);
    const saved = await saveWith(opened, first, applied(mine));
    expect(await readReview()).toEqual(accepted);
    // Someone else reads it as undecided until a version holds the text.
    expect(await readReview(fixture.colleagueId)).toEqual(open);
    expect(await findingAudits()).toHaveLength(0);
    const finding = async () =>
      (
        await rootDb
          .select()
          .from(documentReviewFindings)
          .where(eq(documentReviewFindings.id, findingId))
      ).at(0);
    expect(await finding()).toMatchObject({ decision: "open" });

    for (const _attempt of [1, 2]) {
      expect(
        await fixture.finish(opened, saved.rotatedSessionToken),
      ).toMatchObject({
        outcome: "finalized",
      });
    }
    expect(await readReview()).toEqual(accepted);
    expect(await finding()).toMatchObject({
      decision: "accepted",
      applicationStatus: "applied",
      decidedBy: f.userId,
    });
    expect(await findingAudits()).toHaveLength(1);
  });

  test("an acceptance during a finish waits for it and is not recorded", async () => {
    const opened = await openBrowser();
    const [held, late] = [await propose(), await propose()];
    await accept(held, opened.sessionId);
    const saved = await saveWith(opened, first, applied(held));
    const outcome = await rootDb.transaction(async (tx) => {
      await tx
        .select({ id: desktopEditSessions.id })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.id, opened.sessionId))
        .for("update");
      const deciding = accept(late, opened.sessionId);
      await waitForExternalState({
        description: "the acceptance waits for the session's row",
        read: async () =>
          (await countHeldLockWaiters(
            async (text) => await tx.execute(sql.raw(text)),
          )) > 0,
      });
      await tx
        .update(desktopEditSessions)
        .set({ status: "cancelled", closedAt: new Date(clock.now()) })
        .where(eq(desktopEditSessions.id, opened.sessionId));
      return { deciding };
    });
    expect(await outcome.deciding).toEqual({
      updated: false,
      reason: "session_ended",
    });
    expect(await stored(late)).toMatchObject({
      status: "pending",
      editSessionId: null,
    });
    expect(
      await fixture.finish(opened, saved.rotatedSessionToken),
    ).toMatchObject({ code: 404 });
    expect((await stored(held)).status).toBe("pending");
  });
});
