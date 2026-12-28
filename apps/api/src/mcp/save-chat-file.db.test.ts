import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import {
  auditLogs,
  chatFileDocuments,
  desktopRunnerRuns,
  entities,
  entityVersions,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  pendingUploads,
  properties,
  usagePolicies,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { chatFileAddress } from "@/api/lib/file-delivery/chat-file-address";
import { createUserFileKey } from "@/api/lib/file-key";
import * as fileScan from "@/api/lib/file-scan/scan-file-for-save";
import { agentRunScopes } from "@/api/mcp/agent-run-token";
import { handleMcpToolCall } from "@/api/mcp/tools";
import {
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createMatterWithMember } from "@/api/tests/helpers/matter-with-member";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { buildMcpSecurityPrincipal } from "@/api/tests/security/principal";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-in, the security scan and PGlite run in-process.
setDefaultTimeout(180_000);

const DESKTOP_ID = Bun.randomUUIDv7();
const TOOL = "save_document";

const testState = createTestState({
  file: import.meta.path,
  config: env,
});
const baseState = testState.forConfig(envBase);

let db: TestDatabase;
let store: FakeS3;
let organizationId: SafeId<"organization">;
let userId: SafeId<"user">;
let matterId: SafeId<"workspace">;

testState.beforeAll(async () => {
  db = await initAgentAuthTestDb();
  const matter = await createMatterWithMember(db);
  organizationId = toSafeId<"organization">(matter.organizationId);
  userId = toSafeId<"user">(matter.owner.userId);
  matterId = matter.workspaceId;
  await insertFileColumn(matterId);
  await seedComputer(db, {
    desktopId: DESKTOP_ID,
    owner: { organizationId, userId },
  });
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

beforeEach(() => {
  store = startFakeS3();
});

afterEach(() => {
  store.stop();
});

const insertFileColumn = async (workspaceId: SafeId<"workspace">) => {
  await db.insert(properties).values({
    id: createSafeId<"property">(),
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
};

const startRun = async () =>
  await seedChatRun(db, {
    desktopId: DESKTOP_ID,
    owner: { organizationId, userId },
    tokenMatterIds: [matterId],
  });

const deliverFile = async (threadId: SafeId<"chatThread">) => {
  const id = createSafeId<"userFile">();
  const mimeType = PLAIN_TEXT_MIME_TYPE;
  const bytes = new TextEncoder().encode(`Notice periods ${id}`);
  const s3Key = createUserFileKey({ fileId: id, mimeType, organizationId });
  store.put(envBase.S3_BUCKET, s3Key, bytes, mimeType);
  await db.insert(userFiles).values({
    id,
    threadId,
    userId,
    fileName: "notice-periods.txt",
    mimeType,
    sizeBytes: bytes.byteLength,
    sha256Hex: sha256Hex(bytes),
    s3Key,
  });
  return id;
};

const argsFor = (downloadUrl: string, workspaceId = matterId) => ({
  download_url: downloadUrl,
  matter_id: workspaceId,
});

type CallOptions = {
  args: { document_id?: string; download_url: string; matter_id?: string };
  /** The run that calls; without one, the member's own client does. */
  runId?: string;
  signal?: AbortSignal;
};

const callTool = async ({ args, runId, signal }: CallOptions) =>
  JSON.stringify(
    await handleMcpToolCall({
      mode: "default",
      toolName: TOOL,
      args,
      context: await buildMcpSecurityPrincipal({
        ...(runId === undefined
          ? {}
          : {
              credential: {
                type: "agent_run" as const,
                runId,
                place: "computer" as const,
              },
              grantedScopes: agentRunScopes("desktop_chat"),
            }),
        db,
        organizationId,
        ...(signal === undefined
          ? {}
          : { request: new Request("http://localhost/mcp", { signal }) }),
        recordAuditEvent: createAuditRecorder({
          organizationId,
          request: new Request("http://localhost/mcp"),
          server: null,
          userId,
          workspaceId: null,
        }),
        tokenWorkspaceIds: runId === undefined ? undefined : [matterId],
        userId,
      }),
    }),
  );

const linksOf = async (fileId: SafeId<"userFile">) =>
  await db
    .select({
      entityId: chatFileDocuments.entityId,
      workspaceId: chatFileDocuments.workspaceId,
    })
    .from(chatFileDocuments)
    .where(eq(chatFileDocuments.userFileId, fileId));

test("a run saves a file of its chat once, and is told of the document when it asks again", async () => {
  const { runId, threadId } = await startRun();
  const fileId = await deliverFile(threadId);
  const args = argsFor(chatFileAddress(fileId));

  const saved = await callTool({ args, runId });
  const links = await linksOf(fileId);
  expect(links).toEqual([
    { entityId: expect.any(String), workspaceId: matterId },
  ]);
  const entityId = links.at(0)?.entityId ?? "";
  expect(saved).toContain(entityId);

  // Asked again, the tool names the document instead of making another.
  const repeated = await callTool({ args, runId });
  expect(repeated).toContain("conflict");
  expect(repeated).toContain(entityId);
  expect(await linksOf(fileId)).toEqual(links);
});

test("two calls at once save a file as one document", async () => {
  const { runId, threadId } = await startRun();
  const fileId = await deliverFile(threadId);
  const before = await db.$count(entities, eq(entities.workspaceId, matterId));
  const call = { args: argsFor(chatFileAddress(fileId)), runId };

  const answers = await Promise.all([callTool(call), callTool(call)]);

  const links = await linksOf(fileId);
  expect(links).toHaveLength(1);
  const entityId = links.at(0)?.entityId ?? "";
  // One made the document, the other was told of it.
  for (const answer of answers) {
    expect(answer).toContain(entityId);
  }
  expect(answers.filter((answer) => answer.includes("conflict"))).toHaveLength(
    1,
  );
  expect(await db.$count(entities, eq(entities.workspaceId, matterId))).toBe(
    before + 1,
  );
});

test("a file saved again as a version, at once or later, keeps the version it made", async () => {
  const { runId, threadId } = await startRun();
  const [original, revised, other] = [
    await deliverFile(threadId),
    await deliverFile(threadId),
    await deliverFile(threadId),
  ];
  await callTool({ args: argsFor(chatFileAddress(original)), runId });
  const documentId = toSafeId<"entity">(
    (await linksOf(original)).at(0)?.entityId ?? "",
  );
  const versions = async () =>
    await db
      .select({ id: entityVersions.id })
      .from(entityVersions)
      .where(eq(entityVersions.entityId, documentId))
      .orderBy(entityVersions.versionNumber);
  const saveVersion = async (fileId: SafeId<"userFile">) =>
    await callTool({
      args: { document_id: documentId, download_url: chatFileAddress(fileId) },
      runId,
    });

  const answers = await Promise.all([
    saveVersion(revised),
    saveVersion(revised),
  ]);
  answers.push(await saveVersion(revised));

  expect(await versions()).toHaveLength(2);
  const madeId = (await versions()).at(-1)?.id ?? "";
  for (const answer of answers) {
    expect(answer).toContain(madeId);
    expect(answer).toContain("versionNumber");
  }

  // Only the current version counts: earlier bytes come back as a new one.
  await saveVersion(other);
  await saveVersion(revised);
  expect(await versions()).toHaveLength(4);
});

/** No room for another byte in the organization. */
const fillStorage = async () => {
  const id = createSafeId<"usagePolicy">();
  const endedAt = new Date("2026-10-01T08:00:00.000Z");
  await db.insert(usagePolicies).values({
    id,
    policyKey: `full-${id}`.slice(0, 64),
    displayName: "Full fixture",
    kind: "free",
    monthlyUsageUnits: 0,
    maxMembers: 1,
    storageBytesPerAssignment: 1n,
    serviceActionsPerPeriod: 3,
  });
  const ended = {
    state: ORGANIZATION_ACCESS_STATE.evaluationEnded,
    evaluationStartedAt: new Date(endedAt.getTime() - 60_000),
    evaluationEndsAt: endedAt,
    evaluationEndedAt: endedAt,
  };
  await db
    .insert(organizationAccessStates)
    .values({ organizationId, ...ended })
    .onConflictDoUpdate({
      target: organizationAccessStates.organizationId,
      set: ended,
    });
  testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
  baseState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
  return async () => {
    await db
      .delete(organizationAccessStates)
      .where(eq(organizationAccessStates.organizationId, organizationId));
    await db.delete(usagePolicies).where(eq(usagePolicies.id, id));
  };
};

test("a repeated version save keeps its version when the storage is full", async () => {
  const { runId, threadId } = await startRun();
  const [original, revised, other] = [
    await deliverFile(threadId),
    await deliverFile(threadId),
    await deliverFile(threadId),
  ];
  await callTool({ args: argsFor(chatFileAddress(original)), runId });
  const documentId = toSafeId<"entity">(
    (await linksOf(original)).at(0)?.entityId ?? "",
  );
  const saveVersion = async (fileId: SafeId<"userFile">) =>
    await callTool({
      args: { document_id: documentId, download_url: chatFileAddress(fileId) },
      runId,
    });
  const made = await saveVersion(revised);
  expect(made).toContain("versionNumber");
  const freeStorage = await fillStorage();
  const reservedBefore = await db.$count(pendingUploads);
  try {
    // The document already has these bytes, so nothing needs room.
    expect(await saveVersion(revised)).toBe(made);
    expect(await db.$count(pendingUploads)).toBe(reservedBefore);

    const refused = await saveVersion(other);
    expect(refused).toContain('"isError":true');
    expect(refused).toContain("capacity");
  } finally {
    await freeStorage();
  }
  expect(
    await db.$count(entityVersions, eq(entityVersions.entityId, documentId)),
  ).toBe(2);
});

test("a call stopped while its file is scanned saves nothing", async () => {
  const { runId, threadId } = await startRun();
  const fileId = await deliverFile(threadId);
  const before = await db.$count(entities, eq(entities.workspaceId, matterId));
  const args = argsFor(chatFileAddress(fileId));
  const call = new AbortController();
  const { scanFilePartForSave } = fileScan;
  const scan = spyOn(fileScan, "scanFilePartForSave").mockImplementation(
    async (file) => {
      const scanned = await scanFilePartForSave(file);
      call.abort();
      return scanned;
    },
  );
  try {
    const stopped = await callTool({ args, runId, signal: call.signal });
    expect(scan).toHaveBeenCalledTimes(1);
    expect(stopped).toContain('"isError":true');
  } finally {
    scan.mockRestore();
  }
  expect(await linksOf(fileId)).toEqual([]);
  expect(await db.$count(entities, eq(entities.workspaceId, matterId))).toBe(
    before,
  );

  // Nothing was left behind that a later save would trip over.
  await callTool({ args, runId });
  expect(await linksOf(fileId)).toHaveLength(1);
});

test("a run that ended can save nothing", async () => {
  const { runId, threadId } = await startRun();
  const [asDocument, asVersion] = [
    await deliverFile(threadId),
    await deliverFile(threadId),
  ];
  await callTool({ args: argsFor(chatFileAddress(asDocument)), runId });
  const documentId = toSafeId<"entity">(
    (await linksOf(asDocument)).at(0)?.entityId ?? "",
  );
  await db
    .update(desktopRunnerRuns)
    .set({ state: "finished", outcome: "completed" })
    .where(eq(desktopRunnerRuns.runId, runId));

  const refusals = [
    await callTool({ args: argsFor(chatFileAddress(asVersion)), runId }),
    await callTool({
      args: {
        document_id: documentId,
        download_url: chatFileAddress(asVersion),
      },
      runId,
    }),
  ];

  for (const refusal of refusals) {
    expect(refusal).toContain("The file is not one this call can save.");
  }
  expect(await linksOf(asVersion)).toEqual([]);
  expect(
    await db.$count(entityVersions, eq(entityVersions.entityId, documentId)),
  ).toBe(1);
});

test("a run cannot save a file of another chat of the same member", async () => {
  const other = await startRun();
  const fileId = await deliverFile(other.threadId);
  const { runId } = await startRun();

  const refused = await callTool({
    args: argsFor(chatFileAddress(fileId)),
    runId,
  });

  expect(refused).toContain("not_found");
  expect(await linksOf(fileId)).toEqual([]);
});

test("a caller that is no run cannot name a chat's file", async () => {
  const { threadId } = await startRun();
  const fileId = await deliverFile(threadId);

  const refused = await callTool({ args: argsFor(chatFileAddress(fileId)) });

  expect(refused).toContain("validation_error");
  expect(refused).toContain("download_url");
  expect(await linksOf(fileId)).toEqual([]);
});

test("an address with anything after the file's id is refused", async () => {
  const { runId, threadId } = await startRun();
  const fileId = await deliverFile(threadId);

  const refused = await callTool({
    args: argsFor(`${chatFileAddress(fileId)}/other`),
    runId,
  });

  expect(refused).toContain("validation_error");
  expect(await linksOf(fileId)).toEqual([]);
});

test("a run cannot save into a matter outside its token, though the member can open it", async () => {
  const outside = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id: outside,
    organizationId,
    name: "Lease review",
    reference: "LR-1",
  });
  await db.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: outside,
    userId,
  });
  await insertFileColumn(outside);
  const { runId, threadId } = await startRun();
  const fileId = await deliverFile(threadId);

  const refused = await callTool({
    args: argsFor(chatFileAddress(fileId), outside),
    runId,
  });

  expect(refused).toContain('"isError":true');
  expect(refused).not.toContain("Lease review");
  expect(await linksOf(fileId)).toEqual([]);
  expect(await db.$count(entities, eq(entities.workspaceId, outside))).toBe(0);
});

test("a file saved as a version names its source, and is a document of its own once the version is replaced", async () => {
  const { runId, threadId } = await startRun();
  const [original, first, second] = [
    await deliverFile(threadId),
    await deliverFile(threadId),
    await deliverFile(threadId),
  ];
  await callTool({ args: argsFor(chatFileAddress(original)), runId });
  const documentId = (await linksOf(original)).at(0)?.entityId ?? "";
  const saveVersion = async (fileId: SafeId<"userFile">) =>
    await callTool({
      args: { document_id: documentId, download_url: chatFileAddress(fileId) },
      runId,
    });

  expect(await saveVersion(first)).toContain("versionNumber");
  const sources = await db
    .select({ metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY_VERSION),
        eq(auditLogs.workspaceId, matterId),
      ),
    );
  expect(sources).toContainEqual({
    metadata: expect.objectContaining({
      provenance: { type: "chat_file", sourceFileId: first },
    }),
  });
  expect(await linksOf(first)).toEqual([]);

  // While the version is current, the file's bytes find the document.
  const same = await callTool({ args: argsFor(chatFileAddress(first)), runId });
  expect(same).toContain(documentId);

  // The second version replaced by another file: the bytes are gone from the
  // document's current version, so saving the file makes one of its own.
  expect(await saveVersion(second)).toContain("versionNumber");
  const third = await deliverFile(threadId);
  expect(await saveVersion(third)).toContain("versionNumber");
  const apart = await callTool({
    args: argsFor(chatFileAddress(second)),
    runId,
  });
  expect(apart).not.toContain("conflict");
  expect((await linksOf(second)).map(({ entityId }) => entityId)).not.toContain(
    documentId,
  );
  expect(await linksOf(second)).toHaveLength(1);
});
