import { afterAll, describe, expect, test } from "bun:test";

import { createSafeId } from "@/api/lib/branded-types";
import {
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import type { LogRecord } from "@/api/lib/observability/logger";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

import {
  createAccessObservations,
  observeMatterMiss,
} from "./access-observation";

const enabled = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
describe.skipIf(!enabled)("account observations", () => {
  const first = createAccessObservations();
  const second = createAccessObservations();
  afterAll(() => {
    first.close();
    second.close();
  });
  test("the operator log points to the review without identifying the membership or matters", async () => {
    const actor = {
      userId: mintAuthProviderId<"user">(),
      organizationId: mintAuthProviderId<"organization">(),
    };
    const matters = Array.from({ length: 6 }, () =>
      createSafeId<"workspace">(),
    );
    const logs: LogRecord[] = [];
    setLogSinkForTesting((record) => {
      if (record.message === "auth.matter_access_review") {
        logs.push(record);
      }
    });
    try {
      for (const workspaceId of matters) {
        await observeMatterMiss({ ...actor, workspaceId, surface: "http" });
      }
    } finally {
      resetLogSinkForTesting();
    }
    expect(logs).toHaveLength(1);
    const reference = logs.at(0)?.attributes?.["reference"];
    if (typeof reference !== "string") {
      expect.unreachable("Missing review reference");
    }
    for (const id of [actor.userId, actor.organizationId, ...matters]) {
      expect(JSON.stringify(logs)).not.toContain(id);
    }
    expect(await first.read(reference)).toMatchObject(actor);
  });
  test("replicas count different matters once across surfaces, scoped to the membership", async () => {
    const actor = {
      userId: mintAuthProviderId<"user">(),
      organizationId: mintAuthProviderId<"organization">(),
    };
    const now = 1_800_000_000_000;
    const miss = {
      ...actor,
      workspaceId: createSafeId<"workspace">(),
      surface: "http",
    } as const;
    for (let i = 0; i < 6; i++) {
      expect(await first.record(miss, now)).toEqual({ status: "quiet" });
    }
    for (let i = 0; i < 3; i++) {
      expect(
        await second.record(
          { ...miss, surface: "mcp", workspaceId: createSafeId<"workspace">() },
          now,
        ),
      ).toEqual({ status: "quiet" });
    }
    for (const other of [
      { organizationId: mintAuthProviderId<"organization">() },
      { userId: mintAuthProviderId<"user">() },
    ]) {
      expect(
        await first.record(
          { ...miss, ...other, workspaceId: createSafeId<"workspace">() },
          now,
        ),
      ).toEqual({ status: "quiet" });
    }
    const replies = await Promise.all(
      [first, second].map(
        async (replica) =>
          await replica.record(
            { ...miss, workspaceId: createSafeId<"workspace">() },
            now,
          ),
      ),
    );
    const alerts = replies.filter((reply) => reply.status === "review");
    expect(alerts).toHaveLength(1);
    const alert = alerts.at(0);
    if (!alert) {
      expect.unreachable("Expected one review");
    }
    expect(alert.reference).not.toContain(actor.userId);
    expect(await second.read(alert.reference)).toEqual({
      ...actor,
      surface: "http",
      observedAt: now,
      priorTo: new Date(now - 300_000),
    });
    expect(
      await first.record(
        { ...miss, workspaceId: createSafeId<"workspace">() },
        now,
      ),
    ).toEqual({ status: "quiet" });
  });
});
