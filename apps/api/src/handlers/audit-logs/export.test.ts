import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { walkAuditLogLines } from "./export";
import { auditLogCursor } from "./query";

describe("exportAuditLogs", () => {
  test("exports the standard chat change projection", async () => {
    const userId = toSafeId<"user">("user_test");
    let selectCount = 0;
    const { safeDb } = createScopedDbMock({
      select: () => {
        selectCount += 1;
        if (selectCount === 1) {
          return {
            from: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: async () => [
                    {
                      id: toSafeId<"auditLog">(
                        "00000000-0000-4000-8000-000000000001",
                      ),
                      createdAt: new Date("2026-07-16T12:00:00.000Z"),
                      createdAtCursor: "2026-07-16T12:00:00.000000Z",
                      userId,
                      action: AUDIT_ACTION.UPDATE,
                      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
                      resourceId: "thread_test",
                      changes: {
                        title: { old: "Earlier title", new: "Later title" },
                        chatModel: { old: "model_a", new: "model_b" },
                      },
                    },
                  ],
                }),
              }),
            }),
          };
        }
        return {
          from: () => ({
            innerJoin: () => ({
              where: async () => [
                { id: userId, name: "Test User", email: "test@example.com" },
              ],
            }),
          }),
        };
      },
    });
    const exported: string[] = [];

    const walked = await walkAuditLogLines({
      safeDb,
      organizationId: toSafeId<"organization">("organization_test"),
      userId,
      featureAccessSnapshot: undefined,
      filter: {},
      cursor: auditLogCursor.encode(
        "2026-07-16T13:00:00.000000Z",
        "00000000-0000-0000-0000-000000000000",
      ),
      onPage: async (lines) => {
        exported.push(...lines);
        return await Promise.resolve(Result.ok(undefined));
      },
      mayContinue: () => true,
    });

    expect(walked.unwrap()).toEqual({ rowCount: 1, nextCursor: null });
    expect(exported).toEqual([
      '2026-07-16T12:00:00.000Z,user_test,Test User,test@example.com,update,chat_thread,thread_test,"{""chatModel"":{""old"":""model_a"",""new"":""model_b""}}",visible',
    ]);
    expect(exported.join("\n")).not.toContain("Earlier title");
    expect(exported.join("\n")).not.toContain("Later title");
  });
});
