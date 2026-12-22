import { describe, expect, test } from "bun:test";

import { contacts } from "@/api/db/schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import deleteContactById from "./delete";

type DeleteContactCtx = Parameters<typeof deleteContactById.handler>[0];

const createContext = ({
  contactId,
  safeDb,
  scopedDb,
}: {
  contactId: string;
  safeDb: DeleteContactCtx["safeDb"];
  scopedDb: DeleteContactCtx["scopedDb"];
}): DeleteContactCtx =>
  asTestRaw<DeleteContactCtx>({
    params: { contactId },
    request: new Request(`https://example.test/v1/contacts/${contactId}`, {
      method: "DELETE",
    }),
    route: "/v1/contacts/:contactId" satisfies ApiRoutePath,
    safeDb,
    scopedDb,
    memberRole: sessionMemberRole("owner"),
    session: {
      activeOrganizationId: toSafeId<"organization">("org_test123"),
    },
    user: { id: toSafeId<"user">("user_test123") },
    getOrgAISettings: createTestOrgAISettingsGetter(),
  });

describe("deleteContactById", () => {
  test("blocks deleting a contact assigned as a matter client", async () => {
    let deleteCalled = false;
    const { getCallCount, safeDb, scopedDb } = createScopedDbMock({
      execute: async () => [{ key1: 1, key2: 2 }],
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => [{ id: "contact_test123" }],
            }),
          }),
        }),
      }),
      $count: async () => 2,
      delete: () => ({
        where: async () => {
          deleteCalled = true;
          return [];
        },
      }),
    });

    const result = await deleteContactById.handler(
      createContext({
        contactId: Bun.randomUUIDv7(),
        safeDb,
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 409,
      response: {
        message: "Reassign or delete 2 matters before deleting this contact",
      },
    });
    expect(getCallCount()).toBe(1);
    expect(deleteCalled).toBe(false);
  });

  test("blocks deleting a contact assigned to a non-active matter", async () => {
    let deleteCalled = false;
    let updateCalled = false;
    const { getCallCount, safeDb, scopedDb } = createScopedDbMock({
      execute: async () => [{ key1: 1, key2: 2 }],
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => [{ id: "contact_test123" }],
            }),
          }),
        }),
      }),
      $count: async () => 1,
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              updateCalled = true;
              return [{ id: "workspace_archived123" }];
            },
          }),
        }),
      }),
      delete: () => ({
        where: async () => {
          deleteCalled = true;
          return [];
        },
      }),
    });

    const result = await deleteContactById.handler(
      createContext({
        contactId: Bun.randomUUIDv7(),
        safeDb,
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 409,
      response: {
        message: "Reassign or delete 1 matter before deleting this contact",
      },
    });
    expect(getCallCount()).toBe(1);
    expect(updateCalled).toBe(false);
    expect(deleteCalled).toBe(false);
  });

  test.each(["lock", "delete"])(
    "declines without auditing when the %s returns no contact",
    async (step) => {
      const contactId = Bun.randomUUIDv7();
      let audited = false;
      let attempted = false;
      const { getCallCount, safeDb, scopedDb } = createScopedDbMock({
        execute: async () => [{ key1: 1, key2: 2 }],
        select: () => ({
          from: (table: unknown) => ({
            where: () =>
              table === contacts
                ? {
                    for: () => ({
                      limit: async () =>
                        step === "lock" ? [] : [{ id: contactId }],
                    }),
                  }
                : [],
          }),
        }),
        $count: async () => 0,
        delete: () => ({
          where: () => ({
            returning: async () => {
              attempted = true;
              return [];
            },
          }),
        }),
      });
      const result = await deleteContactById.handler({
        ...createContext({ contactId, safeDb, scopedDb }),
        recordAuditEvent: auditRecorderDouble(() => {
          audited = true;
        }),
      });

      if (step === "lock") {
        expect(result).toEqual({
          code: 404,
          response: { message: "Contact not found" },
        });
      } else {
        expect(result).toMatchObject({ code: 500 });
      }
      expect(getCallCount()).toBe(1);
      expect(attempted).toBe(step === "delete");
      expect(audited).toBe(false);
    },
  );
});
