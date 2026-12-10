import { describe, expect, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";
import { rejectionOf } from "@stll/property-testing/rejection";

import { openPackStage } from "@/api/handlers/case-law/ingestion/pipeline/pack-stage";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import type { CorpusPackStageEntry } from "@/api/lib/legal-search/corpus-pack-batch";

const entry = (): CorpusPackStageEntry => ({
  decisionId: createSafeId<"caseLawDecision">(),
  jurisdiction: "CZ",
  payload: { text: "text", sections: null, ast: null },
});

const gate = () => {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

// The stage checks after the event loop's next turn, then flushes async.
const turns = async (): Promise<void> => {
  await nextMacrotask();
  await nextMacrotask();
  await nextMacrotask();
};

/** A stage whose flush records each pack and stages every member. */
const recordingStage = () => {
  const packs: SafeId<"caseLawDecision">[][] = [];
  const stage = openPackStage<string>({
    flush: async (entries) => {
      packs.push(entries.map(({ decisionId }) => decisionId));
      return new Map(
        entries.map(({ decisionId }) => [decisionId, `staged:${decisionId}`]),
      );
    },
  });
  return { packs, stage };
};

describe("openPackStage", () => {
  test("sends one pack once every running decision has parked", async () => {
    const { packs, stage } = recordingStage();
    const entries = [entry(), entry(), entry()];
    const gates = entries.map(() => gate());
    const results = entries.map(
      async (member, slot) =>
        await stage.run(slot, async () => {
          await gates[slot]?.opened;
          return await stage.stage(slot, member);
        }),
    );
    gates[0]?.open();
    gates[1]?.open();
    await turns();
    // The third decision is still before the stage and may yet join.
    expect(packs).toEqual([]);
    gates[2]?.open();
    expect(await Promise.all(results)).toEqual(
      entries.map(({ decisionId }) => `staged:${decisionId}`),
    );
    expect(packs).toEqual([entries.map(({ decisionId }) => decisionId)]);
  });

  test("a decision with nothing to stage does not hold the pack", async () => {
    const { packs, stage } = recordingStage();
    const member = entry();
    const nothing = gate();
    const passing = stage.run(1, async () => {
      await nothing.opened;
      return await stage.stage(1, null);
    });
    const staged = stage.run(0, async () => await stage.stage(0, member));
    await turns();
    expect(packs).toEqual([]);
    nothing.open();
    expect(await staged).toBe(`staged:${member.decisionId}`);
    expect(await passing).toBeNull();
    expect(packs).toEqual([[member.decisionId]]);
  });

  test("a decision that fails before the stage does not hold the pack", async () => {
    const { packs, stage } = recordingStage();
    const member = entry();
    const failing = gate();
    const failed = stage.run(1, async () => {
      await failing.opened;
      throw new Error("planning failed");
    });
    const staged = stage.run(0, async () => await stage.stage(0, member));
    await turns();
    expect(packs).toEqual([]);
    failing.open();
    expect(await rejectionOf(failed)).toEqual(new Error("planning failed"));
    expect(await staged).toBe(`staged:${member.decisionId}`);
    expect(packs).toEqual([[member.decisionId]]);
  });

  test("a decision started after the pack's first member parked does not hold it", async () => {
    const { packs, stage } = recordingStage();
    const member = entry();
    const staged = stage.run(0, async () => await stage.stage(0, member));
    // Started after the first member parked, and still before the stage.
    const late = gate();
    const lateMember = entry();
    const lateRun = stage.run(1, async () => {
      await late.opened;
      return await stage.stage(1, lateMember);
    });
    expect(await staged).toBe(`staged:${member.decisionId}`);
    expect(packs).toEqual([[member.decisionId]]);
    // It takes the next pack.
    late.open();
    expect(await lateRun).toBe(`staged:${lateMember.decisionId}`);
    expect(packs).toEqual([[member.decisionId], [lateMember.decisionId]]);
  });

  test("a flush that fails hands every parked decision null", async () => {
    const stage = openPackStage<string>({
      flush: async () => {
        throw new Error("transfer failed");
      },
    });
    const results = [entry(), entry()].map(
      async (member, slot) =>
        await stage.run(slot, async () => await stage.stage(slot, member)),
    );
    expect(await Promise.all(results)).toEqual([null, null]);
  });
});
