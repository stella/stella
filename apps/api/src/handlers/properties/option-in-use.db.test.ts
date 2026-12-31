import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { PROPERTY_OPTION_IN_USE_CODE } from "@stll/api-contract/property-policy";
import type { ConditionNode, PredicateNode } from "@stll/conditions";

import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  fields,
  properties,
  propertyDependencies,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import updateProperty from "@/api/handlers/properties/update";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import { tConditionNode } from "@/api/lib/conditions/contract";
import { createExtractionRunStore } from "@/api/lib/extraction-runs/store";
import type { ExtractionRunDb } from "@/api/lib/extraction-runs/store";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedExtractionRunId } from "@/api/lib/safe-id-boundaries";
import { processWorkflowEntityRun } from "@/api/lib/workflow-queue";
import * as batchGenerator from "@/api/lib/workflow/generate-batch-provider";
import {
  fetchInputFieldsForBatch,
  prepareBatchInput,
} from "@/api/lib/workflow/generate-batch-shared";
import {
  getExecutionPlanData,
  getPropertyExecutionPlan,
} from "@/api/lib/workflow/get-execution-plan";
import * as rootRunStateStore from "@/api/lib/workflow/root-run-state-store";
import * as waitingStarts from "@/api/lib/workflow/run-waiting-starts";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type BatchGenerator = ReturnType<typeof batchGenerator.getBatchGenerator>;

let testDb: TestDatabase;
let ids: TestIds;
let database: ReturnType<typeof applicationRoleDatabase>;
let extractionRuns: ReturnType<typeof createExtractionRunStore>;
let versionId: SafeId<"entityVersion">;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  database = applicationRoleDatabase(testDb);
  extractionRuns = createExtractionRunStore(asTestRaw<ExtractionRunDb>(testDb));
  const [document] = await testDb
    .select({ versionId: entities.currentVersionId })
    .from(entities)
    .where(eq(entities.id, ids.entityA1));
  versionId = document?.versionId ?? panic("The document has no version");
});

let modelSays = "NDA";

beforeEach(() => {
  spyOn(aiConfigLoader, "loadOrgAISettings").mockImplementation(async () =>
    Result.ok({
      orgAIConfig: null,
      promptCachingEnabled: false,
      managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    }),
  );
  spyOn(waitingStarts, "runWaitingStarts").mockImplementation(
    async () => undefined,
  );
  // The real inputs and the real gate; only the model's answer is supplied.
  spyOn(batchGenerator, "getBatchGenerator").mockImplementation(
    (): BatchGenerator =>
      async ({ batch, entityVersionId, scopedDb }) => {
        const inputs = await fetchInputFieldsForBatch({
          entityVersionId,
          inputPropertyIds: batch.inputs,
          scopedDb,
        });
        const prepared = prepareBatchInput(inputs, batch);
        if (Result.isError(prepared)) {
          return Result.err(prepared.error);
        }
        const { inputProperties, skippedPropertyIds } = prepared.value;
        return Result.ok({
          aiResults: inputProperties.map(({ id, content }) => ({
            fieldId: createSafeId<"field">(),
            propertyId: id,
            content:
              content.type === "single-select" ||
              content.type === "multi-select"
                ? picked(modelSays, content.type)
                : { version: 1, type: "text", value: "New answer" },
          })),
          aiJustifications: [],
          skippedPropertyIds,
          unsupportedPropertyIds: [],
          withheld: [],
          settlements: new Map(
            inputProperties.map(({ id }) => [id, "answered" as const]),
          ),
        });
      },
  );
});

afterEach(() => {
  mock.restore();
});
afterAll(async () => {
  await releaseRlsFixture();
});

type SelectType = "single-select" | "multi-select";

const KIND = (options: string[], type: SelectType = "single-select") => ({
  version: 1 as const,
  type,
  options: options.map((value) => ({ value, color: "blue" as const })),
  fallback: null,
});
const TEXT = { version: 1 as const, type: "text" as const };

/** What a cell of the column holds after somebody picks one option. */
const picked = (option: string, type: SelectType) =>
  type === "single-select"
    ? { version: 1 as const, type, value: option }
    : { version: 1 as const, type, value: [option] };

const is = (
  propertyId: string,
  op: "eq" | "neq",
  value: string,
): ConditionNode => ({
  type: "compare",
  left: { type: "property", propertyId },
  op,
  right: { type: "literal", value },
});
const has = (
  propertyId: string,
  op: PredicateNode["op"],
  value?: PredicateNode["value"],
): ConditionNode => ({
  type: "predicate",
  operand: { type: "property", propertyId },
  op,
  ...(value === undefined ? {} : { value }),
});
const either = (...children: ConditionNode[]): ConditionNode => ({
  type: "group",
  combinator: "or",
  children,
});
const ASK = (prompt: string) => ({
  version: 1 as const,
  type: "ai-model" as const,
  prompt,
});
const BY_HAND = { version: 1 as const, type: "manual-input" as const };

type SeedOptions = {
  kindTool?: "ai" | "by hand";
  type?: SelectType | undefined;
  /** As stored, so also a form only older rows have. */
  condition?: ((kindId: string) => unknown) | undefined;
};

/** A column "Kind" that says NDA, and an answer that waits for its condition. */
const seed = async ({
  kindTool = "by hand",
  type = "single-select",
  condition = (kindId) => is(kindId, "eq", "NDA"),
}: SeedOptions = {}) => {
  const kindId = createSafeId<"property">();
  const penaltyId = createSafeId<"property">();
  await testDb.insert(properties).values([
    {
      id: kindId,
      workspaceId: ids.wsA1,
      name: `Kind ${kindId}`,
      content: KIND(["NDA", "Lease"], type),
      tool: kindTool === "ai" ? ASK("What kind?") : BY_HAND,
      status: "fresh",
    },
    {
      id: penaltyId,
      workspaceId: ids.wsA1,
      name: `Penalty ${penaltyId}`,
      content: { version: 1, type: "text" },
      tool: ASK("Which penalty?"),
      status: "fresh",
    },
  ]);
  await testDb.insert(propertyDependencies).values([
    ...(kindTool === "ai"
      ? [
          {
            workspaceId: ids.wsA1,
            propertyId: kindId,
            dependsOnPropertyId: ids.filePropertyA1,
          },
        ]
      : []),
    {
      workspaceId: ids.wsA1,
      propertyId: penaltyId,
      dependsOnPropertyId: kindId,
      condition: asTestRaw<ConditionNode>(condition(kindId)),
    },
  ]);
  await testDb.insert(fields).values([
    {
      id: createSafeId<"field">(),
      workspaceId: ids.wsA1,
      propertyId: kindId,
      entityVersionId: versionId,
      content: picked("NDA", type),
    },
    {
      id: createSafeId<"field">(),
      workspaceId: ids.wsA1,
      propertyId: penaltyId,
      entityVersionId: versionId,
      content: { version: 1, type: "text", value: "EUR 50 000" },
    },
  ]);
  return { kindId, penaltyId };
};

const readColumn = async (propertyId: SafeId<"property">) =>
  (await testDb.query.properties.findFirst({
    where: { id: { eq: propertyId } },
  })) ?? panic("No column");

type UpdateBody = Parameters<typeof updateProperty.handler>[0]["body"];

const save = async (
  propertyId: SafeId<"property">,
  change: Pick<UpdateBody, "content" | "tool">,
): Promise<unknown> => {
  const stored = await readColumn(propertyId);
  return await updateProperty.handler(
    createTestHandlerContext<Parameters<typeof updateProperty.handler>[0]>({
      audit: createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        request: new Request("https://api.example.test/v1/properties"),
        server: null,
      }),
      body: {
        name: stored.name,
        ...change,
        expectedUpdatedAt: stored.updatedAt.toISOString(),
      },
      params: { workspaceId: ids.wsA1, propertyId },
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(database, [ids.wsA1], ids.orgA, ids.userA1),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
};

const kindToolBody = (kindTool: "ai" | "by hand"): UpdateBody["tool"] =>
  kindTool === "ai"
    ? {
        ...ASK("What kind?"),
        dependencies: [
          { dependsOnPropertyId: ids.filePropertyA1, condition: null },
        ],
      }
    : BY_HAND;

const savePenalty = async (
  penaltyId: SafeId<"property">,
  kindId: SafeId<"property">,
  condition: ConditionNode,
) =>
  await save(penaltyId, {
    content: TEXT,
    tool: {
      ...ASK("Which penalty?"),
      dependencies: [
        {
          dependsOnPropertyId: kindId,
          condition: v.parse(tConditionNode, condition),
        },
      ],
    },
  });

const runMatter = async (only: SafeId<"property">[]) => {
  const runId = createSafeId<"extractionRun">();
  const key = { id: runId, organizationId: ids.orgA, workspaceId: ids.wsA1 };
  await extractionRuns.create({
    ...key,
    requestedBy: ids.userA1,
    scope: "entities",
  });
  await extractionRuns.start({ ...key, total: 1 });
  const data = await getExecutionPlanData(
    ids.wsA1,
    createScopedDb(database, [ids.wsA1], ids.orgA, ids.userA1),
  );
  const wanted = new Set<string>(only);
  const plan = getPropertyExecutionPlan({
    properties: data.properties.filter(
      ({ id, tool }) => wanted.has(id) || tool.type === "manual-input",
    ),
    dependencies: data.dependencies.filter(({ propertyId }) =>
      wanted.has(propertyId),
    ),
  });
  const executionPlan = Result.isOk(plan) ? plan.value : panic("No plan");
  spyOn(rootRunStateStore, "getRootWorkflowRunStateStore").mockImplementation(
    () =>
      asTestRaw<
        ReturnType<typeof rootRunStateStore.getRootWorkflowRunStateStore>
      >({
        isCurrentRequest: async () => await Promise.resolve(true),
        recordEntityCompletion: async () =>
          await Promise.resolve({ matched: true, completed: 1, total: 1 }),
        readFinalizationState: async () =>
          await Promise.resolve(
            Result.ok({
              status: "available",
              manifest: {
                version: 1,
                requestId: runId,
                freshnessScope: "cells",
                propertyIds: only,
                serviceTier: "standard",
              },
            }),
          ),
        hasCompletedEntity: async () => await Promise.resolve(false),
        endRun: async () => await Promise.resolve(true),
      }),
  );
  await processWorkflowEntityRun({
    actor: createRootRunActor(
      {
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        runId,
      },
      brandPersistedExtractionRunId,
      database,
    ),
    admission: testModelAdmission(ids.orgA),
    data: {
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      entityId: ids.entityA1,
      executionPlan,
      requestId: runId,
      serviceTier: "standard",
    },
    signal: new AbortController().signal,
    extractionRuns,
  });
};

const cell = async (propertyId: SafeId<"property">) =>
  (
    await testDb
      .select({ content: fields.content })
      .from(fields)
      .where(
        and(
          eq(fields.propertyId, propertyId),
          eq(fields.entityVersionId, versionId),
        ),
      )
  ).map(({ content }) => ("value" in content ? content.value : content.type));

type OptionCase = {
  name: string;
  type?: SelectType;
  condition?: (kindId: string) => unknown;
  /** The column after the change; the option NDA is renamed by default. */
  next?: UpdateBody["content"];
};

const refused: OptionCase[] = [
  { name: "renamed" },
  { name: "removed", next: KIND(["Lease"]) },
  { name: "written with other capitals", next: KIND(["Nda", "Lease"]) },
  { name: "written with a space", next: KIND(["NDA ", "Lease"]) },
  { name: "gone with the type of the column", next: TEXT },
  {
    name: "named by 'is not'",
    condition: (id) => is(id, "neq", "NDA"),
  },
  {
    name: "one of several in 'is one of'",
    condition: (id) => has(id, "in", ["Lease", "NDA"]),
  },
  {
    name: "read in part by 'contains', without regard to capitals",
    condition: (id) => has(id, "contains", "nd"),
  },
  {
    name: "read in part by 'does not contain'",
    condition: (id) => has(id, "not_contains", "NDA"),
  },
  {
    name: "named deep in a negated group",
    condition: (id) => ({
      type: "group",
      combinator: "and",
      negated: true,
      children: [either(is(id, "eq", "Lease"), is(id, "eq", "NDA"))],
    }),
  },
  {
    name: "named by a condition of the older form",
    condition: () => ({
      version: 1,
      type: "string",
      operator: "eq",
      value: "NDA",
    }),
  },
  ...[
    {
      name: "named by 'contains all' of a multi select",
      condition: (id: string) => has(id, "contains_all", ["NDA", "Lease"]),
    },
    {
      name: "named by 'contains' of a multi select",
      condition: (id: string) => has(id, "contains", "nda"),
    },
    {
      name: "named by 'is' of a multi select with several words",
      condition: (id: string) => is(id, "eq", "Lease,NDA"),
    },
    {
      name: "named by 'is one of' of a multi select with several words",
      condition: (id: string) => has(id, "in", ["Lease,NDA"]),
    },
  ].map((multi) => ({
    ...multi,
    type: "multi-select" as const,
    next: KIND(["Confidentiality", "Lease"], "multi-select"),
  })),
];

test.each(refused)(
  "an option a condition uses stays: $name",
  async ({ type, condition, next = KIND(["Confidentiality", "Lease"]) }) => {
    const { kindId, penaltyId } = await seed({ type, condition });
    const before = await readColumn(kindId);
    const answer = await save(kindId, { content: next, tool: BY_HAND });
    expect(answer).toMatchObject({
      code: 409,
      response: {
        code: PROPERTY_OPTION_IN_USE_CODE,
        retryable: false,
        optionsInUse: [{ option: "NDA", columns: [`Penalty ${penaltyId}`] }],
      },
    });
    expect(await readColumn(kindId)).toEqual(before);
  },
);

test("each option is answered with the columns that use it, a verdict's too", async () => {
  const { kindId, penaltyId } = await seed({
    condition: (id) => is(id, "eq", "Lease"),
  });
  const verdictId = createSafeId<"property">();
  await testDb.insert(properties).values({
    id: verdictId,
    workspaceId: ids.wsA1,
    name: `Verdict ${verdictId}`,
    content: KIND(["compliant", "deviation"]),
    tool: {
      version: 1,
      type: "playbook-verdict",
      askPropertyId: kindId,
      rule: { kind: "propertyConstraint", condition: is(kindId, "eq", "NDA") },
      severity: "high",
      tiers: { fallbacks: [], acceptableRules: [], notAcceptableRules: [] },
    },
    status: "fresh",
  });
  const before = await readColumn(kindId);
  expect(
    await save(kindId, {
      content: KIND(["Confidentiality", "Tenancy"]),
      tool: BY_HAND,
    }),
  ).toMatchObject({
    code: 409,
    response: {
      code: PROPERTY_OPTION_IN_USE_CODE,
      optionsInUse: [
        { option: "NDA", columns: [`Verdict ${verdictId}`] },
        { option: "Lease", columns: [`Penalty ${penaltyId}`] },
      ],
    },
  });
  expect(await readColumn(kindId)).toEqual(before);
});

const allowed: OptionCase[] = [
  { name: "an added option", next: KIND(["NDA", "Lease", "Loan"]) },
  { name: "another order", next: KIND(["Lease", "NDA"]) },
  {
    name: "another colour",
    next: {
      ...KIND([]),
      options: [
        { value: "NDA", color: "red" },
        { value: "Lease", color: "blue" },
      ],
    },
  },
  {
    name: "a renamed option that only cells hold",
    condition: (id) => is(id, "eq", "Lease"),
  },
  {
    name: "a renamed option under a condition that names none",
    condition: (id) => has(id, "is_not_empty"),
  },
  {
    name: "a renamed option that is only a part of the word in the condition",
    condition: (id) => is(id, "eq", "NDA, mutual"),
  },
  {
    name: "a renamed option of a multi select 'contains' reads only in part",
    type: "multi-select",
    condition: (id) => has(id, "contains", "ND"),
    next: KIND(["Confidentiality", "Lease"], "multi-select"),
  },
];

test.each(allowed)(
  "$name is saved",
  async ({ type, condition, next = KIND(["Confidentiality", "Lease"]) }) => {
    const { kindId } = await seed({ type, condition });
    expect(await save(kindId, { content: next, tool: BY_HAND })).toEqual({});
    expect((await readColumn(kindId)).content).toEqual(next);
  },
);

test.each([
  { kindTool: "by hand", type: "single-select" },
  { kindTool: "by hand", type: "multi-select" },
  { kindTool: "ai", type: "single-select" },
  { kindTool: "ai", type: "multi-select" },
] as const)(
  "the way the refusal names keeps every answer: $kindTool, $type",
  async ({ kindTool, type }) => {
    const names = (kindId: string, option: string) =>
      type === "single-select"
        ? is(kindId, "eq", option)
        : has(kindId, "contains", option);
    const { kindId, penaltyId } = await seed({
      kindTool,
      type,
      condition: (id) => names(id, "NDA"),
    });
    const tool = kindToolBody(kindTool);
    const runAndCheck = async (option: string) => {
      modelSays = option;
      await runMatter(kindTool === "ai" ? [kindId, penaltyId] : [penaltyId]);
      expect(await cell(kindId)).toEqual([picked(option, type).value]);
      expect(await cell(penaltyId)).toEqual(["New answer"]);
    };

    const both = KIND(["NDA", "Lease", "Confidentiality"], type);
    expect(await save(kindId, { content: both, tool })).toEqual({});
    await runAndCheck("NDA");

    const accepts = either(
      names(kindId, "NDA"),
      names(kindId, "Confidentiality"),
    );
    expect(await savePenalty(penaltyId, kindId, accepts)).toEqual({});
    await runAndCheck("NDA");

    if (kindTool === "by hand") {
      await testDb
        .update(fields)
        .set({ content: picked("Confidentiality", type) })
        .where(eq(fields.propertyId, kindId));
    }
    await runAndCheck("Confidentiality");

    const onlyNew = names(kindId, "Confidentiality");
    expect(await savePenalty(penaltyId, kindId, onlyNew)).toEqual({});
    await runAndCheck("Confidentiality");

    const renamed = KIND(["Confidentiality", "Lease"], type);
    expect(await save(kindId, { content: renamed, tool })).toEqual({});
    await runAndCheck("Confidentiality");
  },
);
