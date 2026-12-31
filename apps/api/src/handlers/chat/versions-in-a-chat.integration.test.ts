/** A chat that meets more than one version of a document, and its links. */
import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { parseCanonicalChatSourceCitationHref } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import { chatMessages, entityVersions } from "@/api/db/schema";
import { env } from "@/api/env";
import resolveFileThread from "@/api/handlers/chat/resolve-file-thread";
import { describeVersionRead } from "@/api/handlers/chat/tools/registry-adapter/version-read-note";
import { CHAT_UNRESOLVED_REF_HREF } from "@/api/lib/chat/ref-registry";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  createShownVersionChats,
  DOCUMENT_REF,
  holds,
  NOT_CURRENT,
  SENTENCE,
} from "@/api/tests/helpers/shown-version-chats";
import type { Format, Version } from "@/api/tests/helpers/shown-version-chats";

// timeout: each test drives a whole chat turn on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const { askAbout, fixture, openChat, scopes, seedDocument } =
  createShownVersionChats(testState);

describe("a chat that goes on to another version", () => {
  test("reads what is on screen now and marks the earlier question", async () => {
    const chat = await openChat("word");
    try {
      const send = {
        edits: "none",
        sendMode: CHAT_SEND_MODE.rawOverride,
      } as const;
      await chat.ask({ ...send, onScreen: "earlier" });
      const { given, read } = await chat.ask({ ...send, onScreen: "current" });

      expect(holds(read)).toEqual({ earlier: false, current: true });
      expect(given).toContain(
        "asked with version 1 on screen; version 2, the current one, is on screen now",
      );
      // The first answer's read keeps the name of the version it was from.
      expect(given).toContain(NOT_CURRENT);
    } finally {
      await chat.close();
    }
  });

  test("goes on past stored facts this release does not know", async () => {
    const chat = await openChat("word");
    try {
      const send = {
        edits: "none",
        onScreen: "earlier",
        sendMode: CHAT_SEND_MODE.rawOverride,
      } as const;
      await chat.ask(send);
      const stored = await fixture()
        .testDb.update(chatMessages)
        .set({
          content: sql`jsonb_set(${chatMessages.content}, '{metadata,fromANewerRelease}', '{"versionNumber": 1}'::jsonb)`,
        })
        .where(
          sql`${chatMessages.threadId} = ${chat.threadId} and ${chatMessages.role} = 'user'`,
        )
        .returning({ content: chatMessages.content });
      expect(stored).toMatchObject([
        {
          content: {
            metadata: {
              askedOnVersion: {
                versionId: chat.document.versionIds.earlier,
                versionNumber: 1,
              },
              fromANewerRelease: { versionNumber: 1 },
            },
          },
        },
      ]);

      expect(holds((await chat.ask(send)).read)).toEqual({
        earlier: true,
        current: false,
      });
    } finally {
      await chat.close();
    }
  });

  test("a first message on an earlier version opens a chat", async () => {
    const document = await seedDocument("word");
    const { ids } = fixture();
    const resolved = await resolveFileThread.handler(
      createTestHandlerContext<Parameters<typeof resolveFileThread.handler>[0]>(
        {
          ...scopes(),
          audit: async () => undefined,
          body: {
            entityId: document.entityId,
            fieldId: document.fieldIds.earlier,
          },
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          workspaceId: ids.wsA1,
        },
      ),
    );

    expect(resolved).toMatchObject({ threadId: expect.any(String) });
  });
});

describe("a version the member asks for by name", () => {
  const READ_NAMED = {
    onScreen: "current",
    edits: "none",
    sendMode: CHAT_SEND_MODE.rawOverride,
  } as const;

  test("what changed since version 1 compares both and names both", async () => {
    const { read } = await askAbout({
      ...READ_NAMED,
      format: "word",
      script: `
        const { versions } = await external_read_document({ document_id: "${DOCUMENT_REF}", include_versions: true });
        const idOf = (number: number) => versions.find((version) => version.versionNumber === number).id;
        return await external_read_document({
          document_id: "${DOCUMENT_REF}",
          version_id: idOf(2),
          compare_with_version_id: idOf(1),
        });
      `,
    });

    // A changed line comes back as its words, each with what became of it.
    expect(read).toMatch(/\bdel\W+text\W+tenant\b/u);
    expect(read).toMatch(/\bins\W+text\W+landlord\b/u);
    expect(read).toContain(
      "Read as asked: version 1 (not the current one) compared with version 2 (the current one).",
    );
  });

  test.each([
    { asked: "read", compared: false },
    { asked: "compared with", compared: true },
  ])(
    "a version of another document is not found when $asked",
    async ({ compared }) => {
      const other = await seedDocument("word");
      const { earlier, current } = other.versionIds;
      const { read } = await askAbout({
        ...READ_NAMED,
        format: "word",
        script: `return await external_read_document({ document_id: "${DOCUMENT_REF}", version_id: "${current}"${compared ? `, compare_with_version_id: "${earlier}"` : ""} });`,
      });

      expect(read).toContain("not found");
      expect(read).not.toContain(other.fieldIds.current);
      expect(read).not.toContain("tenant");
    },
  );

  test("a withdrawn version is not named", async () => {
    const { entityId, versionIds } = await seedDocument("word");
    const noteOnVersionOne = async () =>
      Result.unwrap(
        await describeVersionRead({
          args: { document_id: entityId, version_id: versionIds.earlier },
          context: { scopedDb: scopes().scopedDb },
          toolName: "read_document",
        }),
      );
    expect(await noteOnVersionOne()).toContain("Read as asked: version 1");

    await fixture()
      .testDb.update(entityVersions)
      .set({ deletedAt: sql`now()` })
      .where(eq(entityVersions.id, versionIds.earlier));

    expect(await noteOnVersionOne()).toBeUndefined();
  });
});

describe("a link to the document in an answer", () => {
  const linked = async (format: Format, version: Version) => {
    const { document, text } = await askAbout({
      answer: `[The lease](#stella-entity-ref=${DOCUMENT_REF} "${SENTENCE[version]}")`,
      edits: "none",
      format,
      onScreen: "earlier",
      sendMode: CHAT_SEND_MODE.rawOverride,
    });
    const href =
      /\]\(([^)]+)\)/u.exec(text)?.at(1) ??
      panic(`The answer holds no link: ${text}`);
    return {
      document,
      href,
      target: parseCanonicalChatSourceCitationHref(href),
    };
  };

  test.each([
    { format: "word", type: "document-version" },
    { format: "pdf", type: "pdf-passage" },
  ] as const)(
    "a sentence only the earlier version holds opens that version ($format)",
    async ({ format, type }) => {
      const { document, target } = await linked(format, "earlier");

      expect(target).toMatchObject({
        type,
        entityId: document.entityId,
        entityVersionId: document.versionIds.earlier,
        fieldId: document.fieldIds.earlier,
      });
    },
  );

  test("a sentence only the current version holds is no source", async () => {
    expect((await linked("word", "current")).href).toBe(
      CHAT_UNRESOLVED_REF_HREF,
    );
  });
});
