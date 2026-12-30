import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  attenuateSafeDb,
  composeSafeDb,
  onLiveMembership,
  onMatter,
  readInSnapshot,
} from "@/api/db/scoped";
import type { SnapshotSafeDb } from "@/api/db/scoped";
import type getMessages from "@/api/handlers/chat/messages/list";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const event = {
  action: AUDIT_ACTION.UPDATE,
  resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
  resourceId: "workspace_test",
} as const satisfies AuditEvent;

const transaction = () => asTestRaw<Parameters<AuditRecorder>[0]>({});

// Never executed: these calls guard the requirements over all test files.
// Exported so the compiler keeps checking code nothing calls.
export const checkRequiredCollaborators = () => {
  // @ts-expect-error audit choice is required
  createTestHandlerContext({ safeDb: NO_DB, scopedDb: NO_DB });
  // @ts-expect-error safeDb choice is required
  createTestHandlerContext({ audit: NO_AUDIT, scopedDb: NO_DB });
  // @ts-expect-error scopedDb choice is required
  createTestHandlerContext({ audit: NO_AUDIT, safeDb: NO_DB });
  // @ts-expect-error collaborator choices cannot all be omitted
  createTestHandlerContext();
  createTestHandlerContext({
    audit: NO_AUDIT,
    safeDb: NO_DB,
    scopedDb: NO_DB,
    // @ts-expect-error the direct recorder is derived from the audit choice
    recordAuditEvent: auditRecorderDouble(),
  });
};

// Never executed: raw fixture casts cannot erase a handler's scope contract.
export const checkRequiredInvocationScope = (request: Request) => {
  type Invocation = Parameters<typeof getMessages.handler>[0];
  const withoutRoute = { request };
  // @ts-expect-error Raw handler fixtures must supply a declared route.
  asTestRaw<Invocation>(withoutRoute);
  // @ts-expect-error Raw handler fixtures must supply their request too.
  asTestRaw<Invocation>({ route: "/v1/chat/threads/:threadId/messages" });
  asTestRaw<Invocation>({
    request,
    route: "/v1/chat/threads/:threadId/messages",
  });
  // @ts-expect-error A never target cannot forge a handler context either.
  asTestRaw<never>({});
  const generated = createTestHandlerContext<Record<string, unknown>>({
    audit: NO_AUDIT,
    safeDb: NO_DB,
    scopedDb: NO_DB,
  });
  ({
    request: generated.request,
    route: generated.route,
  }) satisfies SafeHandlerLogContext;
  const invoke = (_context: Invocation) => undefined;
  // @ts-expect-error Contextual inference cannot bypass the scope requirement.
  invoke(asTestRaw(withoutRoute));
};

describe("handler contexts require explicit collaborators", () => {
  test("a snapshot read on a handle without snapshots names what to build", async () => {
    const { safeDb } = createTestHandlerContext({
      audit: NO_AUDIT,
      safeDb: safeDbFromScoped(async (run) => await run(transactionDouble({}))),
      scopedDb: NO_DB,
    });
    expect(Result.isOk(await safeDb(async () => 1))).toBe(true);
    expect(
      await rejectionOf(readInSnapshot(safeDb, async () => 1)),
    ).toMatchObject({ message: expect.stringContaining("toSafeDbMock") });
  });

  test("an interceptor sees plain, snapshot, narrowed, live and one-matter calls", async () => {
    const opened: string[] = [];
    const handle = (scope: string): SnapshotSafeDb =>
      composeSafeDb({
        run: async (fn) => {
          opened.push(`${scope} plain`);
          return Result.ok(await fn(transactionDouble({})));
        },
        runInSnapshot: async (fn) => {
          opened.push(`${scope} snapshot`);
          return Result.ok(await fn(transactionDouble({})));
        },
        narrow: () => handle("narrowed"),
        live: () => handle("live"),
        matter: () => handle("matter"),
      });
    let seen = 0;
    const safeDb = interceptSafeDb(
      handle("full"),
      (run) => async (fn, retry) => {
        seen += 1;
        return await run(fn, retry);
      },
    );
    const narrowed = attenuateSafeDb(safeDb, []);
    for (const opener of [
      safeDb,
      narrowed,
      onLiveMembership(safeDb),
      onMatter(safeDb, createSafeId<"workspace">()),
    ]) {
      await opener(async () => 1);
      await readInSnapshot(opener, async () => 1);
    }
    expect(opened).toEqual([
      "full plain",
      "full snapshot",
      "narrowed plain",
      "narrowed snapshot",
      "live plain",
      "live snapshot",
      "matter plain",
      "matter snapshot",
    ]);
    expect(seen).toBe(8);
  });

  test("each request has its own response status and headers", () => {
    const collaborators = { audit: NO_AUDIT, safeDb: NO_DB, scopedDb: NO_DB };
    const first = createTestHandlerContext(collaborators);
    const second = createTestHandlerContext(collaborators);
    expect(first.set).toEqual({ headers: {} });
    first.set.status = 201;
    first.set.headers["Retry-After"] = "2";
    expect(second.set).toEqual({ headers: {} });
    expect(
      createTestHandlerContext({ ...collaborators, set: first.set }).set,
    ).toBe(first.set);
  });

  test("settings overrides remain local to the constructed caller", async () => {
    const collaborators = { audit: NO_AUDIT, safeDb: NO_DB, scopedDb: NO_DB };
    const defaults = createTestHandlerContext(collaborators);
    const configured = createTestHandlerContext({
      ...collaborators,
      managedAIResidency: "us",
      promptCachingEnabled: true,
    });
    expect(defaults).not.toHaveProperty("orgAIConfig");
    expect(await defaults.getOrgAISettings()).toBe(
      await defaults.getOrgAISettings(),
    );
    expect(await defaults.getOrgAISettings()).toEqual({
      orgAIConfig: null,
      orgAIConfigStatus: "ok",
      promptCachingEnabled: false,
      managedAIResidency: "eu",
      desktopAIActions: "preferred",
      lawSuggestions: "off",
    });
    expect(await configured.getOrgAISettings()).toMatchObject({
      managedAIResidency: "us",
      promptCachingEnabled: true,
    });
    const getOrgAISettings = createTestOrgAISettingsGetter({
      orgAIConfigStatus: "unreadable",
    });
    const unavailable = createTestHandlerContext({
      ...collaborators,
      getOrgAISettings,
    });
    expect(unavailable.getOrgAISettings).toBe(getOrgAISettings);
    expect(await unavailable.getOrgAISettings()).toEqual({
      orgAIConfig: null,
      orgAIConfigStatus: "unreadable",
      promptCachingEnabled: null,
      managedAIResidency: null,
      desktopAIActions: null,
      lawSuggestions: null,
    });
  });

  test.each(["direct", "scoped"] as const)(
    "NO_AUDIT refuses an event through the %s recorder",
    async (type) => {
      const context = createTestHandlerContext({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
      });
      const recorder =
        type === "direct"
          ? context.recordAuditEvent
          : context.createAuditRecorder({ workspaceId: null });
      expect(
        await rejectionOf((async () => await recorder(transaction(), event))()),
      ).toMatchObject({
        message: expect.stringContaining(
          "NO_AUDIT path recorded an audit event",
        ),
      });
    },
  );

  test.each(["safeDb", "scopedDb"] as const)(
    "NO_DB refuses access through %s",
    async (type) => {
      const context = createTestHandlerContext({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
      });
      let ran = false;
      const access = async () =>
        await context[type](async () => {
          ran = true;
          await Promise.resolve();
        });
      expect(await rejectionOf(access())).toMatchObject({
        message: expect.stringContaining("NO_DB path accessed the database"),
      });
      expect(ran).toBe(false);
    },
  );

  test("one audit choice receives direct and scoped events", async () => {
    const events: AuditEvent[] = [];
    const context = createTestHandlerContext({
      audit: auditRecorderDouble((recorded) => {
        events.push(...recorded);
      }),
      safeDb: NO_DB,
      scopedDb: NO_DB,
    });
    await context.recordAuditEvent(transaction(), event);
    await context.createAuditRecorder({ workspaceId: null })(
      transaction(),
      event,
    );
    expect(events).toEqual([event, event]);
  });

  test("a workspace handler sees the supplied audit recorder", async () => {
    const events: AuditEvent[] = [];
    const recorder = auditRecorderDouble((recorded) => {
      events.push(...recorded);
    });
    const endpoint = createSafeHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* ({ recordAuditEvent }) {
        expect(recordAuditEvent).toBe(recorder);
        await recordAuditEvent(transaction(), event);
        return Result.ok({ recorded: true });
      },
    );
    const context = createTestHandlerContext<
      Parameters<typeof endpoint.handler>[0]
    >({
      audit: recorder,
      safeDb: NO_DB,
      scopedDb: NO_DB,
    });
    expect(await endpoint.handler(context)).toEqual({ recorded: true });
    expect(events).toEqual([event]);
  });

  test("a workspace handler records through its workspace caller's recorder", async () => {
    // The workspace caller is built bound to the proven matter, so the
    // handler uses that recorder as given and never rebuilds one.
    const bound = auditRecorderDouble();
    const workspaceIds: (SafeId<"workspace"> | null | undefined)[] = [];
    const endpoint = createSafeHandler(
      {
        effect: "read",
        contract: "patch",
        permissions: { workspace: ["read"] },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "health_infra" },
      },
      async function* ({ recordAuditEvent }) {
        expect(recordAuditEvent).toBe(bound);
        return Result.ok({ recorded: true });
      },
    );
    const context = createTestHandlerContext<
      Parameters<typeof endpoint.handler>[0]
    >({
      audit: bound,
      createAuditRecorder: (opts) => {
        workspaceIds.push(opts?.workspaceId);
        return auditRecorderDouble();
      },
      safeDb: NO_DB,
      scopedDb: NO_DB,
    });
    expect(await endpoint.handler(context)).toEqual({ recorded: true });
    expect(workspaceIds).toEqual([]);
  });

  test("an explicit scoped factory receives its own events", async () => {
    const directEvents: AuditEvent[] = [];
    const scopedEvents: AuditEvent[] = [];
    const context = createTestHandlerContext({
      audit: auditRecorderDouble((events) => {
        directEvents.push(...events);
      }),
      createAuditRecorder: () =>
        auditRecorderDouble((events) => {
          scopedEvents.push(...events);
        }),
      safeDb: NO_DB,
      scopedDb: NO_DB,
    });
    await context.recordAuditEvent(transaction(), event);
    const scopedEvent = { ...event, workspaceId: null };
    await context.createAuditRecorder({ workspaceId: null })(
      transaction(),
      scopedEvent,
    );
    expect(directEvents).toEqual([event]);
    expect(scopedEvents).toEqual([scopedEvent]);
  });
});
