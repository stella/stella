import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import {
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import type { LogRecord } from "@/api/lib/observability/logger";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

import {
  createAccessObservations,
  observeMatterMiss,
} from "./access-observation";

const enabled = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
describe.skipIf(!enabled)("account observations", () => {
  let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
  // timeout: the shared PGlite schema is initialized on first use
  beforeAll(async () => {
    fixture = await getRlsFixture();
  }, 120_000);
  const first = createAccessObservations();
  const second = createAccessObservations();
  afterAll(async () => {
    first.close();
    second.close();
    await releaseRlsFixture();
  });
  test("the operator log points to the review without identifying the membership or matters", async () => {
    const { testDb, ids } = fixture;
    const actor = { userId: ids.userA1, organizationId: ids.orgA };
    const scopedDb = createScopedDb(
      testDb,
      [],
      actor.organizationId,
      actor.userId,
    );
    const matters = Array.from({ length: 6 }, () =>
      createSafeId<"workspace">(),
    );
    const logs: LogRecord[] = [];
    setLogSinkForTesting((record) => {
      if (
        record.message === "auth.matter_access_review" ||
        record.message === "auth.matter_access_priority_review"
      ) {
        logs.push(record);
      }
    });
    try {
      for (const [index, workspaceId] of matters.entries()) {
        await observeMatterMiss(
          { ...actor, workspaceId, surface: index === 2 ? "mcp" : "http" },
          scopedDb,
        );
        await observeMatterMiss(
          { ...actor, workspaceId, surface: "http" },
          scopedDb,
        );
        expect(logs).toHaveLength(Number(index >= 2) + Number(index >= 4));
      }
    } finally {
      resetLogSinkForTesting();
    }
    expect(logs.map((record) => record.message)).toEqual([
      "auth.matter_access_priority_review",
      "auth.matter_access_review",
    ]);
    expect(logs.at(0)?.attributes?.["surface"]).toBe("mcp");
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
    for (const status of ["quiet", "assess", "quiet"] as const) {
      const recorded = await second.record(
        { ...miss, surface: "mcp", workspaceId: createSafeId<"workspace">() },
        now,
      );
      expect(recorded.status).toBe(status);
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
