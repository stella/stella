import { SQL } from "bun";
import { describe, expect, it } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";

import { gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { SHADOW_SINKS } from "@/api/lib/observability/failure-shadow";

import {
  refreshFailure,
  SourceArrivalsRefreshBudgetError,
} from "./case-law-source-arrivals-refresh";

const canceled = (message: string) =>
  new DrizzleQueryError(
    "select 1",
    [],
    new SQL.PostgresError(message, {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57014",
      detail: "",
      hint: "",
      severity: "ERROR",
    }),
  );

const grade = (error: unknown) =>
  gradeFailure(readEvidence(error), SHADOW_SINKS.capture);

describe("refreshFailure", () => {
  it("grades the recount's own statement timeout as a spent budget", () => {
    const error = canceled("canceling statement due to statement timeout");
    // Read first, as a lock-wait check upstream would.
    expect(grade(error).grade).toBe("defect");
    const wrapped = refreshFailure(error);
    expect(SourceArrivalsRefreshBudgetError.is(wrapped)).toBe(true);
    expect(grade(wrapped)).toMatchObject({
      grade: "transient",
      reason: "pg_statement_budget_exhausted",
    });
  });

  it("leaves a cancel by request and other failures as they were", () => {
    const byRequest = canceled("canceling statement due to user request");
    expect(refreshFailure(byRequest)).toBe(byRequest);
    expect(grade(byRequest).grade).toBe("defect");

    const other = new Error("boom");
    expect(refreshFailure(other)).toBe(other);
  });
});
