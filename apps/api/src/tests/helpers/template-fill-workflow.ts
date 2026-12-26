import { afterAll, beforeAll } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { deepStrictEqual, strictEqual } from "node:assert";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { validateLetterhead } from "@stll/docx-authoring/letterhead";
import {
  createDocx,
  createEmptyDocument,
  extractDocxText,
  paragraph,
  parseDocx,
} from "@stll/folio-core/server";

import { safeDbFromScoped, type ScopedDb } from "@/api/db/safe-db";
import {
  auditLogs,
  organizationSettings,
  properties,
  templateFills,
  templates,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import type create from "@/api/handlers/templates/fills/create";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { executeRowsTransaction } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  type ActorFixture,
  withPostgresActor,
} from "@/api/tests/helpers/postgres-actor-workflow";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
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
export const noticeBody = [
  { text: "Notice to June Fenwick", style: "Recipient" },
  { text: "Respond within 10 days." },
];

export const notice = async (authored?: "header" | "footer") => {
  const doc = createEmptyDocument();
  doc.package.styles = {
    styles: [
      {
        type: "paragraph",
        styleId: "Recipient",
        name: "Recipient",
        rPr: { fontSize: 31 },
      },
    ],
  };
  doc.package.document.content = [
    paragraph("Notice to {{client}}", { styleId: "Recipient" }),
    paragraph("Respond within 10 days."),
  ];
  if (authored) {
    const rId = "rIdBand";
    const parts = new Map([
      [
        rId,
        {
          type: authored,
          hdrFtrType: "default" as const,
          content: [paragraph("County Court")],
        },
      ],
    ]);
    const ref = [{ type: "default" as const, rId }];
    if (authored === "header") {
      doc.package.headers = parts;
      doc.package.document.finalSectionProperties = { headerReferences: ref };
    } else {
      doc.package.footers = parts;
      doc.package.document.finalSectionProperties = { footerReferences: ref };
    }
  }
  return new Uint8Array(await createDocx(doc));
};

export const readNotice = async (bytes: Uint8Array) => {
  const { paragraphs } = await extractDocxText(bytes);
  deepStrictEqual(
    paragraphs
      .filter(({ source }) => source === "body")
      .map(({ index: _index, source: _source, ...body }) => body),
    noticeBody,
  );
  const doc = await parseDocx(bytes, { preloadFonts: false });
  const recipient = doc.package.styles?.styles.find(
    ({ styleId }) => styleId === "Recipient",
  );
  strictEqual(recipient?.rPr?.fontSize, 31);
  const section = doc.package.document.finalSectionProperties;
  const stories = [];
  for (const kind of ["header", "footer"]) {
    const refs =
      kind === "header" ? section?.headerReferences : section?.footerReferences;
    const linked = paragraphs.filter(({ source }) => source === kind);
    deepStrictEqual(
      refs?.map(({ type }) => type) ?? [],
      linked.map(() => "default"),
    );
    for (const { text } of linked) {
      stories.push({ kind, label: text });
    }
  }
  return stories;
};

/** What saving a fill into a matter answers. */
export type StoredFill = Extract<
  Awaited<ReturnType<typeof create.handler>>,
  { fieldId: unknown }
>;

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
    ranOn: null,
  },
  readContents: readNotice,
  expectedContents,
});

type Fixture = Awaited<ReturnType<typeof getRlsFixture>>;
const seed = async (
  fixture: Pick<ActorFixture, "ids">,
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

/** A stored template in a Postgres matter that takes documents. */
export const withPostgresTemplateFill = async (
  databaseUrl: string,
  run: (data: Awaited<ReturnType<typeof seed>>) => Promise<void>,
) =>
  await withPostgresActor(databaseUrl, async (fixture, { scopedDb }) => {
    const { testDb, ids } = fixture;
    await testDb
      .insert(organizationSettings)
      .values({ organizationId: ids.orgA })
      .onConflictDoNothing();
    await testDb.insert(properties).values({
      id: createSafeId<"property">(),
      workspaceId: ids.wsA1,
      name: "Documents",
      status: "fresh",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    });
    const data = await seed(fixture, scopedDb, "matter");
    try {
      await run(data);
    } finally {
      data.store.stop();
    }
  });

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
