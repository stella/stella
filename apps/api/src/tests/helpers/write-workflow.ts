import { panic } from "better-result";
import { test } from "bun:test";
import { deepStrictEqual, notDeepStrictEqual, ok } from "node:assert";

type Subject<Input> = { handler: (input: Input) => unknown };
type Scenario<Input> = {
  read: () => Promise<unknown>;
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
  await setup(async ({ read, refused, refusal, retry, success, after }) => {
    started++;
    const before = structuredClone(await read());
    ok(
      Number.isInteger(refusal.code) &&
        refusal.code >= 400 &&
        refusal.code < 600,
    );
    notDeepStrictEqual(before, after, "retry must change observable state");
    ok(
      typeof success !== "object" ||
        success === null ||
        !("code" in success) ||
        typeof success.code !== "number" ||
        success.code < 400,
      "retry must succeed",
    );
    deepStrictEqual(await run(refused), refusal, "unexpected refusal");
    deepStrictEqual(await read(), before, "refusal changed saved state");
    deepStrictEqual(await run(retry), success);
    deepStrictEqual(
      await read(),
      after,
      "retry did not persist the expected state",
    );
    completed++;
  });
  ok(
    started === 1 && completed === 1,
    "await exactly one complete refusal and recovery",
  );
};

export const testWriteWorkflow = <Input>(
  subject: Subject<Input>,
  title: string,
  setup: Setup<Input>,
) => test(title, () => verifyWrite(subject, setup));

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
  testWriteWorkflow(subject, title, (verify) => setup(verify, databaseUrl));
};
