import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CZ_INSOLVENCY_SOURCE,
  EntityCheckInputError,
} from "@stll/business-registries/entity-checks";
import type {
  EntityCheckResult,
  runEntityCheck,
} from "@stll/business-registries/entity-checks";
import { rejectionOf } from "@stll/property-testing/rejection";

import { COUNTERPARTY_CHECK_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toSafeId } from "@/api/lib/branded-types";
import type {
  runSanctionsCheck,
  SanctionsCheckResult,
} from "@/api/lib/business-registries/sanctions-check";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";

import { createCounterpartyCheckTools } from "./counterparty-check-tools.js";

const executeWith = (
  runCheck: typeof runEntityCheck,
  runSanctions?: typeof runSanctionsCheck,
) => {
  const tool = createCounterpartyCheckTools({
    scopedDb: async () => panic("This test must not reach the database"),
    organizationId: toSafeId<"organization">("org_1"),
    runCheck,
    runSanctions,
  })[COUNTERPARTY_CHECK_TOOL_NAME];
  const execute = tool.execute ?? panic("Expected an executable tool");
  return async (input: Parameters<typeof execute>[0]) =>
    await execute(input, { emitCustomEvent: () => undefined });
};

const UNAVAILABLE = {
  status: "unavailable",
  kind: "cz-insolvency",
  source: CZ_INSOLVENCY_SOURCE,
  subject: { type: "company-id", value: "89644255" },
  checkedAt: "2026-09-26T14:00:00Z",
  reason: "timeout",
  detail: null,
} as const satisfies EntityCheckResult;

describe("counterparty_check chat tool", () => {
  test("returns an unavailable source as a result the model reads, not a failure", async () => {
    const execute = executeWith(async () => Result.ok(UNAVAILABLE));
    const result = await execute({
      check: "cz-insolvency",
      subject: { type: "company-id", company_id: "89644255" },
    });
    expect(result).toEqual(UNAVAILABLE);
  });

  test("passes a person subject through to the check", async () => {
    let received: Parameters<typeof runEntityCheck>[0] | undefined;
    const execute = executeWith(async (options) => {
      received = options;
      return Result.ok(UNAVAILABLE);
    });
    await execute({
      check: "cz-insolvency",
      subject: {
        type: "person",
        first_name: "Jan",
        last_name: "Novák",
        birth_date: "1980-03-15",
      },
    });
    expect(received?.observer).toMatchObject({
      onRequest: expect.any(Function),
      onError: expect.any(Function),
    });
    expect(received?.subject).toEqual({
      type: "person",
      firstName: "Jan",
      lastName: "Novák",
      birthDate: "1980-03-15",
    });
  });

  test("asks the model to correct a subject the check rejects", async () => {
    const execute = executeWith(async () =>
      Result.err(
        new EntityCheckInputError({
          message: "Company ID must be a valid Czech IČO (8 digits)",
          input: "value",
          reason: "unrecognized",
        }),
      ),
    );
    const failure = await rejectionOf(
      execute({
        check: "cz-insolvency",
        subject: { type: "company-id", company_id: "26863155" },
      }),
    );
    expect(ChatToolError.is(failure) && failure.kind).toBe("invalid-input");
  });

  test("returns the sanctions lists that could not answer as a result, not a failure", async () => {
    const unavailable: SanctionsCheckResult = {
      kind: "sanctions",
      status: "unavailable",
      subject: { type: "company-id", value: "99300516", country: "CZ" },
      checkedAt: "2026-09-29T08:00:00.000Z",
      cutoff: 0.8,
      lists: [
        {
          source: "eu",
          issuer: "EU",
          classification: "binding",
          status: "unavailable",
          reason: "registry-unavailable",
          editionId: null,
          publishedAt: null,
          verifiedAt: null,
          pendingUpdate: null,
          totalMatches: 0,
          truncated: false,
          possibleMatches: [],
        },
      ],
    };
    let received: Parameters<typeof runSanctionsCheck>[0] | undefined;
    const execute = executeWith(
      async () => panic("The register must not be asked"),
      async (options) => {
        received = options;
        return Result.ok(unavailable);
      },
    );
    const result = await execute({
      check: "sanctions",
      subject: {
        type: "person",
        first_name: "Ivan",
        last_name: "Sidorov",
        date_of_birth: { precision: "year", year: 1960 },
        nationality_codes: ["RU"],
      },
    });
    expect(received?.dependencies.observer).toMatchObject({
      onRequest: expect.any(Function),
      onError: expect.any(Function),
    });
    expect(result).toEqual(unavailable);
    expect(received?.subject).toEqual({
      type: "person",
      firstName: "Ivan",
      lastName: "Sidorov",
      dateOfBirth: { precision: "year", year: 1960 },
      nationalityCodes: ["RU"],
    });
  });

  // Mirrors the check_counterparty MCP test of the same name: both surfaces
  // read the call through the same boundary.
  test("reads country and nationality spellings and a partial birth date", async () => {
    const subjects: unknown[] = [];
    const execute = executeWith(
      async () => panic("The register must not be asked"),
      async (options) => {
        subjects.push(options.subject);
        return panic("Stop after reading the subject");
      },
    );
    const call = async (subject: Record<string, unknown>) =>
      await execute({ check: "sanctions", subject }).catch(
        (error: unknown) => error,
      );
    await call({
      type: "person",
      first_name: "Ivan",
      last_name: "Sidorov",
      date_of_birth: { precision: "year", year: 1960 },
      nationality_codes: ["ru", "Slovakia"],
    });
    await call({
      type: "company-id",
      company_id: "98901923",
      country: "Slovakia",
    });
    await call({ type: "company-id", company_id: "98901923", country: "sk" });
    await call({ type: "company-id", company_id: "99300516" });
    expect(subjects).toEqual([
      {
        type: "person",
        firstName: "Ivan",
        lastName: "Sidorov",
        dateOfBirth: { precision: "year", year: 1960 },
        nationalityCodes: ["RU", "SK"],
      },
      { type: "company-id", value: "98901923", country: "SK" },
      { type: "company-id", value: "98901923", country: "SK" },
      { type: "company-id", value: "99300516", country: "CZ" },
    ]);
  });

  test("reads a null optional field as absent, as the MCP tool does", async () => {
    let received: Parameters<typeof runSanctionsCheck>[0] | undefined;
    const execute = executeWith(
      async () => panic("The register must not be asked"),
      async (options) => {
        received = options;
        return panic("Stop after reading the subject");
      },
    );
    const outcome = await Result.tryPromise(
      async () =>
        await execute({
          check: "sanctions",
          subject: {
            type: "person",
            first_name: "Ivan",
            last_name: "Sidorov",
            birth_date: null,
            date_of_birth: null,
            nationality_codes: null,
          },
        }),
    );
    // The stub stops the check once it has read the subject.
    expect(Result.isError(outcome)).toBe(true);
    expect(received?.subject).toEqual({
      type: "person",
      firstName: "Ivan",
      lastName: "Sidorov",
      dateOfBirth: null,
      nationalityCodes: [],
    });
  });

  test("names a country it cannot read and asks for a fix", async () => {
    const execute = executeWith(async () => panic("Nothing may be checked"));
    const failure = await rejectionOf(
      execute({
        check: "sanctions",
        subject: { type: "company-id", company_id: "99300516", country: "PL" },
      }),
    );
    expect(ChatToolError.is(failure) && failure.kind).toBe("invalid-input");
  });

  test("passes the check's own next step to the model with a refusal", async () => {
    const execute = executeWith(async () => panic("Nothing may be checked"));
    const failure = await rejectionOf(
      execute({
        check: "sanctions",
        subject: { type: "tax-id", tax_id: "CZ89644255" },
      }),
    );
    expect(ChatToolError.is(failure) && failure.message).toContain(
      "company-id",
    );
  });
});
