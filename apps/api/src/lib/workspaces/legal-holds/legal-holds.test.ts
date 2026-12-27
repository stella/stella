import { Panic, UnhandledException } from "better-result";
import { expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";

import { createSafeId } from "@/api/lib/branded-types";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

import { LegalHoldActiveError, LegalHoldRecord } from "./errors";
import { holdTargetPredicate } from "./holds";
import type { HoldTarget } from "./holds";
import { legalHoldRefusal } from "./refusal";

const targets = () =>
  ({
    matter: { type: "matter", workspaceId: createSafeId<"workspace">() },
    matterDeletion: {
      type: "matterDeletion",
      workspaceId: createSafeId<"workspace">(),
    },
    entity: { type: "entity", entityId: createSafeId<"entity">() },
    entities: { type: "entities", entityIds: [createSafeId<"entity">()] },
    entityVersion: {
      type: "entityVersion",
      entityVersionId: createSafeId<"entityVersion">(),
    },
    file: { type: "file", fileId: createSafeId<"userFile">() },
    files: { type: "files", objectKeys: ["org/matter/file.pdf"] },
    contactIds: { type: "contactIds", ids: [createSafeId<"contact">()] },
    thread: { type: "thread", threadId: createSafeId<"chatThread">() },
    memory: { type: "memory", memoryId: createSafeId<"aiMemory">() },
    account: { type: "account", userId: mintAuthProviderId<"user">() },
    organization: { type: "organization" },
  }) as const satisfies Record<HoldTarget["type"], HoldTarget>;

test("every hold target uses parameterized SQL; empty collections never match", () => {
  const dialect = new PgDialect();
  for (const target of Object.values(targets())) {
    const query = dialect.sqlToQuery(holdTargetPredicate(target));
    if (target.type === "organization") {
      expect(query.sql).toBe("true");
    } else {
      expect(query.params.length).toBeGreaterThan(0);
      const { type, ...named } = target;
      const values = Object.values(named).flat();
      expect(values.length, type).toBeGreaterThan(0);
      for (const value of values) {
        expect(query.sql, type).not.toContain(value);
      }
    }
  }
  for (const target of [
    { type: "contactIds", ids: [] },
    { type: "entities", entityIds: [] },
    { type: "files", objectKeys: [] },
  ] as const) {
    expect(dialect.sqlToQuery(holdTargetPredicate(target)).sql).toBe("false");
  }
});

test("hold refusals retain the shared HTTP MCP and CLI conflict code", () => {
  const holdId = createSafeId<"legalHold">();
  const error = new LegalHoldActiveError({
    message: "An active legal hold prevents deletion.",
    code: LEGAL_HOLD_ACTIVE,
    holds: [
      new LegalHoldRecord({
        id: holdId,
        scope: "matter",
        workspaceId: createSafeId<"workspace">(),
        entityId: null,
        placedAt: new Date("2026-01-01T00:00:00Z"),
        placedBy: "placing-member",
        reason: "Preserve the supplier dispute record",
      }),
    ],
  });
  for (const wrapped of [
    error,
    new UnhandledException({ cause: error }),
    new Panic({ message: "request", cause: error }),
    new HandlerError({
      status: 500,
      message: "Storage deletion failed",
      cause: error,
    }),
  ]) {
    expect(resolveHandlerError(wrapped)).toEqual(
      expect.objectContaining({
        status: 409,
        code: LEGAL_HOLD_ACTIVE,
        cause: error,
        issues: [expect.objectContaining({ path: holdId, code: "matter" })],
      }),
    );
  }
  expect(legalHoldRefusal(error)).toMatchObject({
    status: 409,
    code: LEGAL_HOLD_ACTIVE,
    issues: [{ path: holdId, code: "matter" }],
  });
  expect(
    resolveHandlerError(new HandlerError({ status: 403, message: "Forbidden" }))
      ?.status,
  ).toBe(403);
});
