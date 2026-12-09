import { SQL } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  installRecordingLogger,
  type RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";

import { assertConfiguredBetterAuthOAuthPolicy } from "./assert-better-auth-oauth-policy";
import {
  BetterAuthOAuthPolicyCensusError,
  BetterAuthOAuthPolicySeedError,
  ensureBetterAuthOAuthPolicy,
} from "./better-auth-oauth-policy-census";

/** A failed statement as `rootDb` throws it: the server error, wrapped. */
const queryError = (errno: string, message: string) =>
  new DrizzleQueryError(
    "SELECT 1 FROM oauth_resource",
    [],
    new SQL.PostgresError(message, {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno,
      detail: "",
      hint: "",
      severity: "ERROR",
    }),
  );

const STATEMENT_TIMEOUT = () =>
  queryError("57014", "canceling statement due to statement timeout");

/** A census that fails with `error`. */
const failing =
  (error: unknown): (() => Promise<void>) =>
  async () => {
    throw error;
  };

let logs: RecordingLogger | null = null;
const events = () => (logs?.records ?? []).map(({ message }) => message);

afterEach(() => {
  logs?.restore();
  logs = null;
});

describe("the boot census of the OAuth policy", () => {
  test("boots and reports when the census runs out of its statement budget", async () => {
    logs = installRecordingLogger();
    expect(
      await assertConfiguredBetterAuthOAuthPolicy(failing(STATEMENT_TIMEOUT())),
    ).toBeUndefined();
    expect(events()).toEqual(["startup.oauth_policy_census_timed_out"]);
  });

  test("boots and reports a policy the census finds wrong", async () => {
    logs = installRecordingLogger();
    expect(
      await assertConfiguredBetterAuthOAuthPolicy(
        failing(
          new BetterAuthOAuthPolicyCensusError({
            failedChecks: [],
            message: "fixture policy gap",
          }),
        ),
      ),
    ).toBeUndefined();
    expect(events()).toEqual(["startup.oauth_policy_census_failed"]);
  });

  test.each([
    queryError("57014", "canceling statement due to user request"),
    queryError("42P01", 'relation "oauth_resource" does not exist'),
    new Error("connection refused"),
  ])("refuses boot when the census cannot run: %s", async (error) => {
    logs = installRecordingLogger();
    expect(
      await rejectionOf(assertConfiguredBetterAuthOAuthPolicy(failing(error))),
    ).toMatchObject({
      message: expect.stringContaining(
        "Better Auth OAuth policy census could not run",
      ),
    });
    expect(events()).toEqual([]);
  });

  // A seed that rolled back is not a census read, even when a timeout stopped
  // it: nothing seeds the policy later, so boot stops.
  test("refuses boot when the seed of a pristine database rolls back, a timeout included", async () => {
    logs = installRecordingLogger();
    expect(
      await rejectionOf(
        assertConfiguredBetterAuthOAuthPolicy(
          failing(
            new BetterAuthOAuthPolicySeedError({
              message: "Better Auth OAuth policy seed rolled back",
              cause: STATEMENT_TIMEOUT(),
            }),
          ),
        ),
      ),
    ).toMatchObject({
      message: expect.stringContaining("Better Auth OAuth policy seed failed"),
    });
    expect(events()).toEqual([]);
  });
});

describe("the seed transaction of a pristine auth database", () => {
  /** Answers each statement in turn: its rows, or the error it throws. */
  const scripted = (...answers: (unknown[] | Error)[]) => {
    const execute = async () => {
      const answer = answers.shift();
      if (answer === undefined) {
        throw new TypeError("Read past the scripted answers");
      }
      if (answer instanceof Error) {
        throw answer;
      }
      return await Promise.resolve(answer);
    };
    return {
      execute,
      transaction: async <T>(
        callback: (transaction: { execute: typeof execute }) => Promise<T>,
      ) => await callback({ execute }),
    };
  };
  const CENSUS_FAILS = [{ clientsLinked: true, resourcesCoverPolicy: false }];
  const CENSUS_PASSES = [{ clientsLinked: true, resourcesCoverPolicy: true }];
  const LOCKED: unknown[] = [];
  const PRISTINE = [{ isPristine: true }];
  const IN_USE = [{ isPristine: false }];
  const SEEDED: unknown[] = [];
  const RESOURCES = [
    {
      identifier: "https://fixture.invalid/mcp",
      name: "Fixture",
      allowedScopes: [],
    },
  ];

  test("passes a census verdict on a database in use through, so boot reports it", async () => {
    expect(
      await rejectionOf(
        ensureBetterAuthOAuthPolicy(
          scripted(CENSUS_FAILS, LOCKED, IN_USE, CENSUS_FAILS),
          RESOURCES,
        ),
      ),
    ).toBeInstanceOf(BetterAuthOAuthPolicyCensusError);
  });

  // The locked census on a database in use is a census read: running out of
  // its budget boots and reports, as the first read does.
  test("boots and reports when the locked census on a database in use runs out of its budget", async () => {
    logs = installRecordingLogger();
    const timeout = STATEMENT_TIMEOUT();
    const failure = await rejectionOf(
      ensureBetterAuthOAuthPolicy(
        scripted(CENSUS_FAILS, LOCKED, IN_USE, timeout),
        RESOURCES,
      ),
    );
    expect(failure).toBe(timeout);
    expect(
      await assertConfiguredBetterAuthOAuthPolicy(failing(failure)),
    ).toBeUndefined();
    expect(events()).toEqual(["startup.oauth_policy_census_timed_out"]);
  });

  test("seeds a pristine database", async () => {
    expect(
      await ensureBetterAuthOAuthPolicy(
        scripted(CENSUS_FAILS, LOCKED, PRISTINE, SEEDED, CENSUS_PASSES),
        RESOURCES,
      ),
    ).toBeUndefined();
  });

  test.each([
    {
      label: "its locks time out",
      script: [CENSUS_FAILS, STATEMENT_TIMEOUT()],
    },
    {
      label: "its insert times out",
      script: [CENSUS_FAILS, LOCKED, PRISTINE, STATEMENT_TIMEOUT()],
    },
    {
      label: "its census after seeding times out",
      script: [CENSUS_FAILS, LOCKED, PRISTINE, SEEDED, STATEMENT_TIMEOUT()],
    },
    {
      label: "the policy it seeded fails its census",
      script: [CENSUS_FAILS, LOCKED, PRISTINE, SEEDED, CENSUS_FAILS],
    },
  ])("reports a seed that rolled back when $label", async ({ script }) => {
    const failure = await rejectionOf(
      ensureBetterAuthOAuthPolicy(scripted(...script), RESOURCES),
    );
    expect(failure).toBeInstanceOf(BetterAuthOAuthPolicySeedError);
    expect(
      await rejectionOf(
        assertConfiguredBetterAuthOAuthPolicy(failing(failure)),
      ),
    ).toMatchObject({
      message: expect.stringContaining("Better Auth OAuth policy seed failed"),
    });
  });
});
