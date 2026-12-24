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

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  auditLogs,
  desktopEditSessions,
  entityVersions,
  fields,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import {
  hashDesktopEditSessionToken,
  SESSION_TOKEN_TTL_MS,
} from "@/api/lib/desktop-edit-sessions";
import { createFileKey } from "@/api/lib/files/utils";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { observeFinishTails } from "@/api/tests/helpers/finish-tails";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";

import { checkpointDesktopEditSessionHandler } from "./checkpoint-desktop-edit-session";
import { finalizeDesktopEditSessionHandler } from "./finalize-desktop-edit-session";
import openDesktopEditSession from "./open-desktop-edit-session";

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

const prepareEditSession = async ({ base }: { base: Uint8Array }) => {
  const f = storedDocumentConsumerFixture();
  const store = startFakeS3();
  const colleagueId = mintAuthProviderId<"user">();
  const tails = observeFinishTails();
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
            eq(desktopEditSessions.status, "finalized"),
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
      createdAt: new Date(clock.now()),
    });
    await rootDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: f.workspaceId,
      userId: colleagueId,
    });
    const document = await f.addDocument({
      fileName: "Retainer.docx",
      mimeType: DOCX_MIME_TYPE,
    });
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
    store.put(envBase.S3_BUCKET, document.key, base, DOCX_MIME_TYPE);

    const open = async ({
      as,
      onExpiry,
      force,
    }: {
      as: typeof f.userId;
      onExpiry: "expire" | "finalize";
      force?: boolean;
    }) => {
      const opened = await openDesktopEditSession.handler(
        createTestHandlerContext<
          Parameters<typeof openDesktopEditSession.handler>[0]
        >({
          safeDb: f.safeDb,
          scopedDb: f.scopedDb,
          audit: f.recordAuditEvent,
          workspaceId: f.workspaceId,
          session: { activeOrganizationId: f.organizationId },
          user: { id: as },
          body: {
            entityId: document.entityId,
            propertyId: field.propertyId,
            onExpiry,
            ...(force && { force }),
          },
        }),
      );
      return isHttpStatusResponse(opened)
        ? panic("The edit session did not open")
        : opened;
    };
    const send = async (
      { sessionId, sessionToken }: Awaited<ReturnType<typeof open>>,
      bytes: Uint8Array,
      token = sessionToken,
    ) =>
      await checkpointDesktopEditSessionHandler({
        sessionId,
        body: {
          file: new File([new Uint8Array(bytes)], "Retainer.docx", {
            type: DOCX_MIME_TYPE,
          }),
          sessionToken: token,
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
          mimeType: DOCX_MIME_TYPE,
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
    const { session } = await fixture.read();
    // The first writer holds the session row while its upload is in flight.
    const upload = fixture.store.holdNext({
      method: "PUT",
      keyIncludes: session.checkpointFileId,
    });
    const requests = [fixture.save(opened, first), fixture.save(opened, first)];
    await upload.reached;
    upload.release();
    const [one, other] = await Promise.all(requests);

    expect(one?.rotatedSessionToken).toBe(
      other?.rotatedSessionToken ?? panic("A duplicate got no token"),
    );
    const state = await fixture.read();
    expect(state.draftWrites).toBe(1);
    expect(state.session.checkpointSha256Hex).toBe(sha256Hex(first));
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

  test.each(["a new save", "a save sent again"] as const)(
    "refuses %s when access ends while it waits for the lock",
    async (request) => {
      const opened = await openBrowser();
      const { rotatedSessionToken } = await fixture.save(opened, first);
      const before = await fixture.read();
      const { sent } = await rootDb.transaction(async (holder) => {
        await holder
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, fixture.f.workspaceId))
          .for("update");
        const waiting =
          request === "a new save"
            ? fixture.send(opened, second, rotatedSessionToken)
            : fixture.send(opened, first);
        await waitForExternalState({
          description: "the authorized save waits for the matter's row",
          read: async () =>
            (await countHeldLockWaiters(
              async (text) => await holder.execute(sql.raw(text)),
            )) > 0,
        });
        await holder.delete(member).where(eq(member.userId, fixture.f.userId));
        return { sent: waiting };
      });
      expect(await sent).toMatchObject({ code: 403 });
      expect(await fixture.read()).toEqual(before);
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
