/**
 * The bilingual copy of a stored document. A plain copy, its two columns and
 * the refusal of one language twice are in
 * `tests/workflows/entities.bilingual.create.postgres.test.ts`.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { REQUEST_OUT_OF_TIME_CODE } from "@stll/api-contract/refusal-constants";
import type { Paragraph } from "@stll/docx-core/model";
import { readDocxZip } from "@stll/docx-core/zip";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core";
import { readBilingualDocx } from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import { fields } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { loadEntityVersionDocxBuffer } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import { scanFile } from "@/api/lib/file-scan/scan";
import { getScanWarnings } from "@/api/lib/file-scan/warnings";
import { createFileKey } from "@/api/lib/files/utils";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import {
  applicationRoleDatabase,
  driverScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createBilingualEntityHandler } from "./create";

const testState = createTestState({ file: import.meta.path, config: envBase });

let database: TestDatabase;
let ids: TestIds;
let store: FakeS3;
let analytics: RecordingAnalytics;

type Dependencies = NonNullable<
  Parameters<typeof createBilingualEntityHandler>[0]
>;

const REAL: Dependencies = {
  createEntityFromBuffer,
  getScanWarnings,
  loadEntityVersionDocxBuffer,
  scanFile,
};

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const clause = (text: string, styleId: string): Paragraph => ({
  type: "paragraph",
  formatting: { styleId },
  content: [{ type: "run", formatting: {}, content: [{ type: "text", text }] }],
});

/** Three clauses and a table. */
const contractDocx = async (): Promise<Uint8Array> => {
  const doc = createEmptyDocument({
    preset: createStellaStyleDocumentPreset(),
  });
  doc.package.document.content = [
    clause("Definitions", "ClauseHeading1"),
    clause("Agreement means this contract.", "ClauseParagraph1"),
    clause("Term", "ClauseHeading1"),
    {
      type: "table",
      rows: [
        {
          type: "tableRow",
          cells: [{ type: "tableCell", content: [clause("Name:", "Normal")] }],
        },
      ],
    },
  ];
  return new Uint8Array(await createDocx(doc));
};

beforeEach(async () => {
  testState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  store = startFakeS3();
  analytics = installRecordingAnalytics();

  const bytes = await contractDocx();
  await database
    .update(fields)
    .set({
      content: {
        encrypted: false,
        fileName: "Smlouva.docx",
        id: ids.fileObjectA1,
        mimeType: DOCX_MIME_TYPE,
        pdfFileId: null,
        sha256Hex: sha256Hex(bytes),
        sizeBytes: bytes.byteLength,
        type: "file",
        version: 1,
      },
    })
    .where(eq(fields.id, ids.fileFieldA1));
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      fileId: ids.fileObjectA1,
      mimeType: DOCX_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    }),
    bytes,
    DOCX_MIME_TYPE,
  );
});

afterEach(() => {
  analytics.restore();
  store.stop();
});

/** Copies the contract as member A1, with the keys of the files that stored. */
const copyContract = async (dependencies: Partial<Dependencies> = {}) => {
  const bilingual = createBilingualEntityHandler({ ...REAL, ...dependencies });
  const request = new Request("https://example.test/entities/bilingual");
  const memberDatabase = applicationRoleDatabase(database);
  const before = new Set(store.objects.keys());
  // Reading and search of the copy would follow the commit; they are left out.
  const answer = await withLostCommitEffects(
    async () =>
      await bilingual.handler(
        createTestHandlerContext<Parameters<typeof bilingual.handler>[0]>({
          audit: createAuditRecorder({
            organizationId: ids.orgA,
            request,
            server: null,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
          }),
          body: {
            entityId: ids.entityA1,
            fieldId: ids.fileFieldA1,
            sourceLang: "cs",
            targetLang: "en",
          },
          request,
          safeDb: createSafeDb(
            memberDatabase,
            [ids.wsA1],
            ids.orgA,
            ids.userA1,
          ),
          scopedDb: driverScopedDb(
            createScopedDb(memberDatabase, [ids.wsA1], ids.orgA, ids.userA1),
          ),
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          workspaceId: ids.wsA1,
        }),
      ),
  );
  return {
    answer,
    storedKeys: [...store.objects.keys()].filter((key) => !before.has(key)),
  };
};

test("a table of the source stands above its copy in a valid, stored Word file", async () => {
  const scanned: Omit<Parameters<typeof scanFile>[0], "buffer">[] = [];
  const { answer, storedKeys } = await copyContract({
    scanFile: async (file) => {
      const { buffer: _, ...described } = file;
      scanned.push(described);
      return await scanFile(file);
    },
  });

  if (!("entityId" in answer)) {
    panic("The contract was not copied", answer);
  }
  expect(answer).toMatchObject({
    fileName: "Smlouva (CS-EN).docx",
    rowCount: 4,
    warnings: [],
  });
  const field = await database.query.fields.findFirst({
    columns: { content: true },
    where: { id: { eq: toSafeId<"field">(answer.fieldId) } },
  });
  if (field?.content.type !== "file") {
    panic("The copy has no file");
  }
  // The one new file is the one the document names.
  const key = `${envBase.S3_BUCKET}/${createFileKey({
    fileId: field.content.id,
    mimeType: DOCX_MIME_TYPE,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
  })}`;
  expect(storedKeys).toEqual([key]);
  const bytes = store.objects.get(key)?.bytes ?? panic("The copy is stored");
  expect(field.content).toMatchObject({
    fileName: "Smlouva (CS-EN).docx",
    mimeType: DOCX_MIME_TYPE,
    sha256Hex: sha256Hex(bytes),
  });
  expect(scanned).toEqual([
    { declaredMimeType: DOCX_MIME_TYPE, fileName: "Smlouva (CS-EN).docx" },
  ]);

  const stored = new Uint8Array(bytes).buffer;
  expect(await validateDocxBuffer(stored)).toEqual({ valid: true });
  expect(
    (await readBilingualDocx(stored)).find((row) => row.kind === "table"),
  ).toMatchObject({ kind: "table", layout: "stacked" });
  const zip = await readDocxZip(stored);
  const xml = await zip.entry("word/document.xml")?.text();
  // The cell's text stands in the source table and in its copy.
  expect(xml?.split("Name:")).toHaveLength(3);
  expect(analytics.exceptions()).toEqual([]);
});

describe("nothing is stored", () => {
  test("once reading the source took all of the time", async () => {
    const startedAt = 1000;
    const clock = spyOn(performance, "now").mockReturnValue(startedAt);
    let scans = 0;
    try {
      const { changes, result } = await changedRows(database, {
        act: async () =>
          await copyContract({
            loadEntityVersionDocxBuffer: async (options) => {
              const loaded = await loadEntityVersionDocxBuffer(options);
              clock.mockReturnValue(startedAt + REQUEST_WORK_LIMIT_MS);
              return loaded;
            },
            scanFile: async (file) => {
              scans += 1;
              return await scanFile(file);
            },
          }),
      });

      expect(result).toMatchObject({
        answer: { code: 503, response: { code: REQUEST_OUT_OF_TIME_CODE } },
        storedKeys: [],
      });
      expect(scans).toBe(0);
      expect(changes).toEqual({});
    } finally {
      clock.mockRestore();
    }
  });

  test("of a copy the scan rejects, and that is no failure of the server", async () => {
    const { changes, result } = await changedRows(database, {
      act: async () =>
        await copyContract({
          scanFile: async () =>
            await Promise.resolve(
              Result.ok({
                findings: [
                  {
                    message: "content does not match",
                    rule: "mime-magic-mismatch",
                    severity: "reject",
                  },
                ],
                verdict: "reject",
              }),
            ),
        }),
    });

    expect(result).toMatchObject({
      answer: {
        code: 422,
        response: {
          message: "Bilingual document rejected: content does not match",
        },
      },
      storedKeys: [],
    });
    expect(changes).toEqual({});
    expect(analytics.exceptions()).toEqual([]);
  });
});
