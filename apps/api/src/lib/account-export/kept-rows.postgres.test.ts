import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, getColumns, inArray } from "drizzle-orm";
import { Buffer } from "node:buffer";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { compareCodeUnit } from "@stll/collation";
import { ZipArchive } from "@stll/docx-core/zip";

import { ACCOUNT_EXPORT_PROJECTIONS } from "@/api/account-export-projections";
import { member, organization, user } from "@/api/db/auth-schema";
import {
  chatKeptQueuedMessages,
  chatQueuedMessages,
  chatThreads,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import {
  type AccountExportArchiveDeps,
  buildAccountExportArchive,
} from "@/api/lib/account-export/archive";
import {
  countLeftOutChatContent,
  exportAccountFiles,
  exportAccountRows,
} from "@/api/lib/account-export/pages";
import { ACCOUNT_EXPORT_REGISTRY } from "@/api/lib/account-export/registry";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { readAccountLocale } from "@/api/lib/db/account-row";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const AT = new Date("2026-01-01T00:00:00.000Z");
/** More than two export pages. */
const MESSAGES = 23;

type MessageId = SafeId<"chatMessage">;

const manifestSchema = v.looseObject({
  tables: v.array(v.object({ table: v.string(), count: v.number() })),
});
const rowsSchema = v.array(
  v.object({
    organizationId: v.string(),
    data: v.looseObject({ id: v.string() }),
  }),
);

const fixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = brandPersistedUserId(mintAuthProviderId<"user">());
  const threadIds = [
    createSafeId<"chatThread">(),
    createSafeId<"chatThread">(),
  ] as const;
  await db.insert(user).values({
    id: userId,
    name: "Export fixture",
    email: `${userId.toLowerCase()}@export.test`,
  });
  await db.insert(organization).values({
    id: organizationId,
    name: "Export",
    slug: organizationId,
    createdAt: AT,
  });
  await recordNewOrganizationAccessState(db, { organizationId, now: AT });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt: AT,
  });
  await db.insert(chatThreads).values(
    threadIds.map((id) => ({
      id,
      organizationId,
      userId,
      title: "Export chat",
    })),
  );
  const queue = async (
    threadId: SafeId<"chatThread">,
    ids: readonly MessageId[],
  ) => {
    await db.insert(chatQueuedMessages).values(
      ids.map((id, index) => ({
        id,
        organizationId,
        threadId,
        userId,
        position: index + 1,
        request: {
          message: {
            id,
            role: "user",
            parts: [{ type: "text", content: `Message ${index + 1}` }],
          },
          sendMode: CHAT_SEND_MODE.rawOverride,
        },
        createdAt: AT,
        updatedAt: AT,
      })),
    );
  };
  let ends = 0;
  /** Moves messages as their end under a legal hold does, each time later. */
  const keep = async (ids: readonly MessageId[], rowId?: string) => {
    ends += 1;
    const ended = await db
      .delete(chatQueuedMessages)
      .where(inArray(chatQueuedMessages.id, [...ids]))
      .returning(getColumns(chatQueuedMessages));
    expect(ended).toHaveLength(ids.length);
    await db.insert(chatKeptQueuedMessages).values(
      ended.map(({ id, ...message }) => ({
        ...message,
        messageId: id,
        ...(rowId === undefined ? {} : { id: rowId }),
        endedAt: new Date(AT.getTime() + ends * 1000),
        filesOnRemove: "delete" as const,
      })),
    );
  };
  return {
    userId,
    threadIds,
    queue,
    keep,
    cleanUp: async () => {
      await db
        .delete(chatThreads)
        .where(eq(chatThreads.organizationId, organizationId));
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    },
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;

const withFixture = async (
  run: (scope: { data: Fixture; db: GatedTestDb }) => Promise<void>,
) => {
  if (databaseUrl === undefined) {
    panic("DATABASE_URL required");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const data = await fixture(db);
    try {
      await run({ data, db });
    } finally {
      await data.cleanUp();
    }
  });
};

const messageIds = (count: number): MessageId[] =>
  Array.from({ length: count }, () => createSafeId<"chatMessage">());

/** Every file of the finished archive, the manifest without its time. */
const exportedFiles = async (
  db: GatedTestDb,
  userId: SafeId<"user">,
): Promise<Record<string, unknown>> => {
  const scopedDatabase = markRlsDatabase(db);
  const published: Uint8Array[] = [];
  const deps = {
    rows: (options) => exportAccountRows({ ...options, scopedDatabase }),
    files: (options) => exportAccountFiles({ ...options, scopedDatabase }),
    leftOut: async (options) =>
      await countLeftOutChatContent({ ...options, scopedDatabase }),
    locale: readAccountLocale,
    openObject: async () => panic("The fixture has no personal files"),
    publish: async ({ bytes }) => {
      published.push(Buffer.concat(await Array.fromAsync(bytes.chunks())));
    },
  } satisfies AccountExportArchiveDeps;
  await buildAccountExportArchive({
    projections: ACCOUNT_EXPORT_PROJECTIONS,
    db,
    userId,
    objectKey: "export-fixture.zip",
    signal: new AbortController().signal,
    deps,
  });
  const archive = await ZipArchive.read(
    published.at(0) ?? panic("Archive publication required"),
  );
  const files: [string, unknown][] = [];
  for (const path of archive.paths()) {
    const text =
      (await archive.entry(path)?.text()) ?? panic("An entry has text");
    if (!path.endsWith(".json")) {
      files.push([path, text]);
      continue;
    }
    const content: unknown = JSON.parse(text);
    if (path !== "manifest.json") {
      files.push([path, content]);
      continue;
    }
    const { generatedAt: _generatedAt, ...manifest } = v.parse(
      manifestSchema,
      content,
    );
    expect(Object.keys(manifest)).toContain("leftOut");
    files.push([path, manifest]);
  }
  return Object.fromEntries(files);
};

const queuedRowsOf = (files: Record<string, unknown>) =>
  v.parse(rowsSchema, files["chat_queued_messages.json"]);

/** The ids of the exported queued messages, as the export reads them. */
async function* queuedRows(db: GatedTestDb, userId: SafeId<"user">) {
  const rows = exportAccountRows({
    projections: ACCOUNT_EXPORT_PROJECTIONS,
    db,
    userId,
    table: "chat_queued_messages",
    signal: new AbortController().signal,
    scopedDatabase: markRlsDatabase(db),
  });
  for await (const row of rows) {
    yield v.parse(rowsSchema, [row]).at(0)?.data.id ?? panic("A row");
  }
}

const sorted = (ids: readonly string[]) => ids.toSorted(compareCodeUnit);

describe.skipIf(!enabled)("kept rows in the account export", () => {
  test("the archive opens in the language the person uses stella in", async () => {
    await withFixture(async ({ data, db }) => {
      await db
        .update(user)
        .set({ locale: "cs" })
        .where(eq(user.id, data.userId));

      const files = await exportedFiles(db, data.userId);

      expect(Object.keys(files).at(0)).toBe("README.txt");
      expect(files["README.txt"]).toBe(
        "To, co píšete v chatech jiných lidí, v této kopii není.\n",
      );
    });
  });

  test("the archive is the same whether messages wait or are kept", async () => {
    await withFixture(async ({ data, db }) => {
      const ids = messageIds(MESSAGES);
      await data.queue(data.threadIds[0], ids);
      const waiting = await exportedFiles(db, data.userId);

      expect(queuedRowsOf(waiting).map((row) => row.data.id)).toEqual(
        sorted(ids),
      );
      expect(
        v.parse(manifestSchema, waiting["manifest.json"]).tables,
      ).toContainEqual({ table: "chat_queued_messages", count: MESSAGES });

      const some = ids.filter((_id, index) => index % 3 === 1);
      await data.keep(some);
      const someKept = await exportedFiles(db, data.userId);
      expect(Object.keys(someKept)).toEqual(Object.keys(waiting));
      expect(someKept).toEqual(waiting);

      await data.keep(ids.filter((id) => !some.includes(id)));
      expect(await exportedFiles(db, data.userId)).toEqual(waiting);
    });
  });

  test("kept messages change only the rows and their count", async () => {
    await withFixture(async ({ data, db }) => {
      const [waitingId, keptId] = messageIds(2);
      if (waitingId === undefined || keptId === undefined) {
        panic("Two messages required");
      }
      await data.queue(data.threadIds[0], [waitingId]);
      const without = await exportedFiles(db, data.userId);
      await data.queue(data.threadIds[1], [keptId]);
      await data.keep([keptId]);
      const withKept = await exportedFiles(db, data.userId);

      expect(Object.keys(withKept)).toEqual(Object.keys(without));
      const tablesOf = (files: Record<string, unknown>) =>
        v
          .parse(manifestSchema, files["manifest.json"])
          .tables.map(({ table }) => table);
      expect(tablesOf(withKept)).toEqual(tablesOf(without));
      const fields = new Set(
        [...queuedRowsOf(without), ...queuedRowsOf(withKept)].map((row) =>
          Object.keys(row.data).join(","),
        ),
      );
      expect(fields.size).toBe(1);
      expect(queuedRowsOf(withKept).map((row) => row.data.id)).toEqual(
        sorted([waitingId, keptId]),
      );
      for (const [table, disposition] of Object.entries(
        ACCOUNT_EXPORT_REGISTRY,
      )) {
        if (disposition.type === "kept") {
          expect(JSON.stringify(withKept)).not.toContain(table);
          expect(Object.keys(withKept)).not.toContain(`${table}.json`);
        }
      }
    });
  });

  test("no message shows its place in the queue", async () => {
    await withFixture(async ({ data, db }) => {
      const [keptId, liveId] = messageIds(2);
      if (keptId === undefined || liveId === undefined) {
        panic("Two messages required");
      }
      await data.queue(data.threadIds[0], [keptId, liveId]);
      await data.keep([keptId]);
      // The queue closes up: both rows now hold the first place.
      await db
        .update(chatQueuedMessages)
        .set({ position: 1 })
        .where(eq(chatQueuedMessages.id, liveId));

      const rows = queuedRowsOf(await exportedFiles(db, data.userId));
      expect(rows.map((row) => row.data.id)).toEqual(sorted([keptId, liveId]));
      for (const { data: message } of rows) {
        expect(Object.keys(message)).not.toContain("position");
      }
    });
  });

  test("a message kept while the export reads is exported once", async () => {
    await withFixture(async ({ data, db }) => {
      const ids = messageIds(MESSAGES);
      await data.queue(data.threadIds[0], ids);
      const inOrder = ids.toSorted(compareCodeUnit);
      const read: string[] = [];
      for await (const row of queuedRows(db, data.userId)) {
        read.push(row);
        // The last one of the first page, whose place the next page starts
        // after, and one not read yet.
        if (read.length === 10) {
          await data.keep([
            inOrder[9] ?? panic("Ten messages required"),
            inOrder[15] ?? panic("Sixteen messages required"),
          ]);
        }
      }
      expect(read).toEqual(inOrder);
    });
  });

  test("an id kept more than once keeps every row across a page's end", async () => {
    await withFixture(async ({ data, db }) => {
      const ids = messageIds(10).toSorted(compareCodeUnit);
      const last = ids.at(-1) ?? panic("Ten messages required");
      await data.queue(data.threadIds[0], ids);
      await data.keep([last]);
      await data.queue(data.threadIds[1], [last]);
      await data.keep([last]);
      await data.queue(data.threadIds[1], [last]);

      const rows = queuedRowsOf(await exportedFiles(db, data.userId));
      expect(rows.map((row) => row.data.id)).toEqual([...ids, last, last]);
    });
  });

  test("an id kept again while the export reads is exported again", async () => {
    await withFixture(async ({ data, db }) => {
      const ids = messageIds(10).toSorted(compareCodeUnit);
      const last = ids.at(-1) ?? panic("Ten messages required");
      await data.queue(data.threadIds[0], ids);
      await data.keep([last], "ffffffff-ffff-4fff-bfff-fffffffffffe");
      await data.queue(data.threadIds[1], [last]);
      const read: string[] = [];
      for await (const row of queuedRows(db, data.userId)) {
        read.push(row);
        // The first page ends with the kept one; the row id of the second is
        // before the first's.
        if (read.length === 10) {
          await data.keep([last], "00000000-0000-4000-8000-000000000001");
        }
      }
      expect(read).toEqual([...ids, last]);
    });
  });
});
