import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";

import { ZipArchive } from "@stll/docx-core/zip";
import { rejectionOf } from "@stll/property-testing/rejection";

import { ACCOUNT_EXPORT_PROJECTIONS } from "@/api/account-export-projections";
import {
  ACCOUNT_EXPORT_ARCHIVE_LIMITS,
  AccountExportArchiveError,
  buildAccountExportArchive,
} from "@/api/lib/account-export/archive";
import type { AccountExportArchiveDeps } from "@/api/lib/account-export/archive";
import type { AccountExportDataDb } from "@/api/lib/account-export/pages";
import { EXPORTED_ACCOUNT_TABLE_NAMES } from "@/api/lib/account-export/registry";
import { toSafeId } from "@/api/lib/branded-types";
import { putTemporaryS3Object } from "@/api/lib/s3";
import type { SpooledBytes } from "@/api/lib/s3";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testFileKey } from "@/api/tests/helpers/file-key";
import { expectDigestFromHead } from "@/api/tests/helpers/stored-file-digest";

const db = {
  transaction: async () =>
    panic("Injected archive sources must not open transactions"),
  select: () => panic("Injected archive sources must not access the database"),
} satisfies AccountExportDataDb;
const userId = toSafeId<"user">("archive-account");
const organizationId = toSafeId<"organization">("archive-organization");
const encoder = new TextEncoder();

const streamOf = (text: string) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });

const readJson = async (zip: ZipArchive, name: string): Promise<unknown> => {
  const text = await zip.entry(name)?.text();
  if (text === undefined) {
    panic(`Archive entry ${name} required`);
  }
  return JSON.parse(text);
};

const emptyRows = async function* () {
  yield* [];
};
const emptyFiles = async function* () {
  yield* [];
};

const LEFT_OUT = {
  copiedMessages: 3,
  messagesEditedByOthers: 1,
  copiedFiles: 2,
  copiedChatTitles: 1,
} satisfies Awaited<ReturnType<AccountExportArchiveDeps["leftOut"]>>;

const fixture = () => {
  const published: {
    key: string;
    bytes: Uint8Array;
    mimeType: string;
    spool: SpooledBytes;
  }[] = [];
  const deps = {
    rows: emptyRows,
    files: emptyFiles,
    leftOut: async () => LEFT_OUT,
    locale: async () => undefined,
    openObject: async () => panic("Empty file source must not open objects"),
    publish: async ({ key, bytes, mimeType }) => {
      const read = Buffer.concat(await Array.fromAsync(bytes.chunks()));
      expect(read.byteLength).toBe(bytes.sizeBytes);
      // An upload that starts over reads the archive again from its start.
      expect(Buffer.concat(await Array.fromAsync(bytes.chunks()))).toEqual(
        read,
      );
      published.push({ key, bytes: read, mimeType, spool: bytes });
    },
  } satisfies AccountExportArchiveDeps;
  return { deps, published };
};

describe("account export archive", () => {
  test("writes empty table arrays and the consumed-row manifest", async () => {
    const { deps, published } = fixture();
    await buildAccountExportArchive({
      projections: ACCOUNT_EXPORT_PROJECTIONS,
      db,
      userId,
      objectKey: "archive-key",
      signal: new AbortController().signal,
      deps,
    });
    expect(published).toHaveLength(1);
    const publication = published.at(0);
    if (publication === undefined) {
      panic("Archive publication required");
    }
    expect(publication.key).toBe("archive-key");
    expect(publication.mimeType).toBe("application/zip");
    const zip = await ZipArchive.read(publication.bytes);
    expect(zip.paths().at(0)).toBe("README.txt");
    expect(await zip.entry("README.txt")?.text()).toBe(
      "What you write in other people's chats is not in this copy.\n",
    );
    for (const table of EXPORTED_ACCOUNT_TABLE_NAMES) {
      expect(await zip.entry(`${table}.json`)?.text()).toBe("[]");
    }
    const manifestText = await zip.entry("manifest.json")?.text();
    if (manifestText === undefined) {
      panic("Manifest required");
    }
    expect(JSON.parse(manifestText)).toEqual({
      schemaVersion: 1,
      generatedAt: expect.any(String),
      tables: EXPORTED_ACCOUNT_TABLE_NAMES.map((table) => ({
        table,
        count: 0,
      })),
      leftOut: LEFT_OUT,
    });
    expect(
      await rejectionOf(Array.fromAsync(publication.spool.chunks())),
    ).toMatchObject({ code: "EBADF" });
  });

  test("streams projected rows and file chunks without changing their contents", async () => {
    const { deps, published } = fixture();
    const chunks = [encoder.encode("first "), encoder.encode("second")];
    const injected = {
      ...deps,
      async *rows({ table }) {
        yield { table, ordinal: 1 };
        yield { table, ordinal: 2 };
      },
      async *files() {
        yield {
          organizationId,
          data: { archivePath: "files/attachment" },
          key: testFileKey("stored-attachment"),
          sizeBytes: 12,
        };
      },
      openObject: async (key) => {
        expect(key).toBe("stored-attachment");
        let position = 0;
        return {
          contentLength: 12,
          body: new ReadableStream<Uint8Array>({
            pull: (controller) => {
              const chunk = chunks.at(position);
              if (chunk === undefined) {
                controller.close();
                return;
              }
              position += 1;
              controller.enqueue(chunk);
            },
          }),
        };
      },
    } satisfies AccountExportArchiveDeps;
    await buildAccountExportArchive({
      projections: ACCOUNT_EXPORT_PROJECTIONS,
      db,
      userId,
      objectKey: "archive-key",
      signal: new AbortController().signal,
      deps: injected,
    });
    const publication = published.at(0);
    if (publication === undefined) {
      panic("Archive publication required");
    }
    const zip = await ZipArchive.read(publication.bytes);
    for (const table of EXPORTED_ACCOUNT_TABLE_NAMES) {
      if (table === "user_files") {
        continue;
      }
      expect(await zip.entry(`${table}.json`)?.text()).toBe(
        JSON.stringify([
          { table, ordinal: 1 },
          { table, ordinal: 2 },
        ]),
      );
    }
    expect(await readJson(zip, "user_files.json")).toEqual([
      { organizationId, data: { archivePath: "files/attachment" } },
    ]);
    expect(await zip.entry("files/attachment")?.text()).toBe("first second");
    expect(await readJson(zip, "manifest.json")).toMatchObject({
      tables: EXPORTED_ACCOUNT_TABLE_NAMES.map((table) => ({
        table,
        count: table === "user_files" ? 1 : 2,
      })),
    });
  });

  test("publishes the archive with its digest, so a download reads no body", async () => {
    const { deps } = fixture();
    const store = startFakeS3();
    try {
      await buildAccountExportArchive({
        projections: ACCOUNT_EXPORT_PROJECTIONS,
        db,
        userId,
        objectKey: "account-exports/archive.zip",
        signal: AbortSignal.timeout(10_000),
        deps: { ...deps, publish: putTemporaryS3Object },
      });
      await expectDigestFromHead(store, "account-exports/archive.zip");
    } finally {
      store.stop();
    }
  });

  test("removes its private spool after publication fails", async () => {
    const { deps, published } = fixture();
    const failure = new AccountExportArchiveError({
      message: "Publication failed",
    });
    const injected = {
      ...deps,
      publish: async (archive) => {
        await deps.publish(archive);
        throw failure;
      },
    } satisfies AccountExportArchiveDeps;
    expect(
      await rejectionOf(
        buildAccountExportArchive({
          projections: ACCOUNT_EXPORT_PROJECTIONS,
          db,
          userId,
          objectKey: "archive-key",
          signal: new AbortController().signal,
          deps: injected,
        }),
      ),
    ).toBe(failure);
    const publication = published.at(0);
    if (publication === undefined) {
      panic("Failed publication must reach the spool");
    }
    expect(
      await rejectionOf(Array.fromAsync(publication.spool.chunks())),
    ).toMatchObject({ code: "EBADF" });
  });

  test("an aborted build never publishes an archive", async () => {
    const { deps, published } = fixture();
    const controller = new AbortController();
    controller.abort();
    expect(
      await rejectionOf(
        buildAccountExportArchive({
          projections: ACCOUNT_EXPORT_PROJECTIONS,
          db,
          userId,
          objectKey: "archive-key",
          signal: controller.signal,
          deps,
        }),
      ),
    ).toMatchObject({ message: expect.stringMatching(/abort/iu) });
    expect(published).toEqual([]);
  });

  test("file metadata and bodies both come from the one inventory read", async () => {
    const { deps, published } = fixture();
    const fileRecord = (id: string) => ({
      organizationId,
      data: { archivePath: `files/${id}` },
      key: testFileKey(`stored-${id}`),
      sizeBytes: id.length,
    });
    // The account's files as stored now: the inventory read sees `kept` and
    // `deleted`; by the time bodies are read, `deleted` is gone and `added`
    // has arrived. A second inventory read would therefore disagree.
    let current = [fileRecord("kept"), fileRecord("deleted")];
    let inventoryReads = 0;
    const opened: string[] = [];
    const injected = {
      ...deps,
      async *files() {
        inventoryReads += 1;
        const snapshot = current;
        current = [fileRecord("kept"), fileRecord("added")];
        yield* snapshot;
      },
      openObject: async (key) => {
        opened.push(key);
        const present = current.find((file) => file.key === key);
        if (present === undefined) {
          return null;
        }
        const id = key.replace("stored-", "");
        return { contentLength: id.length, body: streamOf(id) };
      },
    } satisfies AccountExportArchiveDeps;
    await buildAccountExportArchive({
      projections: ACCOUNT_EXPORT_PROJECTIONS,
      db,
      userId,
      objectKey: "archive-key",
      signal: new AbortController().signal,
      deps: injected,
    });
    expect(inventoryReads).toBe(1);
    expect(opened).toEqual(["stored-kept", "stored-deleted"]);
    const publication = published.at(0);
    if (publication === undefined) {
      panic("Archive publication required");
    }
    const zip = await ZipArchive.read(publication.bytes);
    expect(await readJson(zip, "user_files.json")).toEqual([
      { organizationId, data: { archivePath: "files/kept" } },
      {
        organizationId,
        data: {
          archivePath: null,
          unavailable: { reason: "object_missing" },
        },
      },
    ]);
    // Every archivePath resolves to bytes, and every body has metadata.
    expect(zip.paths().filter((name) => name.startsWith("files/"))).toEqual([
      "files/kept",
    ]);
    expect(await zip.entry("files/kept")?.text()).toBe("kept");
    expect(await readJson(zip, "manifest.json")).toMatchObject({
      tables: expect.arrayContaining([{ table: "user_files", count: 2 }]),
    });
  });

  test("rejects an oversized file before opening its stream", async () => {
    const { deps, published } = fixture();
    const injected = {
      ...deps,
      async *files() {
        yield {
          organizationId,
          data: { archivePath: "files/oversized" },
          key: testFileKey("oversized"),
          sizeBytes: ACCOUNT_EXPORT_ARCHIVE_LIMITS.archiveBytes + 1,
        };
      },
    } satisfies AccountExportArchiveDeps;
    expect(
      await rejectionOf(
        buildAccountExportArchive({
          projections: ACCOUNT_EXPORT_PROJECTIONS,
          db,
          userId,
          objectKey: "archive-key",
          signal: new AbortController().signal,
          deps: injected,
        }),
      ),
    ).toMatchObject({
      message: expect.stringContaining("file exceeds its size limit"),
    });
    expect(published).toEqual([]);
  });

  test("rejects a projected record larger than the named byte ceiling", async () => {
    const { deps, published } = fixture();
    const injected = {
      ...deps,
      async *rows() {
        yield { text: "x".repeat(ACCOUNT_EXPORT_ARCHIVE_LIMITS.recordBytes) };
      },
    } satisfies AccountExportArchiveDeps;
    expect(
      await rejectionOf(
        buildAccountExportArchive({
          projections: ACCOUNT_EXPORT_PROJECTIONS,
          db,
          userId,
          objectKey: "archive-key",
          signal: new AbortController().signal,
          deps: injected,
        }),
      ),
    ).toMatchObject({
      message: expect.stringContaining("record exceeds its size limit"),
    });
    expect(published).toEqual([]);
  });
});
