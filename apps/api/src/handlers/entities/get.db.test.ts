import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  documentCitations,
  documentProcessingRuns,
  entities,
  entityVersions,
  extractedContent,
  fields,
  properties,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { readEntityByIdHandler } from "@/api/handlers/entities/get";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the shared RLS fixture builds the complete migration schema on first use.
setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
const secondFileProperty = createSafeId<"property">();
const seededIds: SafeId<"entity">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await testDb.insert(properties).values({
    id: secondFileProperty,
    workspaceId: ids.wsA1,
    name: "Signed copy",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
});

afterEach(async () => {
  if (seededIds.length > 0) {
    await testDb.delete(entities).where(inArray(entities.id, seededIds));
    seededIds.length = 0;
  }
});

afterAll(async () => {
  try {
    await testDb
      .delete(properties)
      .where(eq(properties.id, secondFileProperty));
  } finally {
    await releaseRlsFixture();
  }
});

type StoredFile = {
  fieldId: SafeId<"field">;
  fileId: string;
  sha256Hex: string;
  versionId: SafeId<"entityVersion">;
};

const CURRENT_SINCE = "2026-01-02T00:00:00.000Z";

type SeedOptions = {
  files: 1 | 2;
  /** Whether each version also holds a cell whose stored content is null. */
  emptiedCell?: boolean;
};

/** A document at its second version, current since `CURRENT_SINCE`. */
const seedDocument = async ({ files, emptiedCell = false }: SeedOptions) => {
  const entityId = createSafeId<"entity">();
  seededIds.push(entityId);
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Share purchase agreement",
  });
  const addVersion = async (versionNumber: number, createdAt: string) => {
    const versionId = createSafeId<"entityVersion">();
    await testDb.insert(entityVersions).values({
      id: versionId,
      workspaceId: ids.wsA1,
      entityId,
      versionNumber,
      createdAt: new Date(createdAt),
    });
    const stored: StoredFile[] = Array.from({ length: files }, (_, index) => ({
      fieldId: createSafeId<"field">(),
      fileId: Bun.randomUUIDv7(),
      sha256Hex: `${versionNumber}${index}`.repeat(32),
      versionId,
    }));
    await testDb.insert(fields).values([
      ...(emptiedCell
        ? [
            {
              id: createSafeId<"field">(),
              workspaceId: ids.wsA1,
              propertyId: ids.propertyA1,
              entityVersionId: versionId,
              content: sql`'null'::jsonb`,
            },
          ]
        : []),
      // Stored last file first, so only their ids put them in order.
      ...stored
        .map(({ fieldId, fileId, sha256Hex }, index) => ({
          id: fieldId,
          workspaceId: ids.wsA1,
          propertyId: index === 0 ? ids.filePropertyA1 : secondFileProperty,
          entityVersionId: versionId,
          content: {
            version: 1 as const,
            type: "file" as const,
            id: fileId,
            fileName: `agreement-${index}.pdf`,
            mimeType: "application/pdf",
            pdfFileId: null,
            encrypted: false,
            sizeBytes: 128,
            sha256Hex,
          },
        }))
        .toReversed(),
    ]);
    return { id: versionId, files: stored };
  };
  const earlier = await addVersion(1, "2026-01-01T00:00:00.000Z");
  const current = await addVersion(2, CURRENT_SINCE);
  await testDb
    .update(entities)
    .set({ currentVersionId: current.id })
    .where(eq(entities.id, entityId));
  return { addVersion, current, earlier, entityId };
};

type Seeded = Awaited<ReturnType<typeof seedDocument>>;

const fileOf = (version: Seeded["current"], index: 0 | 1) =>
  version.files.at(index) ?? panic("The version has fewer files");

type StoreTextOptions = {
  /** Null for text stored before its source was recorded. */
  source: StoredFile | null;
  charCount?: number;
  extractedAt?: string;
  /** The pages the text lacks, as found when the text was read at `at`. */
  unread?: { pages: readonly number[]; at: string };
};

const storeText = async (
  { entityId }: Seeded,
  {
    source,
    charCount = 4,
    extractedAt = "2026-01-03T00:00:00.000Z",
    unread,
  }: StoreTextOptions,
) =>
  await testDb.insert(extractedContent).values({
    entityId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    sourceEntityVersionId: source?.versionId ?? null,
    sourceFieldId: source?.fieldId ?? null,
    sourceFileId: source?.fileId ?? null,
    sourceSha256Hex: source?.sha256Hex ?? null,
    ciphertext: Buffer.from("text"),
    iv: Buffer.from("iv"),
    charCount,
    citationsOutcome: "indexed",
    extractedAt: new Date(extractedAt),
    ...(unread
      ? {
          unreadPages: Array.from(unread.pages),
          unreadPagesExtractedAt: new Date(unread.at),
          unreadPagesReaderVersion: 1,
        }
      : {}),
  });

const read = async ({ entityId }: Seeded) =>
  (
    await Result.gen(() =>
      readEntityByIdHandler({
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        workspaceId: ids.wsA1,
        entityId,
      }),
    )
  ).unwrap();

/** The file whose text is shown, and the one a new reading would take. */
const sources = async (document: Seeded) => {
  const { extractionFileFieldId, processingFileFieldId } = await read(document);
  return { shown: extractionFileFieldId, next: processingFileFieldId };
};

test("of two files, the one the text was read from is its source", async () => {
  const document = await seedDocument({ files: 2 });
  const { fieldId } = fileOf(document.current, 1);
  await storeText(document, { source: fileOf(document.current, 1) });

  expect((await read(document)).fileText).toEqual({ fieldId, status: "ready" });
  expect(await sources(document)).toEqual({ shown: fieldId, next: fieldId });
});

test.each(["empty", "wrong file", "wrong hash"] as const)(
  "file text is unavailable for an extraction with %s",
  async (reason) => {
    const document = await seedDocument({ files: 1 });
    const file = fileOf(document.current, 0);
    await storeText(document, {
      source: {
        ...file,
        fileId: reason === "wrong file" ? Bun.randomUUIDv7() : file.fileId,
        sha256Hex: reason === "wrong hash" ? "a".repeat(64) : file.sha256Hex,
      },
      charCount: reason === "empty" ? 0 : 4,
    });
    expect((await read(document)).fileText).toBeNull();
  },
);

test.each([
  { reason: "lacks pages", pages: [2, 5], at: "2026-01-03", state: "partial" },
  { reason: "has every page", pages: [], at: "2026-01-03", state: "ready" },
  // The mark describes an earlier text, so nothing is known of this one.
  { reason: "is newer", pages: [2], at: "2026-01-02", state: "ready" },
] as const)(
  "a text that $reason is reported as $state",
  async ({ pages, at, state }) => {
    const document = await seedDocument({ files: 1 });
    const file = fileOf(document.current, 0);
    await storeText(document, {
      source: file,
      unread: { pages, at: `${at}T00:00:00.000Z` },
    });
    // Recognition of the missing pages does not hide the text there is.
    await testDb
      .insert(documentProcessingRuns)
      .values(run(document, file, { kind: "ocr" }));
    const { fieldId } = file;
    expect((await read(document)).fileText).toEqual(
      state === "partial"
        ? { fieldId, status: state, unreadPages: pages }
        : { fieldId, status: state },
    );
  },
);

test("an empty text that lacks pages is no text", async () => {
  const document = await seedDocument({ files: 1 });
  await storeText(document, {
    source: fileOf(document.current, 0),
    charCount: 0,
    unread: { pages: [1], at: "2026-01-03T00:00:00.000Z" },
  });
  expect((await read(document)).fileText).toBeNull();
});

test("text read from the version before is not shown as the current file's", async () => {
  const document = await seedDocument({ files: 1 });
  await storeText(document, { source: fileOf(document.earlier, 0) });
  expect((await read(document)).fileText).toBeNull();

  expect(await sources(document)).toEqual({
    shown: null,
    next: fileOf(document.current, 0).fieldId,
  });
});

test.each([
  {
    read: "once the current version was there",
    at: CURRENT_SINCE,
    isShown: true,
  },
  {
    read: "before the current version",
    at: "2026-01-01T23:59:59.999Z",
    isShown: false,
  },
])(
  "text without a recorded source, read $read, is shown: $isShown",
  async ({ at, isShown }) => {
    const document = await seedDocument({ files: 1, emptiedCell: true });
    const { fieldId } = fileOf(document.current, 0);
    await storeText(document, { source: null, extractedAt: at });
    expect((await read(document)).fileText).toBeNull();

    expect(await sources(document)).toEqual({
      shown: isShown ? fieldId : null,
      next: fieldId,
    });
  },
);

test("text without a recorded source is not shown once a later version was withdrawn", async () => {
  const document = await seedDocument({ files: 1 });
  const { fieldId } = fileOf(document.current, 0);
  const withdrawn = await document.addVersion(3, "2026-01-04T00:00:00.000Z");
  await testDb
    .update(entityVersions)
    .set({ deletedAt: new Date("2026-01-05T00:00:00.000Z") })
    .where(eq(entityVersions.id, withdrawn.id));
  // The text may be the withdrawn version's.
  await storeText(document, {
    source: null,
    extractedAt: "2026-01-04T12:00:00.000Z",
  });

  expect(await sources(document)).toEqual({ shown: null, next: fieldId });
});

test("before any text is read, a single file is the source", async () => {
  const document = await seedDocument({ files: 1, emptiedCell: true });
  const { fieldId } = fileOf(document.current, 0);

  expect(await sources(document)).toEqual({ shown: fieldId, next: fieldId });
});

const run = (
  { entityId }: Seeded,
  { versionId, fieldId, fileId, sha256Hex }: StoredFile,
  overrides: Partial<typeof documentProcessingRuns.$inferInsert> = {},
) => ({
  id: createSafeId<"documentProcessingRun">(),
  organizationId: ids.orgA,
  workspaceId: ids.wsA1,
  entityId,
  entityVersionId: versionId,
  fieldId,
  sourceFileId: fileId,
  sourceSha256Hex: sha256Hex,
  kind: "native-extraction" as const,
  requestSource: "upload" as const,
  status: "queued" as const,
  createdAt: new Date("2026-01-03T00:00:00.000Z"),
  ...overrides,
});

test("before any text is read, the first of two files is the source", async () => {
  const document = await seedDocument({ files: 2 });

  expect((await sources(document)).shown).toBe(
    fileOf(document.current, 0).fieldId,
  );
});

test.each(["queued", "running", "failed"] as const)(
  "before any text is read, the file of the latest %s reading is the source",
  async (status) => {
    const document = await seedDocument({ files: 2 });
    const first = fileOf(document.current, 0);
    const second = fileOf(document.current, 1);
    const on = (day: string) => new Date(`${day}T00:00:00.000Z`);
    await testDb.insert(documentProcessingRuns).values([
      run(document, first, { createdAt: on("2026-01-03") }),
      run(document, second, { createdAt: on("2026-01-04"), status }),
      // Later, but each is another kind of work, done, or of another version.
      run(document, first, { createdAt: on("2026-01-05"), kind: "ocr" }),
      run(document, first, {
        createdAt: on("2026-01-06"),
        processorVersion: 2,
        status: "succeeded",
      }),
      run(document, fileOf(document.earlier, 0), {
        createdAt: on("2026-01-07"),
      }),
    ]);

    // OCR on the first file started later. The extraction source below
    // deliberately continues to describe the native run on the second.
    expect((await read(document)).fileText).toEqual({
      fieldId: first.fieldId,
      status: "pending",
    });
    expect((await sources(document)).shown).toBe(second.fieldId);
  },
);

test.each(["queued", "running", "failed"] as const)(
  "a native read marked %s reports only unfinished work",
  async (status) => {
    const document = await seedDocument({ files: 1 });
    const file = fileOf(document.current, 0);
    await testDb
      .insert(documentProcessingRuns)
      .values(run(document, file, { status }));
    expect((await read(document)).fileText).toEqual(
      status === "failed" ? null : { fieldId: file.fieldId, status: "pending" },
    );
  },
);

test.each(["replacement", "ocr", "scheduled retry"] as const)(
  "a pending read of the current file is reported for %s",
  async (kind) => {
    const document = await seedDocument({ files: 1 });
    const file = fileOf(document.current, 0);
    if (kind === "replacement") {
      await storeText(document, { source: fileOf(document.earlier, 0) });
    }
    await testDb.insert(documentProcessingRuns).values(
      run(document, file, {
        kind: kind === "ocr" ? "ocr" : "native-extraction",
        ...(kind === "scheduled retry"
          ? {
              status: "failed" as const,
              nextAttemptAt: new Date("2026-01-05T00:00:00.000Z"),
            }
          : {}),
      }),
    );
    expect((await read(document)).fileText).toEqual({
      fieldId: file.fieldId,
      status: "pending",
    });
  },
);

test("another file’s pending read does not stand for this file", async () => {
  const document = await seedDocument({ files: 1 });
  const file = fileOf(document.current, 0);
  await testDb
    .insert(documentProcessingRuns)
    .values(run(document, file, { sourceSha256Hex: "b".repeat(64) }));
  expect((await read(document)).fileText).toBeNull();
});

test("of two readings asked for at the same moment, the later id decides", async () => {
  const document = await seedDocument({ files: 2 });
  const second = fileOf(document.current, 1);
  const earlierRun = run(document, fileOf(document.current, 0));
  const laterRun = run(document, second);
  await testDb.insert(documentProcessingRuns).values([laterRun, earlierRun]);

  expect((await sources(document)).shown).toBe(second.fieldId);
});

test("a refused e-mail filing is reported on the file it was about, while that file is there", async () => {
  const document = await seedDocument({ files: 2, emptiedCell: true });
  const refused = fileOf(document.current, 1);
  const refuse = async (sourceFileId: string) =>
    await testDb
      .update(entityVersions)
      .set({ emailFilingRefusal: { sourceFileId, reason: "no_sender" } })
      .where(eq(entityVersions.id, document.current.id));

  await refuse(refused.fileId);
  expect((await read(document)).emailFilingRefusal).toEqual({
    fieldId: refused.fieldId,
    reason: "no_sender",
  });

  await refuse(fileOf(document.earlier, 1).fileId);
  expect((await read(document)).emailFilingRefusal).toBeNull();
});

test("citations of the version before are left out", async () => {
  const document = await seedDocument({ files: 1 });
  await storeText(document, { source: fileOf(document.current, 0) });
  const citation = (
    entityVersionId: SafeId<"entityVersion">,
    ordinal: number,
  ) => ({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: document.entityId,
    entityVersionId,
    extractedAt: new Date("2026-01-03T00:00:00.000Z"),
    ordinal,
    start: ordinal * 20,
    end: ordinal * 20 + 18,
    rawText: `ECLI:EU:C:2020:55${ordinal}`,
    kind: "decision" as const,
    identifier: { type: "ecli" as const, value: `ECLI:EU:C:2020:55${ordinal}` },
    resolution: "unresolved" as const,
  });
  await testDb
    .insert(documentCitations)
    .values([
      citation(document.current.id, 0),
      citation(document.earlier.id, 1),
    ]);

  const shown = await read(document);

  expect(shown.citations?.map(({ rawText }) => rawText)).toEqual([
    "ECLI:EU:C:2020:550",
  ]);
  expect(shown.hasMoreCitations).toBe(false);
});
