import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { LIMITS } from "@/api/lib/limits";
import { withLogExportTurn } from "@/api/lib/log-export/turn";
import { createRedisClient } from "@/api/lib/redis-client";

const runValkeyTests =
  process.env["STELLA_RUN_VALKEY_TESTS"] === "true" &&
  process.env["REDIS_URL"] !== undefined;

const person = (name: string) => toSafeId<"user">(`log_export_${name}`);

describe.skipIf(!runValkeyTests)("the turn of a log export (valkey)", () => {
  test("one per person, a few per organization, and each is given back", async () => {
    const client = createRedisClient({ storeClass: "cache" });
    await client.connect();
    try {
      const organizationId = toSafeId<"organization">(
        `log_export_${Bun.randomUUIDv7()}`,
      );
      const redis = {
        send: async (
          ...call: Parameters<typeof client.send>
        ): Promise<unknown> => await client.send(...call),
      };
      const start = (name: string) => {
        const begun = Promise.withResolvers<undefined>();
        const finish = Promise.withResolvers<undefined>();
        const outcome = withLogExportTurn({
          organizationId,
          userId: person(name),
          redis,
          run: async () => {
            begun.resolve(undefined);
            await finish.promise;
            return name;
          },
        });
        return { begun: begun.promise, finish: finish.resolve, outcome };
      };
      const expectRefused = async (name: string) => {
        const outcome = await start(name).outcome;
        if (Result.isOk(outcome) || !ActionAdmissionError.is(outcome.error)) {
          return panic("Expected a refusal");
        }
        expect(outcome.error.reason).toBe("busy");
        expect(outcome.error.retryAfterMs).toBeGreaterThan(0);
      };

      const names = Array.from(
        { length: LIMITS.logExportsPerOrganization },
        (_, index) => String(index),
      );
      const first = start("0");
      await first.begun;
      await expectRefused("0");

      const others = names.slice(1).map(start);
      await Promise.all(others.map(async ({ begun }) => await begun));
      await expectRefused("one too many");

      first.finish(undefined);
      expect(await first.outcome).toEqual(Result.ok("0"));
      const again = start("0");
      await again.begun;

      for (const running of [again, ...others]) {
        running.finish(undefined);
      }
      expect(
        await Promise.all(
          [again, ...others].map(async ({ outcome }) => await outcome),
        ),
      ).toEqual(names.map((name) => Result.ok(name)));
    } finally {
      client.close();
    }
  });
});
