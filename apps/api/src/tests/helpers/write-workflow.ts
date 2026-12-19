import { panic } from "better-result";
import { test } from "bun:test";
import { deepStrictEqual, notDeepStrictEqual, ok } from "node:assert";

import { unwrapStatus } from "@/api/http/status";

type Subject<Input> = { handler: (input: Input) => unknown };
type Scenario<Input> = {
  read: () => Promise<unknown>;
  before: unknown;
  refused: Input;
  refusal: { code: number; response: unknown };
  retry: Input;
  success: unknown;
  after: unknown;
};
type Setup<Input> = (
  verify: (scenario: Scenario<Input>) => Promise<void>,
) => Promise<void>;

// Keep the oracle outside fixture code. A fixture owns setup and cleanup, but
// cannot substitute a successful response for an actual call to the handler.
export const verifyWrite = async <Input>(
  subject: Subject<Input>,
  setup: Setup<Input>,
) => {
  const run = subject.handler.bind(subject);
  let started = 0;
  let completed = 0;
  await setup(
    async ({ read, before, refused, refusal, retry, success, after }) => {
      started++;
      // A handler can mutate a fixture by reference. Freeze the expected
      // projections before either invocation can change the oracle.
      const expected = structuredClone({
        before,
        refusal,
        success: unwrapStatus(success),
        after,
      });
      // A missing target can make a no-op delete look successful when the
      // audit event alone changes. Check the seed through the same read path.
      deepStrictEqual(
        await read(),
        expected.before,
        "read did not match seeded state",
      );
      ok(
        Number.isInteger(refusal.code) &&
          refusal.code >= 400 &&
          refusal.code < 600,
      );
      notDeepStrictEqual(
        expected.before,
        expected.after,
        "retry must change observable state",
      );
      ok(
        (expected.success.code === undefined ||
          (expected.success.code >= 200 && expected.success.code < 300)) &&
          (typeof success !== "object" ||
            success === null ||
            !("code" in success) ||
            typeof success.code !== "number" ||
            success.code < 400),
        "retry must succeed",
      );
      deepStrictEqual(
        unwrapStatus(await run(refused)),
        { code: expected.refusal.code, value: expected.refusal.response },
        "unexpected refusal",
      );
      deepStrictEqual(
        await read(),
        expected.before,
        "refusal changed saved state",
      );
      deepStrictEqual(unwrapStatus(await run(retry)), expected.success);
      deepStrictEqual(
        await read(),
        expected.after,
        "retry did not persist the expected state",
      );
      completed++;
    },
  );
  ok(
    started === 1 && completed === 1,
    "await exactly one complete refusal and recovery",
  );
};

export const testWriteWorkflow = <Input>(
  subject: Subject<Input>,
  title: string,
  setup: Setup<Input>,
) => test(title, async () => await verifyWrite(subject, setup));

export const testPostgresWriteWorkflow = <Input>(
  subject: Subject<Input>,
  title: string,
  setup: (
    verify: Parameters<Setup<Input>>[0],
    databaseUrl: string,
  ) => Promise<void>,
  gate: "STELLA_RUN_POSTGRES_TESTS",
) => {
  if (process.env[gate] !== "true") {
    test.skip(title, () => panic("Postgres test requires the gated runner"));
    return;
  }
  const databaseUrl =
    process.env["DATABASE_URL"] || panic("Missing Postgres test database");
  testWriteWorkflow(
    subject,
    title,
    async (verify) => await setup(verify, databaseUrl),
  );
};
