import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { DOCX_MAX_INPUT_BYTES, ZipArchive } from "@stll/docx-core/zip";

import { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createDraftDownload } from "@/api/handlers/entities/recovery-drafts/download";
import listDrafts from "@/api/handlers/entities/recovery-drafts/list";
import uploadVersion from "@/api/handlers/entities/versions/upload";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { READ_ONLY_DOCX_MESSAGE } from "@/api/lib/entity-versions/docx-edit-check";
import { logger } from "@/api/lib/observability/logger";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { expireDesktopEditSessions } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { prepareEditSession } from "@/api/tests/helpers/desktop-edit-session";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const WORD_XML = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const BOX_TEXT = `<w:txbxContent><w:p><w:r><w:t>Boxed</w:t></w:r></w:p></w:txbxContent>`;
const OLD_BOX = `<w:r><w:pict xmlns:v="urn:schemas-microsoft-com:vml"><v:shape style="width:90pt;height:40pt"><v:textbox>${BOX_TEXT}</v:textbox></v:shape></w:pict></w:r>`;
const NEW_BOX = `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="900000" cy="400000"/><wp:docPr id="7" name="Box"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:cNvSpPr txBox="1"/><wps:spPr/><wps:txbx>${BOX_TEXT}</wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

const docx = async (text: string, content = "") => {
  const plain = Result.unwrap(
    await markdownToStellaDocx(`# Retainer\n\n${text}`),
  );
  const zip = await ZipArchive.read(new Uint8Array(plain).buffer);
  const part =
    zip.entry("word/document.xml") ?? panic("The document has no main part");
  zip.set(
    "word/document.xml",
    (await part.text()).replace(
      /<w:body>/u,
      () => `<w:body><w:p xmlns:w="${WORD_XML}">${content}</w:p>`,
    ),
  );
  return new Uint8Array(await zip.generate());
};

const readOnlyDocx = async () =>
  await docx(
    "Thirty days",
    `<w:hyperlink w:anchor="a">${OLD_BOX}</w:hyperlink>`,
  );

type EditFixture = Awaited<ReturnType<typeof prepareEditSession>>;

const stored = async ({ document, f }: EditFixture) => {
  const [entity] = await rootDb
    .select({ currentVersionId: entities.currentVersionId })
    .from(entities)
    .where(eq(entities.id, document.entityId));
  return {
    currentVersionId: entity?.currentVersionId,
    versions: await rootDb.$count(
      entityVersions,
      eq(entityVersions.entityId, document.entityId),
    ),
    sessions: await rootDb
      .select()
      .from(desktopEditSessions)
      .where(eq(desktopEditSessions.workspaceId, f.workspaceId)),
  };
};

/** The audit rows that give this reason. */
const auditReasons = async ({ f }: EditFixture, reason: string) => {
  const audits = await rootDb
    .select({ metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(eq(auditLogs.workspaceId, f.workspaceId));
  return audits.filter(({ metadata }) => metadata?.["reason"] === reason);
};

/** A newer version of the document, which holds the same file. */
const addVersion = async ({ document, f }: EditFixture) => {
  const [field = panic("The document has no file")] = await rootDb
    .select()
    .from(fields)
    .where(eq(fields.id, document.fieldId));
  const versionId = createSafeId<"entityVersion">();
  await rootDb.insert(entityVersions).values({
    id: versionId,
    entityId: document.entityId,
    workspaceId: f.workspaceId,
    versionNumber: 2,
  });
  await rootDb.insert(fields).values({
    ...field,
    id: createSafeId<"field">(),
    entityVersionId: versionId,
  });
  await rootDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, document.entityId));
};

/** An edit that began before the document was checked. */
const openedEarlier = async (later?: Uint8Array) => {
  const fixture = await prepareEditSession({ base: await docx("Thirty days") });
  const opened = await fixture.open({
    as: fixture.f.userId,
    onExpiry: "finalize",
  });
  fixture.store.put(
    envBase.S3_BUCKET,
    fixture.document.key,
    later ?? (await readOnlyDocx()),
    DOCX_MIME_TYPE,
  );
  const text = await docx("Forty days");
  const saved = await fixture.save(opened, text);
  return { fixture, opened, token: saved.rotatedSessionToken, text };
};

const UNAVAILABLE = {
  gone: ({ document, store }: EditFixture) => {
    store.objects.delete(`${envBase.S3_BUCKET}/${document.key}`);
  },
  "too large": ({ document, store }: EditFixture) => {
    store.put(
      envBase.S3_BUCKET,
      document.key,
      new Uint8Array(DOCX_MAX_INPUT_BYTES + 1),
      DOCX_MIME_TYPE,
    );
  },
};

const REFUSED = { code: "AccessDenied", status: 403 };

/** The store refuses the next read of the document's file. */
const failRead = (
  { document, store }: EditFixture,
  failure: { code: string; status: number },
) => store.failNext({ method: "GET", key: document.key, ...failure });

/** What the person finds in the document's list of kept drafts. */
const keptDraft = async ({ document, f }: EditFixture) => {
  const context = {
    workspaceId: f.workspaceId,
    memberRole: sessionMemberRole("owner"),
    session: { activeOrganizationId: f.organizationId },
    user: { id: f.userId },
    safeDb: f.safeDb,
    scopedDb: f.scopedDb,
    audit: f.recordAuditEvent,
  };
  const params = { workspaceId: f.workspaceId, entityId: document.entityId };
  const listed = await listDrafts.handler(
    createTestHandlerContext<Parameters<typeof listDrafts.handler>[0]>({
      ...context,
      params,
      query: {},
    }),
  );
  if (isHttpStatusResponse(listed)) {
    return panic("The kept drafts were not listed");
  }
  const [draft, ...others] = listed.drafts;
  expect(others).toEqual([]);
  if (draft === undefined) {
    return null;
  }
  const download = createDraftDownload();
  const file = await download.handler(
    createTestHandlerContext<Parameters<typeof download.handler>[0]>({
      ...context,
      params: { ...params, sessionId: draft.id },
    }),
  );
  return file instanceof Response
    ? new Uint8Array(await file.arrayBuffer())
    : panic("The kept draft was not delivered");
};

const lapse = async ({ f }: EditFixture) =>
  await rootDb
    .update(desktopEditSessions)
    .set({ tokenExpiresAt: new Date(0) })
    .where(eq(desktopEditSessions.workspaceId, f.workspaceId));

const sweep = async () =>
  await expireDesktopEditSessions(
    asTestRaw<SchedulerTaskContext>({
      db: rootDb,
      logger,
      signal: new AbortController().signal,
    }),
    {
      publisher: {
        publishSessionEvent: async () => await Promise.resolve(),
        publishWorkspaceEvent: async () => await Promise.resolve(),
      },
    },
  );

/** Whether the cleanup, once everything in this matter is due, spares the file. */
const survivesCleanup = async ({ f, read }: EditFixture) => {
  const { session } = await read();
  const intents = await rootDb
    .select({
      id: bufferObjectCleanupIntents.id,
      objectKey: bufferObjectCleanupIntents.objectKey,
    })
    .from(bufferObjectCleanupIntents);
  const own = intents.filter(({ objectKey }) =>
    objectKey.includes(f.workspaceId),
  );
  if (own.length > 0) {
    await rootDb
      .update(bufferObjectCleanupIntents)
      .set({ nextAttemptAt: new Date(0) })
      .where(
        inArray(
          bufferObjectCleanupIntents.id,
          own.map(({ id }) => id),
        ),
      );
  }
  const removed: string[] = [];
  await reconcileBufferObjectCleanupIntents({
    safeDb: asTestRaw<SafeDb>(async (run: (tx: unknown) => Promise<unknown>) =>
      Result.ok(await rootDb.transaction(async (tx) => await run(tx))),
    ),
    limit: 1000,
    deleteObject: async (key) => {
      removed.push(key);
      return await Promise.resolve(Result.ok(undefined));
    },
  });
  return !removed.some((key) => key.includes(session.checkpointFileId));
};

describe.skipIf(!enabled)("documents that may only be read", () => {
  test("an editor does not open one, and nothing is left behind", async () => {
    const fixture = await prepareEditSession({ base: await readOnlyDocx() });
    try {
      const { f, colleagueId, requestOpen, open } = fixture;
      const before = await stored(fixture);

      expect(
        await requestOpen({ as: f.userId, onExpiry: "finalize" }),
      ).toMatchObject({
        code: 422,
        response: { code: "entity_read_only", message: READ_ONLY_DOCX_MESSAGE },
      });

      expect(await stored(fixture)).toEqual(before);
      expect(before.sessions).toEqual([]);
      // Nothing keeps a colleague out.
      await open({ as: colleagueId, onExpiry: "expire" });
    } finally {
      await fixture.dispose();
    }
  });

  test.each([
    { why: "busy", code: 503 },
    { why: "read-only", code: 422 },
  ])(
    "a newer version that is $why leaves the person's edit in Word as it is",
    async ({ code }) => {
      const fixture = await prepareEditSession({ base: await docx("Text") });
      try {
        const { document, f, store } = fixture;
        await fixture.open({ as: f.userId, onExpiry: "expire" });
        await addVersion(fixture);
        store.put(
          envBase.S3_BUCKET,
          document.key,
          await readOnlyDocx(),
          DOCX_MIME_TYPE,
        );
        if (code === 503) {
          failRead(fixture, REFUSED);
        }
        const before = await stored(fixture);

        expect(
          await fixture.requestOpen({ as: f.userId, onExpiry: "finalize" }),
        ).toMatchObject({ code });

        expect(await stored(fixture)).toEqual(before);
        expect(before.sessions).toMatchObject([{ status: "open" }]);
      } finally {
        await fixture.dispose();
      }
    },
  );

  test("a newer version that opens ends the person's edit in Word once", async () => {
    const fixture = await prepareEditSession({ base: await docx("Text") });
    try {
      const { f } = fixture;
      const older = await fixture.open({ as: f.userId, onExpiry: "expire" });
      await addVersion(fixture);

      const opened = await fixture.open({
        as: f.userId,
        onExpiry: "finalize",
      });

      const { sessions } = await stored(fixture);
      expect(
        Object.fromEntries(sessions.map(({ id, status }) => [id, status])),
      ).toEqual({ [older.sessionId]: "cancelled", [opened.sessionId]: "open" });
      expect(
        await auditReasons(fixture, "superseded_without_checkpoint"),
      ).toHaveLength(1);
    } finally {
      await fixture.dispose();
    }
  });

  test("a damaged file opens for reading only", async () => {
    const fixture = await prepareEditSession({
      base: new TextEncoder().encode("not a document"),
    });
    try {
      expect(
        await fixture.requestOpen({
          as: fixture.f.userId,
          onExpiry: "finalize",
        }),
      ).toMatchObject({
        code: 422,
        response: { code: "entity_read_only", message: READ_ONLY_DOCX_MESSAGE },
      });
      expect((await stored(fixture)).sessions).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });

  test.each(Object.entries(UNAVAILABLE))(
    "a file that is %s opens for reading only",
    async (_, takeAway) => {
      const fixture = await prepareEditSession({ base: await docx("Text") });
      takeAway(fixture);
      try {
        expect(
          await fixture.requestOpen({
            as: fixture.f.userId,
            onExpiry: "finalize",
          }),
        ).toMatchObject({ code: 422, response: { code: "entity_read_only" } });
        expect((await stored(fixture)).sessions).toEqual([]);
      } finally {
        await fixture.dispose();
      }
    },
  );

  test.each(Object.entries(UNAVAILABLE))(
    "an edit whose file is %s hands out its draft, which a finish keeps",
    async (_, takeAway) => {
      const { fixture, text } = await openedEarlier(await docx("Thirty days"));
      takeAway(fixture);
      try {
        const { currentVersionId } = await stored(fixture);
        const reopened = await fixture.open({
          as: fixture.f.userId,
          onExpiry: "finalize",
        });
        expect(reopened).toMatchObject({ resumedFromCheckpoint: true });
        expect(await fixture.finish(reopened)).toMatchObject({
          code: 409,
          response: { code: "entity_read_only" },
        });
        expect(await stored(fixture)).toMatchObject({
          currentVersionId,
          versions: 1,
          sessions: [{ status: "revoked" }],
        });
        expect(await keptDraft(fixture)).toEqual(text);
      } finally {
        await fixture.dispose();
      }
    },
  );

  test.each(Object.entries(UNAVAILABLE))(
    "the expiry of an edit whose file is %s keeps the draft once",
    async (_, takeAway) => {
      const { fixture, text } = await openedEarlier(await docx("Thirty days"));
      takeAway(fixture);
      try {
        await lapse(fixture);
        await sweep();
        const once = await stored(fixture);
        await sweep();
        expect(await stored(fixture)).toEqual(once);
        expect(once).toMatchObject({
          versions: 1,
          sessions: [{ status: "revoked" }],
        });
        expect(await keptDraft(fixture)).toEqual(text);
      } finally {
        await fixture.dispose();
      }
    },
  );

  test("while the store is busy an ordinary edit waits and then finishes", async () => {
    const { fixture, opened, token } = await openedEarlier(
      await docx("Thirty days"),
    );
    try {
      const before = await stored(fixture);
      failRead(fixture, REFUSED);
      expect(await fixture.finish(opened, token)).toMatchObject({ code: 503 });
      expect(await stored(fixture)).toEqual(before);
      expect(await fixture.finish(opened, token)).toMatchObject({
        outcome: "finalized",
      });
    } finally {
      await fixture.dispose();
    }
  });

  test("while the store is busy the expiry waits and then makes the version", async () => {
    const { fixture } = await openedEarlier(await docx("Thirty days"));
    try {
      await lapse(fixture);
      failRead(fixture, REFUSED);
      await sweep();
      expect((await stored(fixture)).versions).toBe(1);
      await sweep();
      expect((await stored(fixture)).versions).toBe(2);
    } finally {
      await fixture.dispose();
    }
  });

  test("a file exchanged while it was checked is not opened, and the older edit goes on", async () => {
    const fixture = await prepareEditSession({ base: await docx("Text") });
    const { document, f, store } = fixture;
    try {
      const older = await fixture.open({ as: f.userId, onExpiry: "expire" });
      await addVersion(fixture);
      const reading = store.holdNext({
        method: "GET",
        keyIncludes: document.key,
      });
      const opening = fixture.requestOpen({
        as: f.userId,
        onExpiry: "finalize",
      });
      await reading.reached;
      const { currentVersionId } = await stored(fixture);
      const currentField = eq(
        fields.entityVersionId,
        currentVersionId ?? panic("The document has no version"),
      );
      const [field = panic("The document has no file")] = await rootDb
        .select({ content: fields.content })
        .from(fields)
        .where(currentField);
      if (field.content.type !== "file") {
        panic("The document has no file");
      }
      await rootDb
        .update(fields)
        .set({ content: { ...field.content, id: Bun.randomUUIDv7() } })
        .where(currentField);
      reading.release();

      expect(await opening).toMatchObject({
        code: 409,
        response: { code: "entity_transfer_source_changed" },
      });
      expect((await stored(fixture)).sessions).toMatchObject([
        { id: older.sessionId, status: "open" },
      ]);
    } finally {
      await fixture.dispose();
    }
  });

  test.each([
    REFUSED,
    { code: "NoSuchBucket", status: 404 },
    { code: "NotFound", status: 404 },
  ])("a store that answers $code does not open one yet", async (failure) => {
    const fixture = await prepareEditSession({ base: await docx("Text") });
    failRead(fixture, failure);
    try {
      expect(
        await fixture.requestOpen({
          as: fixture.f.userId,
          onExpiry: "finalize",
        }),
      ).toMatchObject({ code: 503, response: { code: "service_busy" } });
      expect((await stored(fixture)).sessions).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });

  test("an edit begun earlier saves its draft but makes no version", async () => {
    const { fixture, opened, token, text } = await openedEarlier();
    try {
      const { currentVersionId } = await stored(fixture);

      expect(await fixture.finish(opened, token)).toMatchObject({
        code: 409,
        response: {
          code: "entity_read_only",
          message: `${READ_ONLY_DOCX_MESSAGE} Your draft was kept.`,
        },
      });
      // Asked again, it still makes no version.
      expect(isHttpStatusResponse(await fixture.finish(opened, token))).toBe(
        true,
      );

      const after = await stored(fixture);
      expect(after).toMatchObject({
        currentVersionId,
        versions: 1,
        sessions: [{ status: "revoked", closeReason: null }],
      });
      expect(await keptDraft(fixture)).toEqual(text);
      expect(await survivesCleanup(fixture)).toBe(true);
      expect(await auditReasons(fixture, "read_only_base")).toHaveLength(1);
      await fixture.open({ as: fixture.colleagueId, onExpiry: "expire" });
    } finally {
      await fixture.dispose();
    }
  });

  test("its expiry keeps the draft once and has nothing left to do", async () => {
    const { fixture, text } = await openedEarlier();
    try {
      const earlier = await stored(fixture);
      const { currentVersionId } = earlier;
      // Opening it again is refused and leaves the draft to the expiry.
      expect(
        await fixture.requestOpen({
          as: fixture.f.userId,
          onExpiry: "finalize",
        }),
      ).toMatchObject({ code: 422, response: { code: "entity_read_only" } });
      expect(await stored(fixture)).toEqual(earlier);
      await lapse(fixture);

      await sweep();
      const once = await stored(fixture);
      await sweep();

      expect(await stored(fixture)).toEqual(once);
      expect(once).toMatchObject({
        currentVersionId,
        versions: 1,
        sessions: [{ status: "revoked", closeReason: null }],
      });
      expect(await keptDraft(fixture)).toEqual(text);
      expect(await survivesCleanup(fixture)).toBe(true);
    } finally {
      await fixture.dispose();
    }
  });

  test("a Word draft stays private through expiry while the document is read-only and can be resumed once editable", async () => {
    const fixture = await prepareEditSession({
      base: await docx("Thirty days"),
    });
    try {
      const { document, f } = fixture;
      const browser = { as: f.userId, onExpiry: "finalize" } as const;
      const opened = await fixture.open(browser);
      const edit = await docx("Forty days");
      await fixture.save(opened, edit);

      const target = eq(entities.id, document.entityId);
      await rootDb.update(entities).set({ readOnly: true }).where(target);
      expect(await fixture.requestOpen(browser)).toMatchObject({ code: 403 });
      await lapse(fixture);
      const lapsed = await fixture.read();
      await sweep();
      const retained = await fixture.read();
      expect(retained.session).toEqual(lapsed.session);
      expect(retained.storedDraft).toEqual(edit);
      expect(await stored(fixture)).toMatchObject({
        currentVersionId: document.entityVersionId,
        versions: 1,
      });

      await rootDb.update(entities).set({ readOnly: false }).where(target);
      const recovered = await fixture.open(browser);
      expect(recovered).toMatchObject({
        sessionId: opened.sessionId,
        resumedFromCheckpoint: true,
      });
      expect((await fixture.read()).storedDraft).toEqual(edit);
      expect(await stored(fixture)).toMatchObject({
        currentVersionId: document.entityVersionId,
        versions: 1,
      });
    } finally {
      await fixture.dispose();
    }
  });

  test.each([
    ["an old text box", OLD_BOX],
    ["a new text box", NEW_BOX],
    [
      "a link beside a text box",
      `<w:hyperlink w:anchor="a"><w:r><w:t>Link</w:t></w:r></w:hyperlink>${OLD_BOX}`,
    ],
  ])("a document with %s opens, saves and finishes", async (_, content) => {
    const fixture = await prepareEditSession({
      base: await docx("Thirty days", content),
    });
    try {
      const opened = await fixture.open({
        as: fixture.f.userId,
        onExpiry: "finalize",
      });
      const saved = await fixture.save(opened, await docx("Forty", content));
      expect(
        await fixture.finish(opened, saved.rotatedSessionToken),
      ).toMatchObject({
        outcome: "finalized",
      });
      expect((await stored(fixture)).versions).toBe(2);
    } finally {
      await fixture.dispose();
    }
  });

  test("Word opens, saves and finishes one", async () => {
    const fixture = await prepareEditSession({ base: await readOnlyDocx() });
    try {
      const opened = await fixture.open({
        as: fixture.f.userId,
        onExpiry: "expire",
      });
      const saved = await fixture.save(opened, await docx("Forty days"));
      expect(
        await fixture.finish(opened, saved.rotatedSessionToken),
      ).toMatchObject({
        outcome: "finalized",
      });
      expect((await stored(fixture)).versions).toBe(2);
    } finally {
      await fixture.dispose();
    }
  });

  test("an uploaded file still replaces one", async () => {
    const fixture = await prepareEditSession({ base: await readOnlyDocx() });
    try {
      const { document, f } = fixture;
      const uploaded = await uploadVersion.handler(
        createTestHandlerContext<Parameters<typeof uploadVersion.handler>[0]>({
          workspaceId: f.workspaceId,
          memberRole: sessionMemberRole("owner"),
          session: { activeOrganizationId: f.organizationId },
          user: { id: f.userId },
          safeDb: f.safeDb,
          scopedDb: f.scopedDb,
          audit: f.recordAuditEvent,
          request: new Request("https://example.test/upload-version", {
            method: "POST",
          }),
          getWorkspaceAccess: async (id) =>
            await Promise.resolve(
              id === f.workspaceId ? { id, status: "active" } : null,
            ),
          body: {
            entityId: document.entityId,
            expectedFieldId: document.fieldId,
            file: new File([await docx("Forty days")], "Retainer.docx", {
              type: DOCX_MIME_TYPE,
            }),
          },
        }),
      );
      expect(isHttpStatusResponse(uploaded)).toBe(false);
      expect((await stored(fixture)).versions).toBe(2);
    } finally {
      await fixture.dispose();
    }
  });

  test("an edit whose base file is gone still hands out its draft", async () => {
    const { fixture } = await openedEarlier();
    try {
      await rootDb
        .delete(fields)
        .where(eq(fields.id, fixture.document.fieldId));
      expect(
        await fixture.open({ as: fixture.f.userId, onExpiry: "finalize" }),
      ).toMatchObject({ resumedFromCheckpoint: true });
    } finally {
      await fixture.dispose();
    }
  });
});
