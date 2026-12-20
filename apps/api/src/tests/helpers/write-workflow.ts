import { panic } from "better-result";
import { test } from "bun:test";
import { deepStrictEqual, notDeepStrictEqual, ok } from "node:assert";

import { isUuid } from "@stll/uuid-codec";

import { unwrapStatus } from "@/api/http/status";

type Subject<Input> = { handler: (input: Input) => unknown };
type Scenario<Input> = {
  read: () => Promise<unknown>;
  before: unknown;
  refused: Input;
  refusal: { code: number; response: unknown };
  retry: Input;
} & (
  | { success: unknown; after: unknown; created?: never; seededIds?: never }
  | {
      created: (id: string) => unknown;
      seededIds: readonly string[];
      success?: never;
      after?: never;
    }
);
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
    async ({
      read,
      before,
      refused,
      refusal,
      retry,
      success,
      after,
      created,
      seededIds,
    }) => {
      started++;
      // Snapshot the creation oracle with a probe ID before the handler can
      // mutate its inputs. Only the server-generated ID may vary on retry.
      const probe = "<generated-id>";
      // A handler can mutate a fixture by reference. Freeze the expected
      // projections before either invocation can change the oracle.
      const expected = structuredClone({
        before,
        seededIds: new Set(seededIds),
        refusal,
        success: unwrapStatus(success),
        after: created ? created(probe) : after,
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
      const result = unwrapStatus(await run(retry));
      if (created) {
        const { value } = result;
        ok(value !== null && typeof value === "object" && "id" in value);
        const { id } = value;
        ok(typeof id === "string" && isUuid(id), "expected a generated UUID");
        ok(
          result.code === undefined ||
            (result.code >= 200 && result.code < 300),
          "creation must succeed",
        );
        deepStrictEqual(value, { id });
        ok(!expected.seededIds.has(id), "creation reused a seeded ID");
        deepStrictEqual(
          created(probe),
          expected.after,
          "creation oracle changed",
        );
        const saved = created(id);
        notDeepStrictEqual(
          saved,
          expected.after,
          "expected state must include the returned ID",
        );
        notDeepStrictEqual(
          saved,
          expected.before,
          "creation must change observable state",
        );
        expected.after = structuredClone(saved);
      } else {
        deepStrictEqual(result, expected.success);
      }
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
