import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { eq, getTableColumns, getTableName, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  auditLogs,
  bufferObjectCleanupIntents,
  cellMetadata,
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  justifications,
  playbookDefinitions,
  properties,
  propertyDependencies,
  searchProjectionRepairQueue,
  workspaceContacts,
  workspaceMembers,
  workspaces,
  workspaceViews,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { createScopedDb, withSnapshotRunner } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { THUMBNAIL_MIME_TYPE } from "@/api/lib/files/image-derivative";
import type { OrganizationFileDeletionDb } from "@/api/lib/files/organization-file-deletion-db";
import { createFileKey } from "@/api/lib/files/utils";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { requestNativeExtractionRuns } from "@/api/lib/search/process-extraction";
import {
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
import { isRecord } from "@/api/lib/type-guards";
import type { ViewLayout } from "@/api/lib/views-schema";
import { withCommitFault } from "@/api/tests/helpers/commit-faults";
import type { CommitFault } from "@/api/tests/helpers/commit-faults";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createDuplicateWorkspace } from "./duplicate";
import type { DuplicateWorkspaceDependencies } from "./duplicate";

const testState = createTestState({ file: import.meta.path, config: env });
const ids = createTestIds();
const organizationId = ids.orgA;
const sourceId = ids.wsA1;
const DAY = "2026-03-02T09:00:00.000Z";
const CELL_AUTHOR = ids.userA2;

const pdfFileId = Bun.randomUUIDv7();
const scanFileId = Bun.randomUUIDv7();
const scanPdfId = Bun.randomUUIDv7();
const thumbnailId = Bun.randomUUIDv7();

const agreement = {
  version: 1,
  type: "file",
  id: ids.fileObjectA1,
  fileName: "agreement.docx",
  mimeType: DOCX_MIME_TYPE,
  sizeBytes: 1024,
  encrypted: false,
  sha256Hex: "a".repeat(64),
  pdfFileId,
  pdfDerivative: { status: "ready" },
  thumbnailFileId: null,
} satisfies FieldContent;
const scan = {
  version: 1,
  type: "file",
  id: scanFileId,
  fileName: "evidence.png",
  mimeType: "image/png",
  sizeBytes: 2048,
  encrypted: false,
  sha256Hex: "b".repeat(64),
  pdfFileId: scanPdfId,
  pdfDerivative: { status: "ready" },
  placeholder: "data:image/png;base64,AAAA",
  thumbnailDerivative: { status: "ready" },
  thumbnailFileId: thumbnailId,
} satisfies FieldContent;

const SOURCE_FILES = [
  { id: agreement.id, mimeType: DOCX_MIME_TYPE },
  { id: pdfFileId, mimeType: PDF_MIME_TYPE },
  { id: scanFileId, mimeType: "image/png" },
  { id: scanPdfId, mimeType: PDF_MIME_TYPE },
  { id: thumbnailId, mimeType: THUMBNAIL_MIME_TYPE },
];

let testDb: TestDatabase;
let fake: FakeS3;

const storeKey = (
  workspaceId: SafeId<"workspace">,
  { id, mimeType }: { id: string; mimeType: string },
) =>
  `${envBase.S3_BUCKET}/${createFileKey({
    organizationId,
    workspaceId,
    fileId: id,
    mimeType,
  })}`;

/** One matter that uses every column a copy carries. */
const seedMatter = async () => {
  // Features are granted only to a verified address.
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  await testDb
    .update(workspaces)
    .set({
      billingNarrativeLanguage: "cs",
      billingReference: "BILL-123",
      color: "blue",
      documentNamingEnabled: true,
      leadUserId: ids.userA2,
      visibility: "all_members",
    })
    .where(eq(workspaces.id, sourceId));
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: sourceId, userId: ids.userA2 });
  await testDb
    .update(workspaceContacts)
    .set({ isPrimary: true, notes: "Represented by counsel" })
    .where(eq(workspaceContacts.id, ids.wsContactA1));

  const playbookId = createSafeId<"playbookDefinition">();
  await testDb.insert(playbookDefinitions).values({
    id: playbookId,
    organizationId,
    name: "Lease review",
    positions: { version: 3, items: [] },
  });
  const classifierId = createSafeId<"property">();
  const verdictId = createSafeId<"property">();
  const position = Bun.randomUUIDv7();
  await testDb
    .update(properties)
    .set({ system: true, kinds: ["document"] })
    .where(eq(properties.id, ids.filePropertyA1));
  await testDb
    .update(properties)
    .set({ playbookSourceId: position, playbookDefinitionId: playbookId })
    .where(eq(properties.id, ids.propertyA1));
  await testDb.insert(properties).values([
    {
      id: classifierId,
      workspaceId: sourceId,
      name: "Document type",
      content: {
        type: "single-select",
        version: 1,
        options: [{ color: "blue", value: "Contract" }],
        fallback: null,
      },
      tool: { type: "ai-model", version: 1, prompt: "Classify the document." },
      status: "fresh",
      kinds: ["document"],
      role: "document-type-classifier",
    },
    {
      id: verdictId,
      workspaceId: sourceId,
      name: "Rent verdict",
      content: { type: "text", version: 1 },
      tool: {
        type: "playbook-verdict",
        version: 1,
        askPropertyId: ids.propertyA1,
        rule: {
          kind: "propertyConstraint",
          condition: {
            type: "group",
            combinator: "and",
            children: [
              {
                type: "predicate",
                operand: { type: "property", propertyId: ids.propertyA1 },
                op: "is_not_empty",
              },
            ],
          },
        },
        severity: "medium",
        tiers: { fallbacks: [], acceptableRules: [], notAcceptableRules: [] },
      },
      status: "stale",
      playbookSourceId: position,
      playbookDefinitionId: playbookId,
    },
  ]);
  await testDb.insert(propertyDependencies).values([
    {
      workspaceId: sourceId,
      propertyId: classifierId,
      dependsOnPropertyId: ids.filePropertyA1,
    },
    {
      workspaceId: sourceId,
      propertyId: verdictId,
      dependsOnPropertyId: ids.propertyA1,
      condition: {
        type: "predicate",
        operand: { type: "property", propertyId: ids.propertyA1 },
        op: "is_not_empty",
      },
    },
  ]);

  const everyLayout = {
    version: 1,
    filters: [
      {
        type: "predicate",
        operand: { type: "property", propertyId: classifierId },
        op: "is_not_empty",
      },
    ],
    sorts: [{ propertyId: ids.propertyA1, desc: true }],
    hiddenProperties: [ids.propertyA1dep],
    calculations: [{ propertyId: ids.propertyA1, kind: "count-filled" }],
  } satisfies Partial<ViewLayout>;
  const layouts = {
    Review: {
      ...everyLayout,
      type: "table",
      columnOrder: [ids.filePropertyA1, verdictId, ids.propertyA1],
      columnPinning: [ids.filePropertyA1],
      groupByPropertyId: classifierId,
    },
    Board: {
      ...everyLayout,
      type: "kanban",
      groupByPropertyId: "_status",
      subgroupByPropertyId: classifierId,
    },
    Calendar: {
      ...everyLayout,
      type: "calendar",
      datePropertyId: ids.propertyA1,
      endDatePropertyId: ids.propertyA1dep,
      additionalDatePropertyIds: [ids.propertyA1dep],
      mode: "month",
    },
    Timeline: {
      ...everyLayout,
      type: "timeline",
      startDatePropertyId: ids.propertyA1,
      endDatePropertyId: ids.propertyA1dep,
      groupByPropertyId: classifierId,
      zoom: "week",
      showTable: true,
    },
    Files: { ...everyLayout, type: "filesystem" },
  } satisfies Record<string, ViewLayout>;
  await testDb.insert(workspaceViews).values(
    Object.entries(layouts).map(([name, layout], position_) => ({
      workspaceId: sourceId,
      name,
      layout,
      position: position_,
    })),
  );

  const folderId = createSafeId<"entity">();
  const subfolderId = createSafeId<"entity">();
  const scanId = createSafeId<"entity">();
  const hearingId = createSafeId<"entity">();
  const linkId = createSafeId<"entity">();
  const author = { createdBy: CELL_AUTHOR, lastEditedBy: CELL_AUTHOR };
  await testDb.insert(entities).values([
    {
      ...author,
      id: folderId,
      workspaceId: sourceId,
      kind: "folder",
      name: "Contracts",
    },
    {
      ...author,
      id: subfolderId,
      workspaceId: sourceId,
      kind: "folder",
      name: "Leases",
      parentId: folderId,
    },
    {
      ...author,
      id: scanId,
      workspaceId: sourceId,
      kind: "document",
      name: "evidence.png",
      parentId: folderId,
    },
    {
      ...author,
      id: hearingId,
      workspaceId: sourceId,
      kind: "task",
      name: "Hearing",
      status: "in_progress",
      priority: "high",
      dueDate: "2026-03-02",
      agendaKind: "hearing",
      startAt: new Date(DAY),
      endAt: new Date("2026-03-02T10:00:00.000Z"),
      occurredAt: new Date("2026-03-02T09:30:00.000Z"),
      remindAt: new Date("2026-03-01T09:00:00.000Z"),
      allDay: true,
      timeZone: "Europe/Prague",
      location: "Room 12",
      onlineMeetingUrl: "https://meet.example.test/hearing",
      availability: "busy",
      sensitivity: "private",
      organizer: { email: "clerk@example.test", name: "Clerk" },
      attendees: [{ email: "party@example.test", name: "Party" }],
      recurrence: { pattern: "weekly", range: null },
      agendaSource: "manual",
      sortOrder: "a5",
    },
    {
      ...author,
      id: linkId,
      workspaceId: sourceId,
      kind: "link",
      name: "Land register",
      metadata: { url: "https://register.example.test/12" },
    },
  ]);
  await testDb
    .update(entities)
    .set({ name: agreement.fileName, parentId: subfolderId })
    .where(eq(entities.id, ids.entityA1));
  const versionOf = async (entityId: SafeId<"entity">) => {
    const id = createSafeId<"entityVersion">();
    await testDb
      .insert(entityVersions)
      .values({ id, workspaceId: sourceId, entityId });
    await testDb
      .update(entities)
      .set({ currentVersionId: id })
      .where(eq(entities.id, entityId));
    return id;
  };
  const scanVersionId = await versionOf(scanId);
  for (const entityId of [folderId, subfolderId, hearingId, linkId]) {
    await versionOf(entityId);
  }

  await testDb
    .update(fields)
    .set({ content: agreement })
    .where(eq(fields.id, ids.fileFieldA1));
  await testDb.insert(fields).values({
    workspaceId: sourceId,
    propertyId: ids.filePropertyA1,
    entityVersionId: scanVersionId,
    content: scan,
  });
  await testDb
    .update(fields)
    .set({
      aiSettlement: { type: "value", runId: "run-1", settledAt: DAY },
    })
    .where(eq(fields.id, ids.fieldA1));
  await testDb.insert(cellMetadata).values({
    workspaceId: sourceId,
    entityVersionId: ids.entityVersionA1,
    propertyId: ids.propertyA1,
    metadata: {
      version: 1,
      manualFlags: [],
      locked: true,
      lockProvenance: {
        lockedBy: CELL_AUTHOR,
        lockedAt: DAY,
        reason: "explicit",
      },
    },
    createdBy: CELL_AUTHOR,
    updatedBy: CELL_AUTHOR,
  });
  await testDb
    .update(justifications)
    .set({
      boundingBoxes: {
        version: 1,
        boxes: [{ pageNumber: 1, yMin: 1, xMin: 2, yMax: 3, xMax: 4 }],
      },
      content: {
        version: 1,
        blocks: [
          {
            kind: "pdf-bates",
            fileFieldId: ids.fileFieldA1,
            statements: [
              {
                text: "The rent is due monthly.",
                citations: [{ bates: "F0-0001", pageNumber: 1 }],
              },
            ],
          },
        ],
      },
      fileFieldIds: [ids.fileFieldA1],
    })
    .where(eq(justifications.id, ids.justificationA1));
};

testState.beforeAll(async () => {
  testDb = await getTestDb();
  await setupRlsTestData(testDb, ids);
  await seedMatter();
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
});
afterAll(async () => {
  await releaseTestDb();
});
beforeEach(() => {
  fake = startFakeS3();
  for (const file of SOURCE_FILES) {
    fake.put(
      envBase.S3_BUCKET,
      storeKey(sourceId, file).slice(`${envBase.S3_BUCKET}/`.length),
      `bytes of ${file.id}`,
      file.mimeType,
    );
  }
});
afterEach(() => {
  fake.stop();
});

const memberDb = () =>
  driverScopedDb(
    createScopedDb(
      testDb,
      {
        type: WORKSPACE_ACCESS_MODE.membership,
        serverValidatedWorkspaceIds: [],
      },
      organizationId,
      ids.userA1,
    ),
  );

type DuplicateOptions = {
  dependencies?: Partial<DuplicateWorkspaceDependencies>;
  includeContent?: boolean;
  /** Who may use the verification view: nobody, someone else, or the member. */
  invited?: "nobody" | "colleague" | "member";
  matterId?: SafeId<"workspace">;
  scopedDb?: ScopedDb;
};

/** As the member copies the matter; only the workers after it are left out. */
const duplicateMatter = async ({
  dependencies = {},
  includeContent = true,
  invited = "nobody",
  matterId = sourceId,
  scopedDb = memberDb(),
}: DuplicateOptions = {}) => {
  const queuedRuns: string[] = [];
  const safeDb = safeDbFromScoped(scopedDb);
  const duplicate = createDuplicateWorkspace({
    fileUsageDb: asTestRaw<OrganizationFileDeletionDb>(testDb),
    enqueueDocumentProcessingRun: async (runId) => {
      queuedRuns.push(runId);
    },
    enqueueEntitySearchRepairs,
    enqueueWorkspaceSearchRepairs,
    flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    requestNativeExtractionRuns,
    ...dependencies,
  });
  const request = new Request(
    `https://example.test/v1/workspaces/${matterId}/duplicate`,
  );
  const recorder = createAuditRecorder({
    organizationId,
    workspaceId: matterId,
    userId: ids.userA1,
    request,
    server: null,
  });
  const matters = async () =>
    (
      await testDb
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.organizationId, organizationId))
    ).map(({ id }) => id);
  const before = new Set(await matters());
  const response: unknown = await duplicate.handler(
    asTestRaw<Parameters<typeof duplicate.handler>[0]>({
      body: { includeContent },
      featureAccessSnapshot: createFeatureAccessSnapshot({
        organizationId,
        userId: ids.userA1,
        decisions: new Map([
          [
            "list-verification",
            decideFeatureAccess({
              registry: { "list-verification": { enrolment: "invitation" } },
              featureId: "list-verification",
              organizationId,
              userId: ids.userA1,
              user: { email: "member@example.test", emailVerified: true },
              membership: true,
              grants:
                invited === "nobody"
                  ? {}
                  : {
                      "list-verification": [
                        {
                          type: "member",
                          organizationId,
                          email: `${invited}@example.test`,
                        },
                      ],
                    },
            }),
          ],
        ]),
      }),
      // One connection, so nothing commits between two reads here.
      safeDb: withSnapshotRunner(safeDb, safeDb),
      scopedDb,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      request,
      route: "/v1/workspaces/:workspaceId/duplicate" satisfies ApiRoutePath,
      session: { activeOrganizationId: organizationId },
      user: { id: ids.userA1 },
      workspaceId: matterId,
      recordAuditEvent: recorder,
      createAuditRecorder: () => recorder,
    }),
  );
  return {
    created: (await matters()).filter((id) => !before.has(id)),
    queuedRuns,
    response,
  };
};

type Row = Record<string, unknown>;

type CopiedTable = {
  table: PgTable;
  matter: "id" | "workspace_id";
  /** What makes a row of the copy the counterpart of a source row. */
  pairedBy: (row: Row) => unknown;
  /** Every column a copy does not carry over, and why. */
  differs: Record<string, string>;
};

const NOT_TIED = "the copy is not tied to the outside record";
const COPIED: CopiedTable[] = [
  {
    table: workspaces,
    matter: "id",
    pairedBy: () => "the matter",
    differs: {
      name: "gains a number",
      reference: "the next free matter number",
      status: "only an active matter can be copied",
      last_activity_at: "time",
      created_at: "time",
      external_source: NOT_TIED,
      external_id: NOT_TIED,
      external_change_key: NOT_TIED,
      imported_at: NOT_TIED,
    },
  },
  {
    table: workspaceMembers,
    matter: "workspace_id",
    pairedBy: (row) => row["user_id"],
    differs: { created_at: "time" },
  },
  {
    table: workspaceContacts,
    matter: "workspace_id",
    pairedBy: (row) => row["contact_id"],
    differs: { created_at: "time" },
  },
  {
    table: properties,
    matter: "workspace_id",
    pairedBy: (row) => row["name"],
    differs: { created_at: "time", updated_at: "time" },
  },
  {
    table: propertyDependencies,
    matter: "workspace_id",
    pairedBy: (row) =>
      JSON.stringify([row["property_id"], row["depends_on_property_id"]]),
    differs: {},
  },
  {
    table: workspaceViews,
    matter: "workspace_id",
    pairedBy: (row) => row["name"],
    differs: { created_at: "time" },
  },
  {
    table: entities,
    matter: "workspace_id",
    pairedBy: (row) => row["name"],
    differs: {
      created_at: "time",
      updated_at: "time",
      created_by: "the person who copied",
      last_edited_by: "the person who copied",
      display_name: "a trigger, absent here, derives it from the name",
      doc_sequence: "numbered within its matter",
      duplicate_source_entity_id: "names the source of a single copied file",
      list_item_type: "a place on a list, and lists are not copied",
      read_only: "a copy can be edited",
      external_source: NOT_TIED,
      external_id: NOT_TIED,
      external_change_key: NOT_TIED,
      external_ical_uid: NOT_TIED,
      external_data: NOT_TIED,
    },
  },
  {
    table: entityVersions,
    matter: "workspace_id",
    pairedBy: (row) => row["entity_id"],
    // A copied document starts its own history at version 1.
    differs: Object.fromEntries(
      Object.values(getTableColumns(entityVersions))
        .filter(({ name }) => !["id", "entity_id"].includes(name))
        .map(({ name }) => [name, "the copy starts its own history"]),
    ),
  },
  {
    table: fields,
    matter: "workspace_id",
    pairedBy: (row) =>
      JSON.stringify([row["entity_version_id"], row["property_id"]]),
    differs: {
      file_id: "a run's claim stays on the source",
      owner_run_id: "a run's claim stays on the source",
      owner_batch_id: "a run's claim stays on the source",
      deadline_at: "a run's claim stays on the source",
      attempt: "a run's claim stays on the source",
    },
  },
  {
    table: cellMetadata,
    matter: "workspace_id",
    pairedBy: (row) =>
      JSON.stringify([row["entity_version_id"], row["property_id"]]),
    differs: {},
  },
  {
    table: justifications,
    matter: "workspace_id",
    pairedBy: (row) => row["field_id"],
    differs: {},
  },
];

const rowsOf = async (
  { table, matter }: CopiedTable,
  matterId: SafeId<"workspace">,
): Promise<Row[]> =>
  executedRows(
    await testDb.execute(
      sql`SELECT to_jsonb(t) AS row FROM ${table} t WHERE t.${sql.identifier(matter)} = ${matterId} ORDER BY to_jsonb(t)::text`,
    ),
  ).map((result) =>
    isRecord(result) && isRecord(result["row"])
      ? result["row"]
      : panic("The database returned no row"),
  );

const contentsOf = async (matterId: SafeId<"workspace">) =>
  await Promise.all(
    COPIED.map(async (copied) => await rowsOf(copied, matterId)),
  );

const FILE_IDS = ["id", "pdfFileId", "thumbnailFileId"];

const carried = (row: Row, differs: CopiedTable["differs"]): Row =>
  Object.fromEntries(
    Object.entries(row).filter(
      ([column]) =>
        !(column in differs) && !column.startsWith("entity_feature_"),
    ),
  );

/** Every file of the organization that neither a document nor a pending
 *  cleanup names: nobody would ever delete it. */
const filesWithoutAnOwner = async () => {
  const named = JSON.stringify([
    await testDb.select({ content: fields.content }).from(fields),
    await testDb
      .select({ key: bufferObjectCleanupIntents.objectKey })
      .from(bufferObjectCleanupIntents),
  ]);
  return [...fake.objects.keys()].filter(
    (key) => !named.includes(key.split("/").at(-1)?.split(".").at(0) ?? key),
  );
};

const storedFiles = () =>
  new Map(
    [...fake.objects].map(([key, { bytes, contentType }]) => [
      key,
      { contentType, text: new TextDecoder().decode(bytes) },
    ]),
  );

test("a copied matter holds everything the original does, and the original is unchanged", async () => {
  const before = await contentsOf(sourceId);
  const filesBefore = storedFiles();
  const earlier = await testDb.$count(
    workspaces,
    sql`${workspaces.name} LIKE 'WS A1%'`,
  );

  const { created, queuedRuns, response } = await duplicateMatter();

  expect(created).toHaveLength(1);
  const copyId = created.at(0) ?? panic("No copy was made");
  expect(response).toEqual({ workspaceId: copyId });
  expect(await contentsOf(sourceId)).toEqual(before);

  // Which row of the copy, and which stored file, stands for which original.
  const counterpart = new Map<string, string>();
  const asCopied = (row: Row): Row => {
    let text = JSON.stringify(row);
    for (const [from, to] of counterpart) {
      text = text.replaceAll(from, () => to);
    }
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : panic("A row stopped being a row");
  };
  const pairs = [];
  for (const [index, copied] of COPIED.entries()) {
    const sources = before.at(index) ?? panic("A table was not read");
    const copies = await rowsOf(copied, copyId);
    const name = getTableName(copied.table);
    expect({ name, rows: copies.length }).toEqual({
      name,
      rows: sources.length,
    });
    for (const source of sources) {
      const key = copied.pairedBy(asCopied(source));
      const matches = copies.filter((row) => copied.pairedBy(row) === key);
      expect({ name, key, matches: matches.length }).toEqual({
        name,
        key,
        matches: 1,
      });
      const copy = matches.at(0) ?? panic("The copy lost a row");
      pairs.push({ name, source, copy, differs: copied.differs });
      if (typeof source["id"] === "string") {
        counterpart.set(source["id"], String(copy["id"]));
      }
      const { content: sourceContent } = source;
      const { content } = copy;
      if (
        name === "fields" &&
        isRecord(sourceContent) &&
        isRecord(content) &&
        sourceContent["type"] === "file"
      ) {
        for (const fileId of FILE_IDS) {
          if (typeof sourceContent[fileId] === "string") {
            counterpart.set(sourceContent[fileId], String(content[fileId]));
          }
        }
      }
    }
  }
  // Nothing is shared: every row and file of the copy is its own.
  for (const own of counterpart.values()) {
    expect(counterpart.has(own)).toBe(false);
  }
  expect(
    pairs.map(({ name, copy, differs }) => ({
      name,
      row: carried(copy, differs),
    })),
  ).toEqual(
    pairs.map(({ name, source, differs }) => ({
      name,
      row: carried(asCopied(source), differs),
    })),
  );
  // A column no seeded row sets to more than its default proves nothing, so a
  // new column has to be seeded here or listed with why a copy leaves it out.
  for (const [index, { table, differs }] of COPIED.entries()) {
    const sources = before.at(index) ?? panic("A table was not read");
    const unproven = Object.values(getTableColumns(table))
      .filter(
        (column) =>
          column.name in carried(sources.at(0) ?? {}, differs) &&
          sources.every(
            (row) =>
              row[column.name] === null ||
              row[column.name] === column.default ||
              Bun.deepEquals(row[column.name], column.default),
          ),
      )
      .map(({ name }) => name);
    expect({ table: getTableName(table), unproven }).toEqual({
      table: getTableName(table),
      unproven: [],
    });
  }

  expect(storedFiles()).toEqual(
    new Map([
      ...filesBefore,
      ...SOURCE_FILES.map(
        (file) =>
          [
            storeKey(copyId, {
              ...file,
              id: counterpart.get(file.id) ?? panic("A file was not copied"),
            }),
            filesBefore.get(storeKey(sourceId, file)) ??
              panic("A source file was not stored"),
          ] as const,
      ),
    ]),
  );
  // The bytes are copied inside the store, never read by the API.
  expect(fake.requests.some(({ method }) => method === "GET")).toBe(false);

  expect(
    await testDb
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, copyId)),
  ).toEqual([{ name: `WS A1 (${earlier})` }]);
  expect(
    await testDb
      .select({ action: auditLogs.action, resourceId: auditLogs.resourceId })
      .from(auditLogs)
      .where(eq(auditLogs.workspaceId, copyId)),
  ).toEqual([{ action: AUDIT_ACTION.CREATE, resourceId: copyId }]);

  // The copy can be found: the matter and each entry are marked for search,
  // and the text of both documents is read again.
  const copiedEntities = await testDb
    .select({ id: entities.id, kind: entities.kind })
    .from(entities)
    .where(eq(entities.workspaceId, copyId));
  const marks = await testDb
    .select({ sourceId: searchProjectionRepairQueue.sourceId })
    .from(searchProjectionRepairQueue)
    .where(
      inArray(searchProjectionRepairQueue.sourceId, [
        copyId,
        ...copiedEntities.map(({ id }) => id),
      ]),
    );
  expect(new Set(marks.map((mark) => mark.sourceId))).toEqual(
    new Set<string>([copyId, ...copiedEntities.map(({ id }) => id)]),
  );
  const runs = await testDb
    .select({
      entityId: documentProcessingRuns.entityId,
      id: documentProcessingRuns.id,
    })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.workspaceId, copyId));
  expect(new Set(runs.map(({ entityId }) => entityId))).toEqual(
    new Set(
      copiedEntities.flatMap(({ id, kind }) =>
        kind === "document" ? [id] : [],
      ),
    ),
  );
  expect(new Set(queuedRuns)).toEqual(
    new Set<string>(runs.map(({ id }) => id)),
  );
});

test.each([
  { invited: "nobody", views: ["Ordinary"] },
  { invited: "colleague", views: ["Ordinary"] },
  { invited: "member", views: ["Ordinary", "Verification"] },
] as const)(
  "with $invited invited to verification, the copy has the views $views",
  async ({ invited, views }) => {
    const matterId = ids.wsA2;
    const layout = {
      version: 1,
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
    } satisfies Partial<ViewLayout>;
    await testDb.insert(workspaceViews).values([
      {
        workspaceId: matterId,
        name: "Ordinary",
        position: 0,
        layout: { ...layout, type: "filesystem" },
      },
      {
        workspaceId: matterId,
        name: "Verification",
        position: 1,
        layout: { ...layout, type: "avt", listId: null },
      },
    ]);
    try {
      const { created } = await duplicateMatter({
        includeContent: false,
        invited,
        matterId,
      });
      expect(
        (
          await testDb
            .select({ name: workspaceViews.name })
            .from(workspaceViews)
            .where(inArray(workspaceViews.workspaceId, created))
            .orderBy(workspaceViews.position)
        ).map(({ name }) => name),
      ).toEqual([...views]);
    } finally {
      await testDb
        .delete(workspaceViews)
        .where(eq(workspaceViews.workspaceId, matterId));
    }
  },
);

/** Everything a stopped copy could leave behind. */
const everything = async () => ({
  contents: await Promise.all(
    COPIED.map(
      async ({ table }) =>
        await testDb.$count(asTestRaw<typeof workspaces>(table)),
    ),
  ),
  audited: await testDb.$count(auditLogs),
  runs: await testDb.$count(documentProcessingRuns),
});

test("a copy the storage stops midway leaves no matter, and every file it made has an owner", async () => {
  const before = await everything();
  const filesBefore = storedFiles();
  fake.failNext({
    method: "COPY",
    code: "InternalError",
    status: 500,
    copySourceKey: storeKey(sourceId, {
      id: thumbnailId,
      mimeType: THUMBNAIL_MIME_TYPE,
    }).slice(`${envBase.S3_BUCKET}/`.length),
    times: 10,
  });

  const { created, response } = await duplicateMatter();

  expect(response).toEqual({
    code: 500,
    response: { message: "Failed to copy matter files" },
  });
  expect(created).toEqual([]);
  expect(await everything()).toEqual(before);
  // The files copied before the failure are taken back.
  expect(storedFiles()).toEqual(filesBefore);
});

test("files a stopped copy cannot take back stay named for a later cleanup", async () => {
  const before = await everything();
  const filesBefore = new Set(fake.objects.keys());
  fake.failNext({
    method: "COPY",
    code: "InternalError",
    status: 500,
    copySourceKey: storeKey(sourceId, {
      id: thumbnailId,
      mimeType: THUMBNAIL_MIME_TYPE,
    }).slice(`${envBase.S3_BUCKET}/`.length),
    times: 10,
  });
  fake.failNext({
    method: "DELETE",
    code: "InternalError",
    status: 500,
    times: 100,
  });

  const { created, response } = await duplicateMatter();

  expect(response).toMatchObject({ code: 500 });
  expect(created).toEqual([]);
  expect(await everything()).toEqual(before);
  const left = [...fake.objects.keys()].filter((key) => !filesBefore.has(key));
  expect(left).not.toEqual([]);
  expect(await filesWithoutAnOwner()).toEqual([]);
});

test("a matter whose file is gone from the storage is not half copied", async () => {
  const before = await everything();
  fake.objects.delete(
    storeKey(sourceId, { id: scanFileId, mimeType: "image/png" }),
  );
  const filesBefore = storedFiles();

  const { created, response } = await duplicateMatter();

  expect(response).toEqual({
    code: 404,
    response: { message: "Matter file not found" },
  });
  expect(created).toEqual([]);
  expect(await everything()).toEqual(before);
  expect(storedFiles()).toEqual(filesBefore);
});

test("a list's fact, with its cell and file, stays in its matter while the entries around it are copied", async () => {
  const matterId = ids.wsA2;
  const factId = createSafeId<"entity">();
  const linkId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const exhibit = { ...agreement, id: Bun.randomUUIDv7(), pdfFileId: null };
  const exhibitKey = storeKey(matterId, exhibit);
  fake.put(
    envBase.S3_BUCKET,
    exhibitKey.slice(`${envBase.S3_BUCKET}/`.length),
    "the exhibit",
    exhibit.mimeType,
  );
  testState.setConfig(
    "API_FEATURE_ACCESS_GRANTS",
    organizationFeatureGrants(organizationId, [LEGAL_LISTS_FEATURE_ID]),
  );
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId: matterId,
    name: "Exhibit",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
  });
  await testDb.insert(entities).values([
    {
      id: factId,
      workspaceId: matterId,
      kind: "task",
      name: "The rent was not paid",
      listItemType: "fact",
      createdBy: ids.userA1,
    },
    {
      id: linkId,
      workspaceId: matterId,
      kind: "link",
      name: "Filed beside the fact",
      parentId: factId,
      createdBy: ids.userA1,
    },
  ]);
  try {
    for (const entityId of [factId, linkId]) {
      const id = createSafeId<"entityVersion">();
      await testDb
        .insert(entityVersions)
        .values({ id, workspaceId: matterId, entityId });
      await testDb
        .update(entities)
        .set({ currentVersionId: id })
        .where(eq(entities.id, entityId));
      if (entityId === factId) {
        await testDb.insert(fields).values({
          workspaceId: matterId,
          propertyId,
          entityVersionId: id,
          content: exhibit,
        });
      }
    }
    // The person who copies works with lists, so the fact is theirs to read.
    const readable = await memberDb()(
      async (tx) =>
        await tx
          .select({ content: fields.content, name: entities.name })
          .from(entities)
          .innerJoin(
            entityVersions,
            eq(entityVersions.id, entities.currentVersionId),
          )
          .innerJoin(fields, eq(fields.entityVersionId, entityVersions.id))
          .where(eq(entities.id, factId))
          .limit(1),
    );
    expect(readable).toEqual([
      { content: exhibit, name: "The rent was not paid" },
    ]);
    const source = await testDb
      .select({ id: entities.id, name: entities.name })
      .from(entities)
      .where(eq(entities.workspaceId, matterId));

    const { created, response } = await duplicateMatter({ matterId });

    const copyId = created.at(0) ?? panic("No copy was made");
    expect(response).toEqual({ workspaceId: copyId });
    const copied = await testDb
      .select({ name: entities.name, parentId: entities.parentId })
      .from(entities)
      .where(eq(entities.workspaceId, copyId));
    expect(copied.map(({ name }) => name).toSorted()).toEqual(
      source
        .filter(({ id }) => id !== factId)
        .map(({ name }) => name)
        .toSorted(),
    );
    expect(
      copied.find(({ name }) => name === "Filed beside the fact"),
    ).toMatchObject({ parentId: null });
    expect(
      await testDb.$count(
        fields,
        sql`${fields.workspaceId} = ${copyId} AND ${fields.content}->>'type' = 'file'`,
      ),
    ).toBe(0);
    expect(fake.requests.filter(({ method }) => method === "COPY")).toEqual([]);
  } finally {
    await testDb.delete(entities).where(inArray(entities.id, [linkId, factId]));
    await testDb.delete(properties).where(eq(properties.id, propertyId));
  }
});

test("a copy refused at the matter limit takes its files back", async () => {
  const filler = Array.from({ length: LIMITS.workspacesCount }, () =>
    createSafeId<"workspace">(),
  );
  await testDb.insert(workspaces).values(
    filler.map((id) => ({
      id,
      organizationId,
      name: "Filler",
      reference: id,
      visibility: "all_members" as const,
    })),
  );
  try {
    const before = await everything();
    const filesBefore = storedFiles();

    const { created, response } = await duplicateMatter();

    expect(response).toEqual({
      code: 400,
      response: { message: "Workspaces limit reached" },
    });
    expect(created).toEqual([]);
    expect(await everything()).toEqual(before);
    expect(
      fake.requests.filter(({ method }) => method === "COPY"),
    ).toHaveLength(SOURCE_FILES.length);
    expect(storedFiles()).toEqual(filesBefore);
  } finally {
    await testDb.delete(workspaces).where(inArray(workspaces.id, filler));
  }
});

test("a matter with one entry over the limit is refused before anything is copied", async () => {
  const matterId = createSafeId<"workspace">();
  await testDb.insert(workspaces).values({
    id: matterId,
    organizationId,
    name: "Oversized",
    reference: matterId,
    visibility: "all_members",
  });
  // Ten thousand entries without their per-row triggers, which only cost time
  // here; they stay, since no other matter's copy reads them.
  await testDb.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      INSERT INTO entities (id, workspace_id, kind, name, entity_feature_gate)
      SELECT gen_random_uuid(), ${matterId}, 'task', 'Task ' || n, 'open'
      FROM generate_series(1, ${LIMITS.entitiesCount + 1}::int) AS n
    `);
  });
  const before = await everything();

  const { created, response } = await duplicateMatter({ matterId });

  expect(response).toEqual({
    code: 400,
    response: { message: "Entities limit reached" },
  });
  expect(created).toEqual([]);
  expect(await everything()).toEqual(before);
  expect(fake.requests).toEqual([]);
});

/** Duplicate the matter with one fault on the commit. */
const duplicateWith = async (fault: CommitFault) => {
  const faulty = withCommitFault(memberDb(), fault);
  const filesBefore = new Set(fake.objects.keys());
  const { created, response } = await duplicateMatter({
    dependencies: { enqueueWorkspaceSearchRepairs: faulty.insideWrite },
    scopedDb: faulty.scopedDb,
  });
  return {
    response,
    created,
    left: [...fake.objects.keys()].filter((key) => !filesBefore.has(key)),
    orphans: await filesWithoutAnOwner(),
  };
};

test("a commit whose answer is lost returns the new matter and keeps its files", async () => {
  const { response, created, left, orphans } =
    await duplicateWith("commit-answer-lost");
  expect(created).toHaveLength(1);
  expect(response).toEqual({ workspaceId: created.at(0) });
  expect(left).toHaveLength(SOURCE_FILES.length);
  expect(orphans).toEqual([]);
});

test("a write that fails inside its transaction gives the copied files back", async () => {
  const { response, created, left } = await duplicateWith("write-refused");
  expect(created).toEqual([]);
  expect(response).toMatchObject({ code: 500 });
  expect(left).toEqual([]);
});

test("an unproven commit reports the failure and leaves the files to their cleanup intents", async () => {
  const unread = await duplicateWith("commit-answer-and-read-lost");
  expect(unread.created).toHaveLength(1);
  expect(unread.response).toMatchObject({ code: 500 });
  expect(unread.left).toHaveLength(SOURCE_FILES.length);
  expect(unread.orphans).toEqual([]);

  const absent = await duplicateWith("commit-lost");
  expect(absent.created).toEqual([]);
  expect(absent.response).toMatchObject({ code: 500 });
  expect(absent.left).toHaveLength(SOURCE_FILES.length);
  expect(absent.orphans).toEqual([]);
});
