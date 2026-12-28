import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { PassThrough } from "node:stream";
import * as v from "valibot";

import { MCP_CAPABILITY_CATALOG } from "@stll/api-contract/mcp-capability-catalog";
import { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  entities,
  legalListVerificationBlocks,
  legalListVerificationReadReceipts,
  legalListVerificationRuns,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { env } from "@/api/env";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { CONTENT_DELIVERY_AUDIT_ACTION } from "@/api/lib/audited-download";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { LIST_VERIFICATION_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { VERIFICATION_RUN_STATUSES } from "@/api/lib/lists/verification/contract";
import { recordVerificationRead } from "@/api/lib/lists/verification/read-audit";
import { readVerificationRun } from "@/api/lib/lists/verification/read-run";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { CAPABILITY_DISPATCH } from "@/api/mcp/generated/capability-dispatch/lists.verifications.get";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

import { resolveEffectiveGrants } from "../../../../../../packages/cli/src/auth/command-scopes";
import { parseCapabilityCatalog } from "../../../../../../packages/cli/src/capability-catalog-load";
import { bindCapabilityCatalog } from "../../../../../../packages/cli/src/capability-catalog-session";
import { deriveCapabilityLeaf } from "../../../../../../packages/cli/src/generate-capability-tree";
import { runCapabilityCommand } from "../../../../../../packages/cli/src/run-capability-command";
import { respondToMcpLifecycle } from "../../../../../../packages/cli/tests/mcp-test-lifecycle";
import get from "./get";

const testState = createTestState({ file: import.meta.path, config: env });

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const CANARY = "verification content sentinel Žluťoučký";

const seed = async (db: GatedTestDb) => {
  const organizationId = toSafeId<"organization">(`org_${Bun.randomUUIDv7()}`);
  const actor = toSafeId<"user">(`usr_${Bun.randomUUIDv7()}`);
  const otherActor = toSafeId<"user">(`usr_${Bun.randomUUIDv7()}`);
  const workspaceId = createSafeId<"workspace">();
  const otherWorkspaceId = createSafeId<"workspace">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Read audit firm",
    slug: organizationId,
    createdAt: new Date(),
  });
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: new Date(),
  });
  await db.insert(user).values(
    [actor, otherActor].map((id) => ({
      id,
      name: "Reader",
      email: `${id}@example.test`,
      emailVerified: true,
    })),
  );
  await db.insert(member).values(
    [actor, otherActor].map((userId) => ({
      id: Bun.randomUUIDv7(),
      userId,
      organizationId,
      role: "owner",
      createdAt: new Date(),
    })),
  );
  await db.insert(workspaces).values(
    [workspaceId, otherWorkspaceId].map((id) => ({
      id,
      organizationId,
      name: "Read audit matter",
      reference: id,
    })),
  );
  const rlsDb = markRlsDatabase(db);
  const scoped = (userId = actor) =>
    createScopedDb(
      rlsDb,
      [workspaceId, otherWorkspaceId],
      organizationId,
      userId,
    );
  const runIds = {
    completed: createSafeId<"legalListVerificationRun">(),
    failed: createSafeId<"legalListVerificationRun">(),
    queued: createSafeId<"legalListVerificationRun">(),
    running: createSafeId<"legalListVerificationRun">(),
  };
  for (const status of VERIFICATION_RUN_STATUSES) {
    const id = runIds[status];
    const entityId = createSafeId<"entity">();
    await db
      .insert(entities)
      .values({ id: entityId, workspaceId, name: "Verification document" });
    await db.insert(legalListVerificationRuns).values({
      id,
      organizationId,
      workspaceId,
      entityId,
      fileFieldId: createSafeId<"field">(),
      entityVersionId: createSafeId<"entityVersion">(),
      contentSha256: "a".repeat(64),
      status,
      errorCode: status === "failed" ? "internal" : null,
      evidence: {
        listId: createSafeId<"legalList">(),
        facts: [
          {
            factEntityId: createSafeId<"entity">(),
            text: CANARY,
            occurredOn: null,
            occurredOnPrecision: null,
            evidenceKind: null,
            medium: null,
            confidence: null,
            interpretationNote: CANARY,
            sources: [],
          },
        ],
      },
    });
    await scoped()(
      async (tx) =>
        await tx.insert(legalListVerificationBlocks).values({
          runId: id,
          workspaceId,
          ordinal: 0,
          blockId: "p1",
          kind: "docx-block",
          text: CANARY,
        }),
    );
  }
  const recorder = (userId = actor): AuditRecorder =>
    createAuditRecorder({
      organizationId,
      workspaceId,
      userId,
      request: new Request("https://example.test/verification"),
      server: null,
    });
  const read = async ({
    runId = runIds.completed,
    userId = actor,
    at = "2026-10-05T10:00:00Z",
    record = recorder(userId),
  } = {}) =>
    await scoped(userId)(async (tx) => {
      const run = await readVerificationRun({ tx, workspaceId, runId });
      if (run === null) {
        throw new TypeError("Fixture run required");
      }
      await recordVerificationRead({
        tx,
        run,
        workspaceId,
        organizationId,
        userId,
        observedAt: new Date(at),
        recordAuditEvent: record,
      });
      return run;
    });
  const events = async () =>
    await scoped()(
      async (tx) =>
        await tx
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, organizationId),
              eq(auditLogs.action, CONTENT_DELIVERY_AUDIT_ACTION.inline),
            ),
          )
          .limit(100),
    );
  const invoke = async ({
    runId = runIds.completed,
    matterId = workspaceId,
    userId = actor,
    record = recorder(userId),
  } = {}) =>
    await get.handler(
      createTestHandlerContext<Parameters<typeof get.handler>[0]>({
        scopedDb: NO_DB,
        workspaceId: matterId,
        session: { activeOrganizationId: organizationId },
        user: { id: userId },
        params: { runId },
        safeDb: createSafeDb(
          rlsDb,
          [workspaceId, otherWorkspaceId],
          organizationId,
          userId,
        ),
        audit: record,
      }),
    );
  const receipts = async () =>
    await scoped()(
      async (tx) =>
        await tx
          .select()
          .from(legalListVerificationReadReceipts)
          .where(eq(legalListVerificationReadReceipts.workspaceId, workspaceId))
          .limit(10),
    );
  const capabilityContext = async () => {
    const scopedDb = scoped();
    const safeDb = createSafeDb(rlsDb, [workspaceId], organizationId, actor);
    const featureAccessSnapshot = await scopedDb(
      async (tx) =>
        await resolveFeatureAccessSnapshot({
          tx,
          organizationId,
          userId: actor,
        }),
    );
    const context = authorizedMcpContextForTest({
      organizationId,
      userId: actor,
      userEmail: `${actor}@example.test`,
      memberRole: "owner",
      accessibleWorkspaceIds: [workspaceId],
      accessibleWorkspaceIdSet: new Set([workspaceId]),
      accessibleWorkspaceStatusById: new Map([[workspaceId, "active"]]),
      accessibleWorkspaces: [{ id: workspaceId, status: "active" }],
      safeDb,
      scopedDb,
      recordAuditEvent: recorder(),
      featureAccessSnapshot,
      request: new Request("https://example.test/mcp"),
      grantedScopes: ["stella:read"],
      createOperationDatabaseScope: () => ({
        safeDb,
        scopedDb,
        pinServerValidatedWorkspaceId: (id) => id === workspaceId,
      }),
      testDependencies: {
        isCapabilityFeatureEnabled: () => true,
        consumeInvokeCapabilityRateLimit: async () =>
          await Promise.resolve({ ok: true, retryAfterSeconds: 60 }),
        loadOrgSettingsForAuth: async () =>
          await Promise.resolve({
            orgAIConfig: null,
            orgAIConfigStatus: "ok",
            promptCachingEnabled: false,
            managedAIResidency: "eu",
            desktopAIActions: "preferred",
            lawSuggestions: "off",
          }),
      },
    });
    return context;
  };
  const capabilityRead = async () =>
    await handleMcpToolCall({
      mode: "advanced",
      context: await capabilityContext(),
      toolName: "read_capability",
      args: {
        capability: "lists.verifications.get",
        input: { params: { matterId: workspaceId, runId: runIds.completed } },
      },
    });
  const cliRead = async () => {
    const entry = parseCapabilityCatalog(repositoryCapabilityCatalog)?.find(
      (candidate) => candidate.id === "lists.verifications.get",
    );
    if (entry === undefined) {
      throw new TypeError("Committed verification capability required");
    }
    const { spec } = deriveCapabilityLeaf(entry);
    const context = await capabilityContext();
    // The command was built from the catalog with this digest; every
    // capability call carries it.
    const catalogDigest = "c".repeat(64);
    bindCapabilityCatalog({
      status: "bound",
      digest: catalogDigest,
      discard: async () => {
        await Promise.resolve();
      },
    });
    const calls: unknown[] = [];
    const sentDigests: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }
        const raw: unknown = await request.json();
        const envelope = v.parse(
          v.object({
            id: v.exactOptional(v.union([v.string(), v.number()])),
            method: v.string(),
          }),
          raw,
        );
        const lifecycle = respondToMcpLifecycle(envelope);
        if (lifecycle !== null) {
          return lifecycle;
        }
        if (envelope.method !== "tools/call") {
          return new Response(null, { status: 400 });
        }
        const { params } = v.parse(
          v.object({
            params: v.object({
              name: v.string(),
              arguments: v.exactOptional(v.record(v.string(), v.unknown())),
            }),
          }),
          raw,
        );
        calls.push(params);
        sentDigests.push(
          request.headers.get(MCP_CAPABILITY_CATALOG.digestHeader),
        );
        return Response.json({
          jsonrpc: "2.0",
          id: envelope.id,
          result: await handleMcpToolCall({
            mode: "advanced",
            context,
            toolName: uncheckedMcpToolName(
              params.name,
              "forwards the tool name the stubbed MCP endpoint receives",
            ),
            args: params.arguments ?? {},
          }),
        });
      },
    });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const output: string[] = [];
    const errors: string[] = [];
    stdout.on("data", (chunk: Buffer) => {
      output.push(chunk.toString());
    });
    stderr.on("data", (chunk: Buffer) => {
      errors.push(chunk.toString());
    });
    let exitCode: unknown;
    const cliProcess = new Proxy(process, {
      get(target, property, receiver) {
        if (property === "stdout") {
          return stdout;
        }
        if (property === "stderr") {
          return stderr;
        }
        if (property === "exitCode") {
          return exitCode;
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
      set(target, property, value, receiver) {
        if (property !== "exitCode") {
          return Reflect.set(target, property, value, receiver);
        }
        exitCode = value;
        return true;
      },
    });
    const encode = (value: object) =>
      Buffer.from(JSON.stringify(value)).toBase64({
        alphabet: "base64url",
        omitPadding: true,
      });
    const token = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({
      sub: actor,
      scope: "stella:read",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.sig`;
    try {
      await runCapabilityCommand({
        spec,
        context: {
          process: cliProcess,
          configDir: "",
          serverUrl: server.url.origin,
          token,
          effectiveGrants: resolveEffectiveGrants({ token }),
        },
        flags: {
          matterId: workspaceId,
          runId: runIds.completed,
          output: "json",
        },
      });
      expect(errors.join("")).toBe("");
      // A successful leaf leaves process.exitCode unset, which exits 0.
      expect(exitCode ?? 0).toBe(0);
      expect(sentDigests).toEqual([catalogDigest]);
      expect(calls).toEqual([
        {
          name: "read_capability",
          arguments: {
            capability: "lists.verifications.get",
            input: {
              params: { matterId: workspaceId, runId: runIds.completed },
            },
          },
        },
      ]);
      const result: unknown = JSON.parse(output.join(""));
      return result;
    } finally {
      await server.stop(true);
      stdout.destroy();
      stderr.destroy();
    }
  };
  return {
    capabilityRead,
    cliRead,
    organizationId,
    actor,
    otherActor,
    workspaceId,
    otherWorkspaceId,
    runIds,
    scoped,
    read,
    events,
    receipts,
    invoke,
    recorder,
  };
};

const withFixture = async (
  exercise: (fixture: Awaited<ReturnType<typeof seed>>) => Promise<void>,
) => {
  const databaseUrl = process.env["DATABASE_URL"];
  if (databaseUrl === undefined) {
    throw new TypeError("DATABASE_URL required");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const db = openClient({ max: 4 }).db;
    const fixture = await seed(db);
    const previous = env.API_FEATURE_ACCESS_GRANTS;
    testState.setConfig(
      "API_FEATURE_ACCESS_GRANTS",
      organizationFeatureGrants(fixture.organizationId, [
        LIST_VERIFICATION_FEATURE_ID,
      ]),
    );
    try {
      await exercise(fixture);
    } finally {
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", previous);
      await deleteOrganizationsForTest(db, [fixture.organizationId]);
      await db.delete(user).where(eq(user.id, fixture.actor));
      await db.delete(user).where(eq(user.id, fixture.otherActor));
    }
  });
};

describe.skipIf(!enabled)("verification point-read audit", () => {
  test("content reads dedupe per actor and Prague day, including concurrent reads", async () =>
    await withFixture(async (f) => {
      await Promise.all(Array.from({ length: 4 }, async () => await f.read()));
      expect(await f.events()).toHaveLength(1);
      await f.read({ at: "2026-10-05T21:59:59Z" });
      expect(await f.events()).toHaveLength(1);
      await f.read({ at: "2026-10-05T22:00:00Z" });
      expect(await f.events()).toHaveLength(2);
      await f.read({ userId: f.otherActor });
      await f.read({ runId: f.runIds.failed });
      expect(await f.events()).toHaveLength(4);
      await f.read({ runId: f.runIds.queued });
      await f.read({ runId: f.runIds.running });
      expect(await f.events()).toHaveLength(6);
    }));

  test.each([
    ["2026-03-28T22:59:59Z", "2026-03-28T23:00:00Z"],
    ["2026-03-29T21:59:59Z", "2026-03-29T22:00:00Z"],
    ["2026-10-25T22:59:59Z", "2026-10-25T23:00:00Z"],
  ])(
    "Prague midnight follows DST: %s to %s",
    async (before, after) =>
      await withFixture(async (f) => {
        await f.read({ at: before });
        await f.read({ at: after });
        expect(await f.events()).toHaveLength(2);
      }),
  );

  test.each(VERIFICATION_RUN_STATUSES)(
    "%s read identifies the entity and pin without content",
    async (status) =>
      await withFixture(async (f) => {
        const run = await f.read({ runId: f.runIds[status] });
        expect(run.blocks.at(0)?.text).toBe(CANARY);
        expect(run.evidence.facts.at(0)?.text).toBe(CANARY);
        const event = (await f.events()).at(0);
        expect(event).toMatchObject({
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: run.entityId,
          workspaceId: f.workspaceId,
          userId: f.actor,
          metadata: {
            disposition: "inline",
            format: "verification-run",
            runId: run.id,
            listId: run.evidence.listId,
            fileFieldId: run.fileFieldId,
            entityVersionId: run.entityVersionId,
            status: run.status,
          },
        });
        expect(JSON.stringify(event)).not.toContain(CANARY);
        expect(JSON.stringify(event)).not.toContain("a".repeat(64));
      }),
  );

  test("denied grants and another matter produce no access event", async () =>
    await withFixture(async (f) => {
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", {});
      expect(await f.invoke()).toMatchObject({ code: 404 });
      testState.setConfig(
        "API_FEATURE_ACCESS_GRANTS",
        organizationFeatureGrants(f.organizationId, [
          LIST_VERIFICATION_FEATURE_ID,
        ]),
      );
      expect(await f.invoke({ matterId: f.otherWorkspaceId })).toMatchObject({
        code: 404,
      });
      expect(await f.events()).toHaveLength(0);
    }));

  test("MCP and CLI capability reads use the point handler and share its daily audit", async () =>
    await withFixture(async (f) => {
      const dispatch =
        await CAPABILITY_DISPATCH["lists.verifications.get"].load();
      expect(dispatch["default"]).toBe(get);
      const rest = await f.invoke();
      const mcp = await f.capabilityRead();
      expect(mcp.isError).not.toBe(true);
      expect(mcp.structuredContent).toEqual({ result: rest });
      expect(await f.events()).toHaveLength(1);
      expect(await f.cliRead()).toEqual(rest);
      expect(await f.events()).toHaveLength(1);
    }));

  test.each(["MCP", "REST"])(
    "the first MCP capability read records an audit and receipt, deduping a subsequent %s read",
    async (nextReader) =>
      await withFixture(async (f) => {
        expect(await f.events()).toHaveLength(0);
        expect(await f.receipts()).toHaveLength(0);

        const first = await f.capabilityRead();
        expect(first.isError).not.toBe(true);
        expect(first.structuredContent).toMatchObject({
          result: { id: f.runIds.completed, status: "completed" },
        });
        const events = await f.events();
        expect(events).toHaveLength(1);
        expect(events.at(0)).toMatchObject({
          userId: f.actor,
          workspaceId: f.workspaceId,
          metadata: { runId: f.runIds.completed },
        });
        const receipts = await f.receipts();
        expect(receipts).toHaveLength(1);
        expect(receipts.at(0)).toMatchObject({
          organizationId: f.organizationId,
          workspaceId: f.workspaceId,
          runId: f.runIds.completed,
          userId: f.actor,
        });

        if (nextReader === "REST") {
          expect(first.structuredContent).toEqual({ result: await f.invoke() });
        } else {
          const second = await f.capabilityRead();
          expect(second.isError).not.toBe(true);
          expect(second.structuredContent).toEqual(first.structuredContent);
        }
        expect(await f.events()).toEqual(events);
        expect(await f.receipts()).toEqual(receipts);
      }),
  );

  test("audit failure returns no content and rolls back the receipt", async () =>
    await withFixture(async (f) => {
      const broken: AuditRecorder = async (tx, event) => {
        await f.recorder()(tx, event);
        await tx.insert(legalListVerificationReadReceipts).values({
          organizationId: f.organizationId,
          workspaceId: f.workspaceId,
          runId: f.runIds.completed,
          userId: f.actor,
          auditedDay: "2026-10-05",
        });
      };
      const result = await f.invoke({ record: broken });
      expect(result).toMatchObject({ code: 500 });
      expect(JSON.stringify(result)).not.toContain(CANARY);
      expect(await f.events()).toHaveLength(0);
      expect(await f.receipts()).toHaveLength(0);
      expect(await f.invoke()).toHaveProperty("blocks");
      expect(await f.events()).toHaveLength(1);
    }));
});
