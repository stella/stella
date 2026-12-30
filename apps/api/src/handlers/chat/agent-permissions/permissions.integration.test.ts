import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { inArray } from "drizzle-orm";

import {
  CHAT_AGENT_PERMISSION_REFUSAL_CODE,
  runAgentPermissionsOf,
} from "@stll/api-contract/chat-agent-permissions";
import {
  CHAT_LOCAL_RUN_HARNESSES,
  type ChatLocalRunApprovalCeiling,
  type ChatLocalRunHarness,
} from "@stll/api-contract/chat-run-target";
import type { LocalRunNetworkPolicy } from "@stll/api-contract/local-run-network";
import { createTestClock } from "@stll/test-kit";

import type { SafeDb } from "@/api/db/safe-db";
import { chatAgentPermissions } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import createAgentPermission from "@/api/handlers/chat/agent-permissions/create";
import deleteAgentPermission from "@/api/handlers/chat/agent-permissions/delete";
import listAgentPermissions from "@/api/handlers/chat/agent-permissions/list";
import { storeAgentPermissionOnTx } from "@/api/handlers/chat/agent-permissions/store";
import { loadChatToolGrants } from "@/api/handlers/chat/tools/chat-tool-grants";
import { createResponseSet } from "@/api/http/context";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { updateLocalRunApprovalCeiling } from "@/api/lib/chat/local-run-approval-ceiling";
import { updateLocalRunNetworkPolicy } from "@/api/lib/chat/local-run-network-policy";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createOrganizationScopedTestDb,
  createTestHandlerContext,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  AGENT_PERMISSIONS_PAGE,
  agentPermissionsScalingScenario,
  seedAgentPermissionsScaling,
} from "@/api/tests/read-scaling/chat-agent-permissions";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// What a member lets their agents do without asking lives in the API: what
// one session stores, a later read (another device, a reload) returns.

const WEB_SEARCH = { type: "web_search" } as const;
const clock = createTestClock();

let testDb: TestDatabase;
let ids: TestIds;

type Member = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};
const member = (): Member => ({
  organizationId: ids.orgA,
  userId: ids.userA1,
});
const colleague = (): Member => ({
  organizationId: ids.orgA,
  userId: ids.userA2,
});
/** The same person in another organization. */
const elsewhere = (): Member => ({
  organizationId: ids.orgB,
  userId: ids.userA1,
});

const audits: AuditEvent[] = [];
const audit = auditRecorderDouble((events) => {
  audits.push(...events);
});

const safeDbOf = ({ organizationId, userId }: Member): SafeDb =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], organizationId, userId));

const setLimits = async ({
  maxApprovals = "full_auto",
  network = { mode: "open" },
}: {
  maxApprovals?: ChatLocalRunApprovalCeiling;
  network?: LocalRunNetworkPolicy;
}) => {
  const written = await safeDbOf(member())(async (tx) => {
    await updateLocalRunApprovalCeiling(tx, {
      organizationId: ids.orgA,
      maxApprovals,
      recordAuditEvent: auditRecorderDouble(),
    });
    await updateLocalRunNetworkPolicy(tx, {
      organizationId: ids.orgA,
      policy: network,
      recordAuditEvent: auditRecorderDouble(),
      now: new Date(clock.now()),
    });
  });
  written.unwrap();
};

const clear = async () => {
  await testDb
    .delete(chatAgentPermissions)
    .where(inArray(chatAgentPermissions.userId, [ids.userA1, ids.userA2]));
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

beforeEach(async () => {
  audits.length = 0;
  await clear();
  await setLimits({});
});

afterEach(async () => {
  await clear();
  await setLimits({});
});

afterAll(async () => {
  await releaseRlsFixture();
});

const principal = (of: Member) => ({
  audit,
  safeDb: safeDbOf(of),
  scopedDb: createOrganizationScopedTestDb(testDb, of),
  session: { activeOrganizationId: of.organizationId },
  user: { id: of.userId },
});

const store = async (
  harness: ChatLocalRunHarness = "antigravity",
  {
    idempotencyKey,
    of = member(),
  }: { idempotencyKey?: string; of?: Member } = {},
) =>
  await createAgentPermission.handler(
    createTestHandlerContext<
      Parameters<typeof createAgentPermission.handler>[0]
    >({
      ...principal(of),
      body: { harness, subject: WEB_SEARCH },
      params: {},
      query: {},
      set: createResponseSet(),
      request: new Request("https://example.test/v1/chat/agent-permissions", {
        method: "POST",
        headers:
          idempotencyKey === undefined
            ? {}
            : { "Idempotency-Key": idempotencyKey },
      }),
      route: "/v1/chat/agent-permissions",
    }),
  );

const stored = async (...options: Parameters<typeof store>) => {
  const result = await store(...options);
  return result instanceof HttpStatusResponse || result instanceof Response
    ? panic("Expected the permission to be stored")
    : result;
};

const refusalOf = (result: unknown) =>
  result instanceof HttpStatusResponse
    ? { status: result.code, body: result.response }
    : panic("Expected a refusal");

const read = async (of: Member = member()) => {
  const result = await listAgentPermissions.handler(
    createTestHandlerContext<
      Parameters<typeof listAgentPermissions.handler>[0]
    >({
      ...principal(of),
      query: {},
    }),
  );
  return result instanceof HttpStatusResponse
    ? panic(`Expected the list, received status ${result.code}`)
    : result;
};

const remove = async (
  permissionId: SafeId<"chatAgentPermission">,
  of: Member = member(),
) =>
  await deleteAgentPermission.handler(
    createTestHandlerContext<
      Parameters<typeof deleteAgentPermission.handler>[0]
    >({
      ...principal(of),
      params: { permissionId },
    }),
  );

/** What a run of `harness` that starts now would carry. */
const carried = async (harness: ChatLocalRunHarness = "antigravity") => {
  const { organizationLimit, permissions } = await read();
  return runAgentPermissionsOf({
    harness,
    limit: organizationLimit,
    permissions,
    understood: ["web_search"],
  });
};

describe("agent permissions (database)", () => {
  test("nothing is allowed until the member stores it", async () => {
    expect(await read()).toEqual({
      permissions: [],
      organizationLimit: "none",
    });
    expect(await carried()).toEqual({ granted: [], offered: ["web_search"] });
  });

  test("a stored permission is read back, for its agent only, and audited once", async () => {
    const first = await stored("antigravity");
    expect(first).toEqual({
      id: first.id,
      harness: "antigravity",
      subject: WEB_SEARCH,
    });
    expect((await read()).permissions).toEqual([first]);
    expect((await carried("antigravity")).granted).toEqual([WEB_SEARCH]);
    expect((await carried("codex")).granted).toEqual([]);

    // Storing the same again answers the same entry and changes nothing.
    expect(await stored("antigravity")).toEqual(first);
    expect((await read()).permissions).toEqual([first]);
    expect(audits).toEqual([
      expect.objectContaining({
        action: "create",
        resourceType: "chat_agent_permission",
        resourceId: first.id,
        metadata: {
          harness: "antigravity",
          subject: WEB_SEARCH,
          scope: "always",
        },
      }),
    ]);
  });

  test("two sessions storing the same at once keep one entry", async () => {
    const [first, second] = await Promise.all([stored(), stored()]);
    expect(second).toEqual(first);
    expect((await read()).permissions).toEqual([first]);
    expect(audits).toHaveLength(1);
  });

  test("a colleague neither reads nor removes it, nor does the same person elsewhere", async () => {
    const own = await stored();
    for (const other of [colleague(), elsewhere()]) {
      expect((await read(other)).permissions).toEqual([]);
      expect(await remove(own.id, other)).toEqual({ deleted: false });
    }
    expect((await read()).permissions).toEqual([own]);

    // A colleague's own entry is another entry.
    const theirs = await stored("antigravity", { of: colleague() });
    expect(theirs.id).not.toBe(own.id);
    expect((await read()).permissions).toEqual([own]);
  });

  test("a removed permission is gone, and removing it again changes nothing", async () => {
    const own = await stored();
    audits.length = 0;
    expect(await remove(own.id)).toEqual({ deleted: true });
    expect(await read()).toMatchObject({ permissions: [] });
    expect((await carried()).granted).toEqual([]);
    expect(await remove(own.id)).toEqual({ deleted: false });
    expect(await remove(createSafeId<"chatAgentPermission">())).toEqual({
      deleted: false,
    });
    expect(audits).toEqual([
      expect.objectContaining({
        action: "delete",
        resourceType: "chat_agent_permission",
        resourceId: own.id,
      }),
    ]);
  });

  test("a late retry does not bring a removed permission back", async () => {
    const original = { idempotencyKey: "agent-permission-original" };
    const own = await stored("antigravity", original);
    expect(await remove(own.id)).toEqual({ deleted: true });
    const retry = await store("antigravity", original);
    if (!(retry instanceof Response)) {
      panic("Expected the original receipt");
    }
    expect(retry.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await retry.json()).toEqual(own);
    expect((await read()).permissions).toEqual([]);

    const renewed = await stored("antigravity", {
      idempotencyKey: "agent-permission-renewed",
    });
    expect(renewed.id).not.toBe(own.id);
  });

  test("the entries of one member are capped, and an equal one still answers", async () => {
    const own = await stored("antigravity");
    const storeAt = async (harness: ChatLocalRunHarness, max: number) =>
      (
        await safeDbOf(member())(
          async (tx) =>
            await storeAgentPermissionOnTx(tx, {
              owner: member(),
              harness,
              subject: WEB_SEARCH,
              recordAuditEvent: audit,
              max,
            }),
        )
      ).unwrap();
    expect(await storeAt("codex", 1)).toEqual({ type: "limit-reached" });
    expect(await storeAt("antigravity", 1)).toEqual({
      type: "stored",
      id: own.id,
    });
    expect((await read()).permissions).toEqual([own]);
    expect(await storeAt("codex", 2)).toMatchObject({ type: "stored" });
  });

  test.each([
    {
      name: "approvals",
      limits: { maxApprovals: "ask" },
      code: CHAT_AGENT_PERMISSION_REFUSAL_CODE.approvalsLimited,
    },
    {
      name: "network",
      limits: { network: { mode: "closed" } },
      code: CHAT_AGENT_PERMISSION_REFUSAL_CODE.networkLimited,
    },
  ] as const satisfies readonly {
    name: string;
    limits: Parameters<typeof setLimits>[0];
    code: string;
  }[])(
    "under the organization's $name limit a permission waits unused, can be removed, and applies again once raised",
    async ({ name, limits, code }) => {
      const kept = await stored("antigravity");
      const dropped = await stored("codex");
      audits.length = 0;

      await setLimits(limits);
      // Reading still works, and says why nothing applies.
      const limited = await read();
      expect(limited.organizationLimit).toBe(name);
      expect(limited.permissions).toContainEqual(kept);
      expect(limited.permissions).toHaveLength(2);
      expect(await carried()).toEqual({ granted: [], offered: [] });

      // Nothing new is stored, not even what is stored already.
      for (const harness of CHAT_LOCAL_RUN_HARNESSES) {
        expect(refusalOf(await store(harness))).toMatchObject({
          status: 409,
          body: { code },
        });
      }
      expect(audits).toEqual([]);

      // Taking a permission back is never held up.
      expect(await remove(dropped.id)).toEqual({ deleted: true });
      expect((await read()).permissions).toEqual([kept]);

      await setLimits({});
      expect(await read()).toEqual({
        permissions: [kept],
        organizationLimit: "none",
      });
      expect(await carried()).toEqual({
        granted: [WEB_SEARCH],
        offered: ["web_search"],
      });
      expect(await stored("codex")).toMatchObject({ harness: "codex" });
    },
  );

  test("reads the same work for the member's list whatever colleagues hold", async () => {
    const measureAt = async (size: number) => {
      const seeded = await seedAgentPermissionsScaling(testDb, {
        ...member(),
        size,
      });
      try {
        return await agentPermissionsScalingScenario.measure(seeded);
      } finally {
        await seeded.cleanup();
      }
    };
    const small = await measureAt(10);
    const large = await measureAt(200);
    expect(small.rows).toBe(AGENT_PERMISSIONS_PAGE);
    expect(large.rows).toBe(AGENT_PERMISSIONS_PAGE);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 3, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });

  test("the approvals for stella's own tools do not list it", async () => {
    await stored();
    const grants = await loadChatToolGrants({
      ...member(),
      chatThreadId: createSafeId<"chatThread">(),
      safeDb: safeDbOf(member()),
    });
    expect(grants.unwrap()).toEqual([]);
  });
});
