import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { REVIEW_FLAG } from "@stll/api-contract";

import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  cellMetadata,
  entities,
  entityVersions,
  fields,
  justifications,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { CellMetadata } from "@/api/db/schema-validators";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createWorkspaceTools } from "@/api/handlers/chat/tools/workspace-tools";
import updateCellMetadata from "@/api/handlers/fields/cell-metadata/update";
import upsertField from "@/api/handlers/fields/upsert";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { writeFieldValue } from "@/api/lib/fields/write-field";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

let db: TestDatabase;
let ids: TestIds;
const workspaceId = createSafeId<"workspace">();
const entityId = createSafeId<"entity">();
const entityVersionId = createSafeId<"entityVersion">();
const restPropertyId = createSafeId<"property">();
const chatPropertyId = createSafeId<"property">();
const intPropertyId = createSafeId<"property">();
const tagsPropertyId = createSafeId<"property">();
const textPropertyIds = [restPropertyId, chatPropertyId];
const propertyIds = [...textPropertyIds, intPropertyId, tagsPropertyId];

/** Who acts: a session that may edit documents, and narrower ones that may not. */
const editor = sessionMemberRole("owner");
const intern = sessionMemberRole("intern");
const createOnlyKey = authorizedMemberRole({
  role: "owner",
  credential: { type: "attenuated", permissions: { entity: ["create"] } },
});

const userId = () => ids.userAdmin;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    name: "Field write test",
    reference: workspaceId,
    status: "active",
  });
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Agreement",
  });
  await db.insert(entityVersions).values({
    id: entityVersionId,
    workspaceId,
    entityId,
  });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(properties).values([
    ...textPropertyIds.map((id) => ({
      id,
      workspaceId,
      name: `Counterparty ${id}`,
      content: { version: 1 as const, type: "text" as const },
      tool: { version: 1 as const, type: "manual-input" as const },
      status: "fresh" as const,
    })),
    {
      id: intPropertyId,
      workspaceId,
      name: "Claims",
      content: { version: 1 as const, type: "int" as const },
      tool: { version: 1 as const, type: "manual-input" as const },
      status: "fresh" as const,
    },
    {
      id: tagsPropertyId,
      workspaceId,
      name: "Tags",
      content: {
        version: 1 as const,
        type: "multi-select" as const,
        fallback: null,
        options: [
          { value: "Draft", color: "gray" as const },
          { value: "Review", color: "amber" as const },
          { value: "Urgent", color: "red" as const },
        ],
      },
      tool: { version: 1 as const, type: "manual-input" as const },
      status: "fresh" as const,
    },
  ]);
});

const cleanup = async () => {
  await db.delete(auditLogs).where(eq(auditLogs.workspaceId, workspaceId));
  await db
    .delete(justifications)
    .where(eq(justifications.workspaceId, workspaceId));
  await db.delete(fields).where(inArray(fields.propertyId, propertyIds));
  await db
    .delete(cellMetadata)
    .where(inArray(cellMetadata.propertyId, propertyIds));
};

beforeEach(cleanup);

afterAll(async () => {
  await cleanup();
  await db.delete(properties).where(inArray(properties.id, propertyIds));
  await db
    .update(entities)
    .set({ currentVersionId: null })
    .where(eq(entities.id, entityId));
  await db.delete(entityVersions).where(eq(entityVersions.id, entityVersionId));
  await db.delete(entities).where(eq(entities.id, entityId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await releaseRlsFixture();
});

const safeDb = (actor = userId()) =>
  asTestRaw<SafeDb>(createSafeDb(db, [workspaceId], ids.orgA, actor));
const scopedDb = () =>
  driverScopedDb(createScopedDb(db, [workspaceId], ids.orgA, userId()));
// One recorder shape for every surface, bound the way a request binds it, so
// the rows the surfaces write can be compared column for column.
const recorder = (actor = userId()) =>
  createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId,
    userId: actor,
    request: new Request("https://example.test/fields"),
    server: null,
  });

const textContent = (value: string) =>
  ({ version: 1, type: "text", value }) as const;

const openedField = async (propertyId: SafeId<"property">) =>
  (
    await db.query.fields.findFirst({
      where: {
        entityVersionId: { eq: entityVersionId },
        propertyId: { eq: propertyId },
      },
      columns: { id: true },
    })
  )?.id;

type RestContent = Parameters<typeof upsertField.handler>[0]["body"]["content"];

const writeContentOverRest = async (
  propertyId: SafeId<"property">,
  content: RestContent,
) =>
  await upsertField.handler(
    createTestHandlerContext<Parameters<typeof upsertField.handler>[0]>({
      scopedDb: NO_DB,
      workspaceId,
      memberRole: editor,
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId() },
      safeDb: safeDb(),
      audit: recorder(),
      createAuditRecorder: () => recorder(),
      body: {
        entityId,
        propertyId,
        content,
        expectedFieldId: (await openedField(propertyId)) ?? "empty",
      },
    }),
  );

const writeOverRest = async (propertyId: SafeId<"property">, value: string) =>
  await writeContentOverRest(propertyId, textContent(value));

const writeOverChat = async ({
  authority,
  propertyId,
  value,
}: {
  authority: AuthorizedMemberRole;
  propertyId: SafeId<"property">;
  value: string;
}): Promise<unknown> => {
  const refRegistry = createChatRefRegistry();
  const tool = createWorkspaceTools({
    allowedWorkspaceIds: [workspaceId],
    fieldWriter: {
      authority,
      recordAuditEvent: recorder(),
      userId: userId(),
      workspaceStatusById: new Map([[workspaceId, "active"]]),
    },
    refRegistry,
    scopedDb: scopedDb(),
  })["update-entity-fields"];
  const execute = tool?.execute ?? panic("update-entity-fields is missing");
  return await Promise.resolve()
    .then(
      async () =>
        await execute(
          {
            matterRef: refRegistry.toMatterRef(workspaceId),
            entityRef: refRegistry.toEntityRef({ entityId, workspaceId }),
            propertyRef: refRegistry.toPropertyRef(propertyId),
            expectedFieldId: (await openedField(propertyId)) ?? null,
            value,
          },
          { emitCustomEvent: () => undefined },
        ),
    )
    .then((output: unknown) => output)
    .catch((error: unknown) => error);
};

const cellState = async (propertyId: SafeId<"property">) => {
  const [field] = await db
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.propertyId, propertyId));
  const [metadata] = await db
    .select({ metadata: cellMetadata.metadata })
    .from(cellMetadata)
    .where(eq(cellMetadata.propertyId, propertyId));
  const audits = await db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, `${entityVersionId}:${propertyId}`));
  return { field, metadata: metadata?.metadata, audits };
};

/** An audit row with the columns that legitimately differ per write removed. */
const comparableAudit = (
  row: typeof auditLogs.$inferSelect,
  propertyId: SafeId<"property">,
) => {
  const { id: _id, createdAt: _createdAt, groupId: _groupId, ...rest } = row;
  return JSON.parse(
    JSON.stringify(rest).replaceAll(propertyId, "<property>"),
  ) as unknown;
};

/** Cell metadata with the lock time removed. */
const comparableMetadata = (metadata: CellMetadata | undefined) => {
  if (metadata?.lockProvenance === undefined) {
    return metadata;
  }
  const { lockedAt: _lockedAt, ...provenance } = metadata.lockProvenance;
  return { ...metadata, lockProvenance: provenance };
};

describe("writing a field value", () => {
  test("refuses an entity without a current version as not found", async () => {
    await db
      .update(entities)
      .set({ currentVersionId: null })
      .where(eq(entities.id, entityId));
    const refusal = await writeOverChat({
      authority: editor,
      propertyId: chatPropertyId,
      value: "Acme",
    });
    await db
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));

    expect(ChatToolError.is(refusal) && refusal.kind).toBe("not-found");
    expect(await cellState(chatPropertyId)).toEqual({
      field: undefined,
      metadata: undefined,
      audits: [],
    });
  });

  test("refuses a member whose role does not allow editing documents", async () => {
    const refusal = await writeOverChat({
      authority: intern,
      propertyId: chatPropertyId,
      value: "Acme",
    });

    expect(ChatToolError.is(refusal) && refusal.kind).toBe("unavailable");
    expect(await cellState(chatPropertyId)).toEqual({
      field: undefined,
      metadata: undefined,
      audits: [],
    });
  });

  test("refuses a credential whose permissions do not include editing documents", async () => {
    const refusal = await writeOverChat({
      authority: createOnlyKey,
      propertyId: chatPropertyId,
      value: "Acme",
    });
    expect(ChatToolError.is(refusal) && refusal.kind).toBe("unavailable");

    const direct = await Result.gen(() =>
      writeFieldValue({
        safeDb: safeDb(),
        authority: createOnlyKey,
        workspaceId,
        userId: userId(),
        recordAuditEvent: recorder(),
        entityId,
        propertyId: chatPropertyId,
        content: textContent("Acme"),
        flushSearchRepairs: false,
      }),
    );
    expect(Result.isError(direct) && direct.error).toMatchObject({
      status: 403,
    });
    expect(await cellState(chatPropertyId)).toEqual({
      field: undefined,
      metadata: undefined,
      audits: [],
    });
  });

  test("records the same audit event and cell lock through chat as through REST", async () => {
    await writeOverRest(restPropertyId, "Acme");
    const output = await writeOverChat({
      authority: editor,
      propertyId: chatPropertyId,
      value: "Acme",
    });
    expect(output).toMatchObject({ success: true, newValue: "Acme" });

    const rest = await cellState(restPropertyId);
    const chat = await cellState(chatPropertyId);

    expect(chat.field).toEqual({ content: textContent("Acme") });
    expect(chat.field).toEqual(rest.field);

    expect(rest.audits).toHaveLength(1);
    expect(chat.audits).toHaveLength(1);
    const [restAudit] = rest.audits;
    const [chatAudit] = chat.audits;
    if (!restAudit || !chatAudit) {
      panic("Expected one audit row per write");
    }
    expect(chatAudit).toMatchObject({
      action: "create",
      resourceType: "field",
      workspaceId,
    });
    expect(comparableAudit(chatAudit, chatPropertyId)).toEqual(
      comparableAudit(restAudit, restPropertyId),
    );

    expect(chat.metadata).toMatchObject({
      locked: true,
      lockProvenance: { lockedBy: userId(), reason: "manual-edit" },
    });
    expect(comparableMetadata(chat.metadata)).toEqual(
      comparableMetadata(rest.metadata),
    );
  });

  test("keeps an existing explicit lock through chat as through REST", async () => {
    const explicitLock: CellMetadata = {
      version: 1,
      manualFlags: [],
      locked: true,
      lockProvenance: {
        lockedBy: ids.userA1,
        lockedAt: "2026-01-02T03:04:05.000Z",
        reason: "explicit",
      },
    };
    await db.insert(cellMetadata).values(
      propertyIds.map((propertyId) => ({
        workspaceId,
        entityVersionId,
        propertyId,
        metadata: explicitLock,
        createdBy: ids.userA1,
        updatedBy: ids.userA1,
      })),
    );

    await writeOverRest(restPropertyId, "Acme");
    await writeOverChat({
      authority: editor,
      propertyId: chatPropertyId,
      value: "Acme",
    });

    const rest = await cellState(restPropertyId);
    const chat = await cellState(chatPropertyId);
    expect(rest.metadata).toEqual(explicitLock);
    expect(chat.metadata).toEqual(explicitLock);
  });

  test("records an update, then a removal, through chat", async () => {
    await writeOverChat({
      authority: editor,
      propertyId: chatPropertyId,
      value: "Acme",
    });
    await writeOverChat({
      authority: editor,
      propertyId: chatPropertyId,
      value: "Globex",
    });
    await writeOverChat({
      authority: editor,
      propertyId: chatPropertyId,
      value: "",
    });

    const chat = await cellState(chatPropertyId);
    expect(chat.field).toBeUndefined();
    expect(
      chat.audits
        .map((row) => ({ action: row.action, changes: row.changes }))
        .toSorted((left, right) => (left.action < right.action ? -1 : 1)),
    ).toEqual([
      {
        action: "create",
        changes: { content: { old: null, new: textContent("Acme") } },
      },
      {
        action: "delete",
        changes: { content: { old: textContent("Globex"), new: null } },
      },
      {
        action: "update",
        changes: {
          content: { old: textContent("Acme"), new: textContent("Globex") },
        },
      },
    ]);
  });

  test("refuses a null clear that names a type the property does not have", async () => {
    await writeOverRest(restPropertyId, "Acme");
    const refusal = await Result.gen(() =>
      writeFieldValue({
        safeDb: safeDb(),
        authority: editor,
        workspaceId,
        userId: userId(),
        recordAuditEvent: recorder(),
        entityId,
        propertyId: restPropertyId,
        content: null,
        expectedType: "int",
        flushSearchRepairs: false,
      }),
    );
    expect(Result.isError(refusal) && refusal.error).toMatchObject({
      status: 400,
    });
    expect((await cellState(restPropertyId)).field).toEqual({
      content: textContent("Acme"),
    });
  });

  test("stores 0 in an empty int cell over REST, then clears it with null content", async () => {
    const zero = { version: 1, type: "int", value: 0, currency: null } as const;
    await writeContentOverRest(intPropertyId, zero);
    expect((await cellState(intPropertyId)).field).toEqual({ content: zero });

    await writeContentOverRest(intPropertyId, null);
    const cleared = await cellState(intPropertyId);
    expect(cleared.field).toBeUndefined();
    expect(
      cleared.audits
        .map((row) => ({ action: row.action, changes: row.changes }))
        .toSorted((left, right) => (left.action < right.action ? -1 : 1)),
    ).toEqual([
      { action: "create", changes: { content: { old: null, new: zero } } },
      { action: "delete", changes: { content: { old: zero, new: null } } },
    ]);
  });

  test("a multi-select change keeps options written since it was read", async () => {
    const tags = (...value: string[]) =>
      ({ version: 1, type: "multi-select", value }) as const;
    const change = (added: string[], removed: string[]) =>
      ({ version: 1, type: "multi-select-change", added, removed }) as const;

    // Both people start from Draft; the colleague's Urgent lands first.
    await writeContentOverRest(tagsPropertyId, tags("Draft"));
    await writeContentOverRest(tagsPropertyId, change(["Urgent"], []));
    await writeContentOverRest(tagsPropertyId, change(["Review"], ["Draft"]));
    const both = await cellState(tagsPropertyId);
    expect(both.field).toEqual({ content: tags("Urgent", "Review") });
    expect(both.audits.map((row) => row.changes)).toContainEqual({
      content: { old: tags("Draft", "Urgent"), new: tags("Urgent", "Review") },
    });

    await writeContentOverRest(tagsPropertyId, change([], ["Review"]));
    await writeContentOverRest(tagsPropertyId, change([], ["Urgent"]));
    expect((await cellState(tagsPropertyId)).field).toBeUndefined();

    expect(
      await writeContentOverRest(restPropertyId, change(["Draft"], [])),
    ).toMatchObject({ code: 400 });
  });

  test("keeps the run's value and citations when a person replaces it, across later edits", async () => {
    const machineFieldId = createSafeId<"field">();
    const settlement = {
      type: "value" as const,
      runId: "run-1",
      settledAt: "2026-11-04T10:00:00.000Z",
    };
    const justificationContent = {
      version: 1 as const,
      blocks: [],
    };
    await db.insert(fields).values({
      id: machineFieldId,
      workspaceId,
      propertyId: restPropertyId,
      entityVersionId,
      content: textContent("Acme Ltd"),
      aiSettlement: settlement,
    });
    await db.insert(justifications).values({
      id: createSafeId<"justification">(),
      workspaceId,
      fieldId: machineFieldId,
      content: justificationContent,
    });

    await writeOverRest(restPropertyId, "Acme Holdings Ltd");
    const first = await cellState(restPropertyId);
    expect(first.metadata?.override).toEqual({
      machine: {
        content: textContent("Acme Ltd"),
        settlement,
        justification: {
          content: justificationContent,
          boundingBoxes: null,
          fileFieldIds: [],
        },
      },
      editedBy: userId(),
      editedAt: expect.any(String),
      reason: null,
    });
    expect(first.metadata?.lockProvenance?.reason).toBe("manual-edit");
    expect(
      first.audits.find((row) => row.action === "update")?.metadata,
    ).toMatchObject({ overridesMachineRunId: "run-1" });

    await writeOverRest(restPropertyId, "Acme Holdings Limited");
    const second = await cellState(restPropertyId);
    expect(second.field).toEqual({
      content: textContent("Acme Holdings Limited"),
    });
    expect(second.metadata?.override?.machine.content).toEqual(
      textContent("Acme Ltd"),
    );
  });

  test("refuses a write whose expected field row was replaced meanwhile", async () => {
    await writeOverRest(restPropertyId, "Harbrook Marine Ltd");
    const fieldIdNow = async () => {
      const [row] = await db
        .select({ id: fields.id })
        .from(fields)
        .where(eq(fields.propertyId, restPropertyId));
      return row?.id ?? panic("the cell has no field row");
    };
    const read = await fieldIdNow();
    await writeOverRest(restPropertyId, "Harbrook Marine plc");
    const writeExpecting = async (expectedFieldId: SafeId<"field">) =>
      await Result.gen(() =>
        writeFieldValue({
          safeDb: safeDb(),
          authority: editor,
          workspaceId,
          userId: userId(),
          recordAuditEvent: recorder(),
          entityId,
          propertyId: restPropertyId,
          content: textContent("Harbrook Marine AG"),
          expectedFieldId,
          flushSearchRepairs: false,
        }),
      );

    const stale = await writeExpecting(read);
    expect(Result.isError(stale) && stale.error).toMatchObject({
      status: 409,
    });
    expect((await cellState(restPropertyId)).field).toEqual({
      content: textContent("Harbrook Marine plc"),
    });

    expect(Result.isOk(await writeExpecting(await fieldIdNow()))).toBe(true);
    expect((await cellState(restPropertyId)).field).toEqual({
      content: textContent("Harbrook Marine AG"),
    });
  });

  test("a cell no run settled records no override", async () => {
    await writeOverRest(restPropertyId, "Typed by hand");
    await writeOverRest(restPropertyId, "Typed again");
    expect(
      (await cellState(restPropertyId)).metadata?.override,
    ).toBeUndefined();
  });
});

type MetadataContext = Parameters<typeof updateCellMetadata.handler>[0];

const patchCell = async (
  actor: SafeId<"user">,
  patch: Pick<
    MetadataContext["body"],
    "baseManualFlags" | "manualFlags" | "locked"
  >,
) => {
  const result = await updateCellMetadata.handler(
    createTestHandlerContext<MetadataContext>({
      scopedDb: NO_DB,
      workspaceId,
      memberRole:
        actor === ids.userAdmin ? editor : sessionMemberRole("member"),
      session: { activeOrganizationId: ids.orgA },
      user: { id: actor },
      safeDb: safeDb(actor),
      audit: recorder(actor),
      body: {
        entityId,
        propertyId: restPropertyId,
        ...patch,
      } satisfies MetadataContext["body"],
    }),
  );
  expect(result).toEqual({ success: true });
  return (await cellState(restPropertyId)).metadata;
};

describe("reviewing a cell", () => {
  test("disjoint changes from the same empty base survive until each reviewer removes their flag", async () => {
    const { IMPORTANT, FOLLOW_UP } = REVIEW_FLAG;
    const first = await patchCell(ids.userAdmin, {
      baseManualFlags: [],
      manualFlags: [IMPORTANT],
    });
    expect(first?.manualFlags).toEqual([IMPORTANT]);
    expect(first?.flagProvenance?.[IMPORTANT]?.addedBy).toBe(ids.userAdmin);

    const both = await patchCell(ids.userA1, {
      baseManualFlags: [],
      manualFlags: [FOLLOW_UP],
    });
    expect(both?.manualFlags).toEqual([FOLLOW_UP, IMPORTANT]);
    expect(both?.flagProvenance?.[IMPORTANT]).toEqual(
      first?.flagProvenance?.[IMPORTANT],
    );
    expect(both?.flagProvenance?.[FOLLOW_UP]?.addedBy).toBe(ids.userA1);

    const remaining = await patchCell(ids.userAdmin, {
      baseManualFlags: [IMPORTANT],
      manualFlags: [],
    });
    expect(remaining?.manualFlags).toEqual([FOLLOW_UP]);
    expect(remaining?.flagProvenance).toEqual({
      [FOLLOW_UP]:
        both?.flagProvenance?.[FOLLOW_UP] ?? panic("Missing follow-up author"),
    });

    const empty = await patchCell(ids.userA1, {
      baseManualFlags: [FOLLOW_UP],
      manualFlags: [],
    });
    expect(empty).toBeUndefined();
  });

  test("adding and removing a flag restores the locked cell, and removing verification alone keeps the lock", async () => {
    const { IMPORTANT, VERIFIED } = REVIEW_FLAG;
    const verified = await patchCell(ids.userAdmin, {
      baseManualFlags: [],
      manualFlags: [VERIFIED],
      locked: true,
    });
    expect(verified).toMatchObject({
      manualFlags: [VERIFIED],
      locked: true,
      lockProvenance: { lockedBy: ids.userAdmin, reason: "explicit" },
    });

    const both = await patchCell(ids.userA1, {
      baseManualFlags: [],
      manualFlags: [IMPORTANT],
    });
    expect(both?.manualFlags).toEqual([IMPORTANT, VERIFIED]);
    expect(both?.locked).toBe(true);
    expect(both?.lockProvenance).toEqual(verified?.lockProvenance);

    const restored = await patchCell(ids.userA1, {
      baseManualFlags: [IMPORTANT],
      manualFlags: [],
    });
    expect(restored).toEqual(verified);

    const locked = await patchCell(ids.userAdmin, {
      baseManualFlags: [VERIFIED],
      manualFlags: [],
    });
    expect(locked).toEqual({
      version: 1,
      manualFlags: [],
      flagProvenance: {},
      locked: true,
      lockProvenance:
        verified?.lockProvenance ?? panic("Missing verification lock owner"),
    });

    const unlocked = await patchCell(ids.userAdmin, {
      baseManualFlags: [],
      manualFlags: [],
      locked: false,
    });
    expect(unlocked).toBeUndefined();
  });
});
