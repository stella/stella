import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_LOCAL_RUN_LIMIT_METADATA_KEY } from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_PROTOCOL,
  DESKTOP_RUNNER_TIMING,
  type DesktopRunnerHarnessReport,
  type DesktopRunnerServerMessage,
  desktopRunnerServerMessageSchema,
  parseDesktopRunnerFrame,
} from "@stll/api-contract/desktop-runner";

import {
  desktopRunnerCommands,
  desktopRunnerRuns,
  desktopRunners,
} from "@/api/db/schema";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import { maskRunMessage } from "@/api/lib/desktop-runner/run-output-mask";
import {
  type DesktopRunnerDb,
  persistRunMessage,
  recordRunAccepted,
  type RunOwner,
} from "@/api/lib/desktop-runner/store";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A member's computer that takes completions, over the real runner store: it
 * reads its queued `run.start` as the wire schema reads it and answers in the
 * runner protocol's own frames. No agent program runs.
 */

/** Where the computer's rows live, and the time they are written at. */
type ComputerStore = { db: TestDatabase; now: () => number };

export const COMPUTER_HARNESS_VERSION = "2.1.333";
const DAY_MS = 86_400_000;

/** How the fake computer answers the completions it takes. */
export type ComputerBehaviour =
  | {
      type: "answer";
      text: string;
      /** Runs once the computer has taken the run, before its answer. */
      beforeAnswer?: () => Promise<void>;
    }
  | {
      type: "finish";
      outcome: "limit_reached" | "needs_login" | "failed";
      resetsAt?: string;
    };

const READY_HARNESS: DesktopRunnerHarnessReport = {
  id: "claude-code",
  state: "ready",
  version: COMPUTER_HARNESS_VERSION,
  capabilities: ["completion"],
  approvalModes: ["ask"],
  models: [
    { id: "sonnet", label: "Sonnet", isDefault: true, reasoningEfforts: [] },
  ],
};

/** A member's computer: connected, with Claude Code taking completions. */
export const connectCompletionComputer = async (
  { db, now }: ComputerStore,
  { organizationId, userId }: RunOwner,
  harness: DesktopRunnerHarnessReport = READY_HARNESS,
) => {
  const desktopId = Bun.randomUUIDv7();
  const binding = {
    userId,
    organizationId,
    desktopId,
    deviceJkt: `jkt-${desktopId}`,
    keyId: `key-${desktopId}`,
  };
  await db.insert(desktopRunners).values({
    ...binding,
    connection: "connected",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-proof",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [harness],
    connectedAt: new Date(now()),
    lastSeenAt: new Date(now()),
  });
  return binding;
};

/**
 * The computer goes away, as a closed socket leaves it: not connected, and
 * last seen before the next case's computer, which a member's computers are
 * read newest first by.
 */
export const disconnectCompletionComputer = async (
  { db, now }: ComputerStore,
  desktopId: string,
) => {
  await db
    .update(desktopRunners)
    .set({
      connection: "disconnected",
      lastSeenAt: new Date(now() - DAY_MS),
    })
    .where(eq(desktopRunners.desktopId, desktopId));
};

/**
 * The doorbell the runner control rings when it queues a run for the
 * computer: the fake computer reads its queue once per ring, as a socket's
 * delivery would, never on a clock.
 */
export const createComputerBell = () => {
  let rung = Promise.withResolvers<undefined>();
  return {
    ring: () => {
      rung.resolve(undefined);
    },
    next: async () => {
      await rung.promise;
      rung = Promise.withResolvers<undefined>();
    },
  };
};
export type ComputerBell = ReturnType<typeof createComputerBell>;

/** The runner control over the computer's store, ringing `bell` for each run. */
export const createComputerControl = (
  { db, now }: ComputerStore,
  bell: ComputerBell,
) =>
  createDesktopRunnerControl({
    db: asTestRaw<DesktopRunnerDb>(db),
    now: () => new Date(now()),
    doorbell: {
      ring: bell.ring,
      listen: async () =>
        await Promise.resolve(async () => await Promise.resolve()),
    },
  });

/** A frame the computer sends, read the way the gateway reads it. */
const framed = (message: object) => {
  const frame = parseDesktopRunnerFrame(JSON.stringify(message));
  if (frame.type !== "message") {
    return panic(
      `the computer sent a frame the contract refuses: ${frame.type}`,
    );
  }
  return frame.message;
};

/** The error a harness at its limit reports, with the time it resets. */
const limitFrame = (runId: string, resetsAt: string) =>
  framed({
    type: "run.event",
    runId,
    seq: 1,
    chunk: {
      type: "RUN_ERROR",
      message: "The usage limit was reached",
      timestamp: 1,
      metadata: { [CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]: { resetsAt } },
    },
  });

type ServeCompletionsOptions = {
  binding: Awaited<ReturnType<typeof connectCompletionComputer>>;
  /** One behaviour for every run, or one per run in order (the last repeats). */
  behaviours: ComputerBehaviour | readonly ComputerBehaviour[];
  runBell: DesktopRunnerRunBell;
  bell: ComputerBell;
};

/**
 * Serve the computer's completions until `stop`: each queued `run.start`
 * is read as the wire schema reads it, accepted, and answered by
 * `behaviour`, through the store functions the gateway session uses.
 */
export const serveCompletions = (
  { db, now: readTime }: ComputerStore,
  { binding, behaviours, runBell, bell }: ServeCompletionsOptions,
) => {
  const store = asTestRaw<DesktopRunnerDb>(db);
  const received: DesktopRunnerServerMessage[] = [];
  const served = new Set<string>();
  const stopped = Promise.withResolvers<"stopped">();
  const serving = (async () => {
    for (;;) {
      const woke = await Promise.race([
        bell.next().then(() => "rung" as const),
        stopped.promise,
      ]);
      if (woke === "stopped") {
        return;
      }
      // db-await-in-loop: one read of the computer's queue per doorbell ring
      const commands = await db
        .select({
          runId: desktopRunnerCommands.runId,
          payload: desktopRunnerCommands.payload,
        })
        .from(desktopRunnerCommands)
        .innerJoin(
          desktopRunnerRuns,
          eq(desktopRunnerRuns.runId, desktopRunnerCommands.runId),
        )
        .where(
          and(
            eq(desktopRunnerRuns.desktopId, binding.desktopId),
            // Only a new assignment needs its payload. Completed answers
            // accumulate throughout a batch on this computer.
            eq(desktopRunnerRuns.state, "assigned"),
            eq(desktopRunnerCommands.kind, "run.start"),
          ),
        );
      for (const { runId, payload } of commands) {
        if (served.has(runId)) {
          continue;
        }
        served.add(runId);
        received.push(v.parse(desktopRunnerServerMessageSchema, payload));
        const sequence = ([] as readonly ComputerBehaviour[]).concat(
          behaviours,
        );
        const behaviour =
          sequence[Math.min(served.size, sequence.length) - 1] ??
          panic("The computer was given no behaviour");
        const now = new Date(readTime());
        await recordRunAccepted(store, {
          binding,
          runId,
          now,
          leaseMs: DESKTOP_RUNNER_TIMING.leaseMs,
        });
        if (behaviour.type === "answer") {
          await behaviour.beforeAnswer?.();
        }
        const messages =
          behaviour.type === "answer"
            ? [
                framed({
                  type: "run.event",
                  runId,
                  seq: 1,
                  chunk: {
                    type: "TEXT_MESSAGE_CONTENT",
                    messageId: "answer",
                    delta: behaviour.text,
                    timestamp: 1,
                  },
                }),
                framed({
                  type: "run.finished",
                  runId,
                  seq: 2,
                  outcome: "completed",
                  harnessSessionId: null,
                }),
              ]
            : [
                ...(behaviour.resetsAt === undefined
                  ? []
                  : [limitFrame(runId, behaviour.resetsAt)]),
                framed({
                  type: "run.finished",
                  runId,
                  seq: behaviour.resetsAt === undefined ? 1 : 2,
                  outcome: behaviour.outcome,
                  harnessSessionId: null,
                }),
              ];
        for (const message of messages) {
          if (message.type === "run.event" || message.type === "run.finished") {
            await persistRunMessage(store, {
              binding,
              message: maskRunMessage(message),
              now,
              leaseMs: DESKTOP_RUNNER_TIMING.leaseMs,
              limits: DESKTOP_RUNNER_LIMITS,
            });
          }
        }
        runBell.ring(runId);
      }
    }
  })();
  return {
    received,
    stop: async () => {
      stopped.resolve("stopped");
      await serving;
    },
  };
};
