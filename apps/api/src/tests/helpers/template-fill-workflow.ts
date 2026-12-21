import { afterAll, beforeAll } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { validateLetterhead } from "@stll/docx-authoring/letterhead";
import { ZipArchive } from "@stll/docx-core/zip";
import { OOXML_NS } from "@stll/docx-utils";

import { safeDbFromScoped, type ScopedDb } from "@/api/db/safe-db";
import {
  auditLogs,
  organizationSettings,
  templateFills,
  templates,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { executeRowsTransaction } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  letterheadTemplate,
  wireTemplateStories,
} from "@/api/tests/helpers/template-stories";
import { installPgliteMigration } from "@/api/tests/pglite-schema";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

export const firm = "Willow Bridge Counsel";
export const values = { client: "June Fenwick" };
export const cleanFill = {
  unmatchedPlaceholders: [],
  unusedValues: [],
  clauseWarnings: [],
  aiFieldErrors: [],
  structureErrors: [],
};
export const refusal = {
  code: 404,
  response: { message: "Template not found" },
};
const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

export const notice = async (authored?: "header" | "footer") => {
  const zip = await ZipArchive.read(
    await minimalDocx(`${paragraph("Notice to {{client}}")}<w:sectPr/>`),
  );
  if (authored) {
    const tag = authored === "header" ? "hdr" : "ftr";
    zip.set(
      `word/${authored}1.xml`,
      `<w:${tag} xmlns:w="${OOXML_NS.w}">${paragraph("County Court")}</w:${tag}>`,
    );
    await wireTemplateStories(zip);
  }
  return await zip.generate({ compression: "store" });
};

export const readNotice = async (bytes: Uint8Array) => {
  const zip = await ZipArchive.read(bytes);
  const xml = await zip.entry("word/document.xml")?.text();
  ok(xml);
  ok(xml.includes("June Fenwick") && !xml.includes("{{client}}"));
  const stories = [];
  for (const kind of ["header", "footer"]) {
    const entry = zip.entry(`word/${kind}1.xml`);
    deepStrictEqual(
      Array.from(xml.matchAll(new RegExp(`<w:${kind}Reference\\b`, "gu")))
        .length,
      entry ? 1 : 0,
    );
    if (!entry) {
      continue;
    }
    const story = await entry.text();
    const label = /<w:t(?: [^>]*)?>([^<]+)<\/w:t>/u.exec(story)?.at(1);
    stories.push({ kind, label });
  }
  return stories;
};

export const noticeDelivery = (
  owner: { organizationId: string; userId: string },
  expectedContents: Awaited<ReturnType<typeof readNotice>>,
) => ({
  metadata: {
    userId: owner.userId,
    organizationId: owner.organizationId,
    fileName: "filled-notice.docx",
    contentType: DOCX_MIME_TYPE,
    diagnostics: {
      ...cleanFill,
      undecidedConditions: [],
      unrestoredFields: [],
    },
  },
  readContents: readNotice,
  expectedContents,
});

type Fixture = Awaited<ReturnType<typeof getRlsFixture>>;
const seed = async (
  fixture: Fixture,
  scopedDb: ScopedDb,
  mode: "matter" | "download" | "preview",
) => {
  const {
    orgA: organizationId,
    userA1: userId,
    wsA1: workspaceId,
  } = fixture.ids;
  const templateId = createSafeId<"template">();
  const s3Key = buildTemplateS3Key(organizationId, templateId);
  const bytes = await notice();
  const docx = (
    await validateLetterhead(await letterheadTemplate(firm))
  ).unwrap();
  await scopedDb(async (tx) => {
    await tx
      .update(organizationSettings)
      .set({ letterheadDocx: Buffer.from(docx), letterheadRevision: "first" })
      .where(eq(organizationSettings.organizationId, organizationId));
    await tx.insert(templates).values({
      id: templateId,
      organizationId,
      createdBy: userId,
      name: "Notice",
      fileName: "notice.docx",
      scanState: "scanned",
      sizeBytes: bytes.byteLength,
      s3Key,
    });
  });
  const store = startFakeS3();
  const put = (source: Uint8Array) =>
    store.put(envBase.S3_BUCKET, s3Key, source, DOCX_MIME_TYPE);
  put(bytes);
  const request = new Request(
    `https://example.test/v1/templates/${templateId}/fill`,
    { method: "POST" },
  );
  const audit = createAuditRecorder({
    organizationId,
    userId,
    request,
    server: null,
    workspaceId: mode === "matter" ? workspaceId : null,
  });
  const auditActions = async () =>
    await scopedDb(async (tx) =>
      (
        await tx
          .select({ action: auditLogs.action })
          .from(auditLogs)
          .where(eq(auditLogs.resourceId, templateId))
      ).map((row) => row.action),
    );
  const fills = async () =>
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            status: templateFills.status,
            format: templateFills.format,
          })
          .from(templateFills)
          .where(eq(templateFills.templateId, templateId)),
    );
  const context = {
    request,
    safeDb: safeDbFromScoped(scopedDb),
    scopedDb,
    user: { id: userId },
    session: { id: null, activeOrganizationId: organizationId },
    workspaceId,
    audit,
  };
  return {
    context,
    templateId,
    store,
    put,
    s3Key,
    organizationId,
    userId,
    workspaceId,
    fills,
    auditActions,
  };
};

// Each workflow sees its own writes on the scoped connection. Roll back changes
// to the shared organization setting and all created documents together.
export const templateFillFixture = (
  mode: "matter" | "preview" | "download",
) => {
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await getRlsFixture();
    if (mode === "download") {
      await fixture.testDb.transaction(async (db) => {
        const [census] = await db
          .select({
            installed: sql<boolean>`to_regprocedure('public.file_comparison_outstanding_capacity()') IS NOT NULL`,
          })
          .from(sql`(values (1)) as probe(id)`);
        if (!census?.installed) {
          await installPgliteMigration({
            db,
            migrationPath: path.resolve(
              import.meta.dir,
              "../../../drizzle/20261120170600_file_comparison_capacity_census/migration.sql",
            ),
          });
        }
      });
    }
  }, 120_000);
  afterAll(async () => await releaseRlsFixture());
  return async (
    run: (data: Awaited<ReturnType<typeof seed>>) => Promise<void>,
  ) => {
    const { ids, dryScopedQuery } = fixture;
    await dryScopedQuery(
      [ids.wsA1],
      ids.orgA,
      async (tx) => {
        const data = await seed(
          fixture,
          async (callback) => await callback(executeRowsTransaction(tx)),
          mode,
        );
        try {
          // dryScopedQuery rolls the write back. Workers must only see committed files.
          await withDeferredCommitEffects(
            async () => await run(data),
            () => false,
          );
        } finally {
          data.store.stop();
        }
      },
      ids.userA1,
    );
  };
};
