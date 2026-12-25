import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { entities, entityVersions, fields, properties } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import readHiddenText from "@/api/handlers/entities/hidden-text/get";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import { recordPdfHiddenTextCheck } from "@/api/lib/files/record-pdf-hidden-text-check";
import type { ModelPdfCheck } from "@/api/lib/files/visible-pdf";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

const PDF_SHA256 = "c".repeat(64);

export const HIDDEN_TEXT_FOUND = {
  status: "read",
  pageCount: 2,
  hiddenTotal: 1,
  hidden: [
    {
      pageNumber: 2,
      text: "Liability cap ten million",
      reason: "noContrast",
      box: { left: 72, top: 72, width: 120, height: 12 },
    },
  ],
  shown: { pages: ["First", "Second"], hidingPages: [2], scannedPages: [] },
} satisfies ModelPdfCheck;

type Matter = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/** The property a matter's documents hold their file in. */
export const seedFileProperty = async (
  db: TestDatabase,
  { workspaceId }: Matter,
) => {
  const propertyId = createSafeId<"property">();
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  return propertyId;
};

type SeedPdfOptions = Matter & {
  /** Null for a file no reading has recorded a result for. */
  check: ModelPdfCheck | null;
  encrypted?: boolean;
  mimeType?: string;
  propertyId: SafeId<"property">;
};

/** A document with one PDF and the result of its hidden-text check. */
export const seedCheckedPdf = async (
  db: TestDatabase,
  {
    check,
    encrypted = false,
    mimeType = PDF_MIME_TYPE,
    organizationId,
    propertyId,
    workspaceId,
  }: SeedPdfOptions,
) => {
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Contract.pdf",
  });
  await db
    .insert(entityVersions)
    .values({ id: entityVersionId, entityId, workspaceId });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(fields).values({
    id: fieldId,
    workspaceId,
    propertyId,
    entityVersionId,
    content: {
      version: 1,
      type: "file",
      id: createSafeId<"userFile">(),
      fileName: "Contract.pdf",
      mimeType,
      sizeBytes: 1000,
      encrypted,
      sha256Hex: PDF_SHA256,
      pdfFileId: null,
    },
  });
  if (check !== null) {
    await recordPdfHiddenTextCheck(
      asTestRaw<Parameters<typeof recordPdfHiddenTextCheck>[0]>(db),
      {
        check,
        entityId,
        entityVersionId,
        organizationId,
        sourceSha256Hex: PDF_SHA256,
        workspaceId,
      },
    );
  }
  return { entityId, fieldId };
};

type HiddenTextScalingFixture = Matter & {
  database: TestDatabase;
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  userId: SafeId<"user">;
};

type SeedHiddenTextScalingOptions = Matter & {
  size: number;
  userId: SafeId<"user">;
};

/** One checked document among `size` others of the same matter. */
export const seedHiddenTextScaling = async (
  database: TestDatabase,
  { size, userId, ...matter }: SeedHiddenTextScalingOptions,
): Promise<HiddenTextScalingFixture> => {
  const propertyId = await seedFileProperty(database, matter);
  const document = { ...matter, propertyId, check: HIDDEN_TEXT_FOUND };
  const target = await seedCheckedPdf(database, document);
  for (let index = 0; index < size; index += 1) {
    await seedCheckedPdf(database, document);
  }
  return {
    ...matter,
    ...target,
    database: withQueryLogger(database, queryCountLogger),
    userId,
  };
};

export const hiddenTextScalingScenario = {
  name: "hidden text of a document",
  definition: readHiddenText,
  measure: async ({
    database,
    entityId,
    fieldId,
    organizationId,
    userId,
    workspaceId,
  }: HiddenTextScalingFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await readHiddenText.handler(
        createTestHandlerContext<Parameters<typeof readHiddenText.handler>[0]>({
          safeDb: createSafeDb(
            markRlsDatabase(database),
            [workspaceId],
            organizationId,
            userId,
          ),
          scopedDb: NO_DB,
          audit: NO_AUDIT,
          workspaceId,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          params: { workspaceId, entityId, fieldId },
        }),
      );
      if (!("findings" in response)) {
        return panic("Hidden text scaling requires a finding");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.findings.hidden.length,
      };
    }),
};
