import { toolDefinition } from "@tanstack/ai";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { SpawnSubagentsResult } from "@stll/api-contract/spawn-subagents";
import { createTestState } from "@stll/test-state";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import { env } from "@/api/env";
import type {
  RunSubagentOptions,
  RunSubagentResult,
} from "@/api/handlers/chat/subagent-runner";
import { createSubagentReadLedger } from "@/api/handlers/chat/subagent-runs";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { isPublicLawReadName } from "@/api/handlers/chat/tools/corpus-scope";
import { buildChatCodeModeTools } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { registerSandboxTestHygiene } from "@/api/handlers/chat/tools/execute/sandbox/sandbox-test-hygiene";
import { READ_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { isRegistryReadToolName } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import {
  createSpawnSubagentsTool,
  SUBAGENT_READS_UNREADABLE_MESSAGE,
} from "@/api/handlers/chat/tools/spawn-subagents-tool";
import { holdToolsToSubagentDocuments } from "@/api/handlers/chat/tools/subagent-document-scope";
import {
  recordSubagentRegistryRead,
  SUBAGENT_READ_ATTRIBUTION,
  SUBAGENT_REGISTRY_READ_ATTRIBUTION,
} from "@/api/handlers/chat/tools/subagent-read-attribution";
import { projectToolMapForSubagent } from "@/api/handlers/chat/tools/subagent-tools";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import {
  applyChatToolPolicy,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import {
  createChatRefRegistry,
  type EntityTarget,
} from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { encryptContent } from "@/api/lib/content-encryption";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { createRunStoreDouble } from "@/api/tests/helpers/subagent-run-store-double";
import { savepointDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

// The script reads run in the real QuickJS sandbox: share the sandbox suite's
// ceiling and drain its admission state after each test.
registerSandboxTestHygiene();

const uid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const ORGANIZATION_ID = toSafeId<"organization">("org_1");
const USER_ID = toSafeId<"user">("user_1");
const THREAD_ID = toSafeId<"chatThread">(uid(2));
const MATTER = toSafeId<"workspace">(uid(1));
const MOVED_TO = toSafeId<"workspace">(uid(3));
const DOCUMENT = {
  entityId: toSafeId<"entity">(uid(10)),
  workspaceId: MATTER,
} as const satisfies EntityTarget;
const OTHER_DOCUMENT = {
  entityId: toSafeId<"entity">(uid(11)),
  workspaceId: MATTER,
} as const satisfies EntityTarget;

const EXTRACTED_TEXT = "Clause 12: either party may terminate";
const extractedEnvelope = await encryptContent(ORGANIZATION_ID, EXTRACTED_TEXT);

const fileField = {
  id: uid(61),
  propertyId: uid(62),
  content: {
    version: 1,
    type: "file",
    id: uid(63),
    fileName: "Lease.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12_345,
    encrypted: false,
    sha256Hex: "a".repeat(64),
    pdfFileId: uid(64),
  },
};

type SelectChain = {
  from: () => SelectChain;
  innerJoin: () => SelectChain;
  where: () => SelectChain;
  orderBy: () => SelectChain;
  limit: () => SelectChain;
  then: (resolve: (rows: readonly unknown[]) => unknown) => Promise<unknown>;
};

const selectRows = (rows: readonly unknown[]): SelectChain => {
  const chain: SelectChain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    // oxlint-disable-next-line unicorn/no-thenable -- drizzle query builders are thenable, and the double is awaited mid-chain the same way
    then: async (resolve) => await Promise.resolve(rows).then(resolve),
  };
  return chain;
};

/**
 * One stored lease in `MATTER`, answering `read_document` and
 * `read_content_across_matters` as the database would.
 */
const leaseScopedDb = (): ScopedDb => {
  const transaction: Transaction = savepointDouble({
    selectDistinct: () => selectRows([{ id: MATTER }]),
    query: {
      entities: {
        findFirst: async () =>
          await Promise.resolve({
            createdAt: new Date("2025-12-01T00:00:00.000Z"),
            workspaceId: MATTER,
            kind: "document",
            name: "Lease",
            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
            extractedContent: null,
            currentVersion: {
              id: uid(60),
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
              fields: [fileField],
            },
            versions: [{ id: uid(60) }],
          }),
      },
      documentProcessingRuns: {
        findFirst: async () => await Promise.resolve(undefined),
        findMany: async () => await Promise.resolve([]),
      },
      entityVersions: {
        findFirst: async () => await Promise.resolve({ id: uid(60) }),
      },
      extractedContent: {
        findFirst: async () => await Promise.resolve(null),
        findMany: async () =>
          await Promise.resolve([
            {
              charCount: EXTRACTED_TEXT.length,
              ciphertext: extractedEnvelope.ciphertext,
              entityId: DOCUMENT.entityId,
              extractedAt: new Date("2026-01-02T00:00:00.000Z"),
              iv: extractedEnvelope.iv,
              language: null,
              ocrRunId: null,
              sourceEntityVersionId: uid(60),
              sourceFieldId: uid(61),
              sourceFileId: uid(63),
              sourceSha256Hex: "a".repeat(64),
              workspaceId: MATTER,
              entity: {
                name: "Lease",
                workspaceId: MATTER,
                workspace: { status: "active" },
                versions: [{ id: uid(60) }],
                currentVersion: {
                  id: uid(60),
                  createdAt: new Date("2026-01-01T00:00:00.000Z"),
                  deletedAt: null,
                  fields: [fileField],
                },
              },
            },
          ]),
      },
      organizationSettings: {
        findFirst: async () =>
          await Promise.resolve({ documentProcessingMode: "off" }),
      },
      searchDocuments: {
        findFirst: async () => await Promise.resolve(undefined),
      },
    },
    rollback: () => panic("The double rolls back by rejecting its callback"),
    transaction: async (run) => await run(transaction),
  });
  return async (run) => await run(transaction);
};

/** A chat tool a subagent may call whose reads no ref names. */
const findTextTool = (calls: string[]) =>
  applyChatToolPolicy(
    toolDefinition({
      name: "find_text",
      description: "Find text in the open document",
      inputSchema: toTanStackToolSchema(v.strictObject({ query: v.string() })),
    }).server(async ({ query }) => {
      calls.push(query);
      return await Promise.resolve({ matches: 1 });
    }),
    CHAT_TOOL_POLICY_KIND.internal,
  );

type SpawnHarnessOptions = {
  runStore: ReturnType<typeof createRunStoreDouble>;
  refRegistry: ReturnType<typeof createChatRefRegistry>;
  /** The matters the turn may read. */
  toolWorkspaceIds?: readonly SafeId<"workspace">[];
  runSubagent: (options: RunSubagentOptions) => Promise<RunSubagentResult>;
  findTextCalls?: string[];
};

/**
 * `spawn_subagents` over the subagent toolset chat builds: the real code-mode
 * tools and registry reads, projected and held to the run's documents by the
 * same wrappers `getChatTools` applies.
 */
const spawnHarness = ({
  runStore,
  refRegistry,
  toolWorkspaceIds = [MATTER],
  runSubagent,
  findTextCalls = [],
}: SpawnHarnessOptions) => {
  testState.setConfig("USAGE_ENFORCEMENT_ENABLED", false);
  testState.setConfig("AI_PROVIDER", "anthropic");
  testState.setConfig("ANTHROPIC_API_KEY", "sk-test");
  const scopedDb = leaseScopedDb();
  const execute =
    createSpawnSubagentsTool({
      buildSubagentToolset: ({ proposalSink, documentScope, reads }) => {
        const codeMode = buildChatCodeModeTools({
          documentedReads: [],
          memberRole: sessionMemberRole("owner"),
          organizationId: ORGANIZATION_ID,
          refRegistry,
          toolDefectMemo: createChatToolDefectMemo(),
          safeDb: toSafeDbMock(scopedDb),
          scopedDb,
          toolWorkspaceIds: resolveToolWorkspaceIds({
            accessibleWorkspaceIds: [...toolWorkspaceIds],
            pinnedIds: [],
          }),
          workspaceStatusById: new Map(
            toolWorkspaceIds.map((id) => [id, "active" as const]),
          ),
          userId: USER_ID,
          userEmail: "member@example.test",
          scriptCallTools: () => ({
            directTools: ["execute_typescript", "discover_tools"],
            unavailableReasons: new Map<string, string>(),
          }),
          subagentDocumentScope: documentScope,
          subagentReads: reads,
        });
        const tools: ChatToolMap = {
          execute_typescript: applyChatToolPolicy(
            codeMode.execute_typescript,
            CHAT_TOOL_POLICY_KIND.internal,
          ),
          discover_tools: applyChatToolPolicy(
            codeMode.discover_tools,
            CHAT_TOOL_POLICY_KIND.internal,
          ),
          find_text: findTextTool(findTextCalls),
        };
        return holdToolsToSubagentDocuments(
          projectToolMapForSubagent(tools, { proposalSink, reads }),
          documentScope,
        );
      },
      organizationId: ORGANIZATION_ID,
      modelAdmission: testModelAdmission(ORGANIZATION_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      safeDb: toSafeDbMock(scopedDb),
      turnSafeDb: toSafeDbMock(scopedDb),
      userId: USER_ID,
      workspaceId: MATTER,
      threadId: THREAD_ID,
      delegationDepth: 0,
      thirdPartyBoundary: { type: "raw" },
      refRegistry,
      toolWorkspaceIds,
      dependencies: {
        assertUsageAvailable: async () =>
          await Promise.resolve(panic("Usage is not enforced here")),
        runSubagent,
        runs: runStore.store,
      },
    }).spawn_subagents.execute ??
    panic("The subagent tool is missing its executor");
  return async (input: Parameters<typeof execute>[0]) =>
    await execute(input, { emitCustomEvent: () => {} });
};

const onlyResult = (output: { results: SpawnSubagentsResult[] }) =>
  output.results.at(0) ?? panic("The call returned no result");

const answered = (
  options: RunSubagentOptions,
  text: string,
): RunSubagentResult => ({
  outcome: "completed",
  text,
  transcript: [
    ...options.messages,
    {
      id: Bun.randomUUIDv7(),
      role: "assistant",
      parts: [{ type: "text", content: text }],
    },
  ],
  usage: undefined,
});

/** A run whose model runs `script` in the sandbox, then answers. */
const scriptingRun =
  (script: string, outputs: unknown[] = []) =>
  async (options: RunSubagentOptions) => {
    const execute =
      options.tools["execute_typescript"]?.execute ??
      panic("The subagent has no script tool");
    outputs.push(await execute({ typescriptCode: script }, undefined));
    return answered(options, "Read it.");
  };

const continuation = (runId: string) => ({
  subagents: [
    {
      action: "continue" as const,
      runId,
      title: "Lease",
      instruction: "Now check the break clause.",
    },
  ],
});

const runIdOf = (result: SpawnSubagentsResult) =>
  toSafeId<"chatSubagentRun">(result.runId ?? panic("A started run has an id"));

const READS = [
  { tool: "read_document", text: "Lease" },
  { tool: "read_content_across_matters", text: EXTRACTED_TEXT },
] as const;

const SCOPES = ["listed", "all"] as const;

const LOSSES = [
  {
    name: "deleted",
    readable: [],
    toolWorkspaceIds: [MATTER],
  },
  {
    name: "moved to another matter",
    readable: [{ ...DOCUMENT, workspaceId: MOVED_TO }],
    toolWorkspaceIds: [MATTER, MOVED_TO],
  },
  {
    name: "its matter's access revoked",
    readable: [DOCUMENT],
    toolWorkspaceIds: [],
  },
] as const;

const CASES = READS.flatMap((read) =>
  SCOPES.flatMap((scope) =>
    LOSSES.map((loss) => ({
      ...loss,
      read: read.tool,
      text: read.text,
      scope,
    })),
  ),
);

describe("a subagent's script reads, attributed at the tool boundary", () => {
  test.each(CASES)(
    "$read in a $scope run: the document $name refuses the continuation",
    async ({ read, text, scope, readable, toolWorkspaceIds }) => {
      const open: { current: readonly EntityTarget[] } = {
        current: [DOCUMENT],
      };
      const runStore = createRunStoreDouble({ readable: () => open.current });
      const refRegistry = createChatRefRegistry();
      // The parent saw the document before it delegated: its ref exists
      // before the run starts, and the read reuses it.
      const documentRef = refRegistry.toEntityRef(DOCUMENT);
      const outputs: unknown[] = [];
      const calls: RunSubagentOptions[] = [];
      const runSubagent = async (options: RunSubagentOptions) => {
        calls.push(options);
        return await scriptingRun(
          `return await external_${read}({ document_id: "${documentRef}" });`,
          outputs,
        )(options);
      };

      const first = onlyResult(
        await spawnHarness({ runStore, refRegistry, runSubagent })({
          subagents: [
            {
              title: "Lease",
              task: "Read the lease",
              ...(scope === "listed" ? { documentRefs: [documentRef] } : {}),
            },
          ],
        }),
      );
      expect(first.status).toBe("completed");
      expect(JSON.stringify(outputs)).toContain(text);
      const runId = runIdOf(first);
      expect(runStore.rows.get(runId)?.reads).toEqual({
        type: "attributed",
        documentIds: [DOCUMENT.entityId],
        workspaceIds: [MATTER],
      });

      open.current = readable;
      const refused = onlyResult(
        await spawnHarness({
          runStore,
          refRegistry,
          toolWorkspaceIds,
          runSubagent,
        })(continuation(runId)),
      );

      expect(refused).toEqual({
        index: 0,
        status: "failed",
        error: SUBAGENT_READS_UNREADABLE_MESSAGE,
      });
      expect(calls).toHaveLength(1);
    },
  );

  test("a run whose reads its member can still open continues", async () => {
    const runStore = createRunStoreDouble({ readable: () => [DOCUMENT] });
    const refRegistry = createChatRefRegistry();
    const documentRef = refRegistry.toEntityRef(DOCUMENT);
    const calls: RunSubagentOptions[] = [];
    const runSubagent = async (options: RunSubagentOptions) => {
      calls.push(options);
      return await scriptingRun(
        `return await external_read_document({ document_id: "${documentRef}" });`,
      )(options);
    };
    const execute = spawnHarness({ runStore, refRegistry, runSubagent });
    const first = onlyResult(
      await execute({ subagents: [{ title: "Lease", task: "Read" }] }),
    );

    const second = onlyResult(await execute(continuation(runIdOf(first))));

    expect(second.status).toBe("completed");
    expect(calls).toHaveLength(2);
  });

  test("a read the run's document scope refused is not recorded", async () => {
    const open: { current: readonly EntityTarget[] } = {
      current: [DOCUMENT, OTHER_DOCUMENT],
    };
    const runStore = createRunStoreDouble({ readable: () => open.current });
    const refRegistry = createChatRefRegistry();
    const documentRef = refRegistry.toEntityRef(DOCUMENT);
    const otherRef = refRegistry.toEntityRef(OTHER_DOCUMENT);
    const outputs: unknown[] = [];
    const runSubagent = scriptingRun(
      `return await external_read_document({ document_id: "${otherRef}" });`,
      outputs,
    );
    const execute = spawnHarness({ runStore, refRegistry, runSubagent });
    const first = onlyResult(
      await execute({
        subagents: [
          { title: "Lease", task: "Read", documentRefs: [documentRef] },
        ],
      }),
    );
    expect(JSON.stringify(outputs)).toContain(
      "only the documents it was given",
    );
    const runId = runIdOf(first);
    expect(runStore.rows.get(runId)?.reads).toEqual({
      type: "attributed",
      documentIds: [],
      workspaceIds: [],
    });

    open.current = [DOCUMENT];
    expect(onlyResult(await execute(continuation(runId))).status).toBe(
      "completed",
    );
  });

  test("parallel runs record only their own reads", async () => {
    const runStore = createRunStoreDouble();
    const refRegistry = createChatRefRegistry();
    const documentRef = refRegistry.toEntityRef(DOCUMENT);
    const runSubagent = async (options: RunSubagentOptions) =>
      JSON.stringify(options.messages).includes("Read the lease")
        ? await scriptingRun(
            `return await external_read_document({ document_id: "${documentRef}" });`,
          )(options)
        : answered(options, "Nothing to read.");

    const output = await spawnHarness({ runStore, refRegistry, runSubagent })({
      subagents: [
        { title: "Lease", task: "Read the lease" },
        { title: "Other", task: "Answer from memory" },
      ],
    });

    expect(
      output.results.map((result) => runStore.rows.get(runIdOf(result))?.reads),
    ).toEqual([
      {
        type: "attributed",
        documentIds: [DOCUMENT.entityId],
        workspaceIds: [MATTER],
      },
      { type: "attributed", documentIds: [], workspaceIds: [] },
    ]);
  });

  test("calling a tool whose reads no ref names makes the run not continuable", async () => {
    const runStore = createRunStoreDouble({ readable: () => [DOCUMENT] });
    const refRegistry = createChatRefRegistry();
    const findTextCalls: string[] = [];
    const calls: RunSubagentOptions[] = [];
    const runSubagent = async (options: RunSubagentOptions) => {
      calls.push(options);
      const findText =
        options.tools["find_text"]?.execute ??
        panic("The subagent has no find_text");
      await findText({ query: "break clause" }, undefined);
      return answered(options, "Found it.");
    };
    const execute = spawnHarness({
      runStore,
      refRegistry,
      runSubagent,
      findTextCalls,
    });
    const first = onlyResult(
      await execute({ subagents: [{ title: "Lease", task: "Find" }] }),
    );
    expect(findTextCalls).toEqual(["break clause"]);
    const runId = runIdOf(first);
    expect(runStore.rows.get(runId)?.reads).toEqual({
      type: "unattributable",
    });

    expect(onlyResult(await execute(continuation(runId)))).toEqual({
      index: 0,
      status: "failed",
      error: SUBAGENT_READS_UNREADABLE_MESSAGE,
    });
    expect(calls).toHaveLength(1);
  });
});

describe("how each registry read is attributed", () => {
  const entries = Object.keys(SUBAGENT_REGISTRY_READ_ATTRIBUTION)
    .filter(isRegistryReadToolName)
    .map((name) => [name, SUBAGENT_REGISTRY_READ_ATTRIBUTION[name]] as const);

  test("a read chat never projects is unattributable", () => {
    for (const [name, attribution] of entries) {
      if (!READ_TOOL_REF_FIELD_MAP[name].chatProjectable) {
        expect({ name, attribution }).toEqual({
          name,
          attribution: SUBAGENT_READ_ATTRIBUTION.unattributable,
        });
      }
    }
  });

  test("a read that shows no tenant content reads public law or a public register", () => {
    // A company register lookup reads the public register, not the tenant.
    const publicRegisterReads = new Set(["lookup_business_registry"]);
    for (const [name, attribution] of entries) {
      if (attribution === SUBAGENT_READ_ATTRIBUTION.none) {
        expect({
          name,
          publicSource:
            isPublicLawReadName(name) || publicRegisterReads.has(name),
        }).toEqual({ name, publicSource: true });
      }
    }
  });

  test("a read attributed by refs names its inputs by document or matter refs only", () => {
    for (const [name, attribution] of entries) {
      const entry = READ_TOOL_REF_FIELD_MAP[name];
      if (attribution === SUBAGENT_READ_ATTRIBUTION.refs) {
        expect(entry.chatProjectable).toBe(true);
        const kinds = entry.chatProjectable
          ? entry.inputRefs.map(({ kind }) => kind)
          : [];
        expect({
          name,
          kinds: kinds.filter((kind) => kind !== "entity" && kind !== "matter"),
        }).toEqual({ name, kinds: [] });
      }
    }
  });

  test("an unattributable read marks the run; a public read records nothing", () => {
    const ledger = createSubagentReadLedger({
      type: "attributed",
      documentIds: [],
      workspaceIds: [],
    });
    recordSubagentRegistryRead({
      toolName: "search_case_law",
      targets: [{ kind: "matter", workspaceId: MATTER }],
      reads: ledger,
    });
    expect(ledger.reads()).toEqual({
      type: "attributed",
      documentIds: [],
      workspaceIds: [],
    });
    recordSubagentRegistryRead({
      toolName: "list_invoices",
      targets: [],
      reads: ledger,
    });
    expect(ledger.reads()).toEqual({ type: "unattributable" });
  });
});
