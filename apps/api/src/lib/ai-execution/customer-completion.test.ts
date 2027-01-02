import { panic, Result } from "better-result";
import { describe, expect, jest, test } from "bun:test";
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { CHAT_LOCAL_RUN_LIMIT_METADATA_KEY } from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerHarnessReport } from "@stll/api-contract/desktop-runner";
import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred, useFakeTimers } from "@stll/test-kit";

import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  type ComputerAccess,
  refusalBeforeStart,
} from "@/api/lib/ai-execution/action-place";
import {
  CompletionCancelledError,
  createCompletionSession,
  type CustomerObjectDeps,
  type CustomerTextDeps,
  generateCustomerObject,
  generateCustomerText,
} from "@/api/lib/ai-execution/customer-completion";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  DesktopRunnerRunView,
  MemberRunner,
  RunOwner,
} from "@/api/lib/desktop-runner/store";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const USER = asTestRaw<SafeId<"user">>("user-1");
const ORG = asTestRaw<SafeId<"organization">>("org-1");

const ready = (
  id: "codex" | "claude-code",
  capabilities: readonly string[] = ["completion"],
): DesktopRunnerHarnessReport =>
  asTestRaw<DesktopRunnerHarnessReport>({
    id,
    state: "ready",
    version: "1.0.0",
    capabilities,
    approvalModes: ["ask"],
    models: [
      { id: `${id}-small`, label: "Small", reasoningEfforts: [] },
      {
        id: `${id}-default`,
        label: "Default",
        isDefault: true,
        reasoningEfforts: [],
      },
    ],
  });

const runner = (
  desktopId: string,
  harnesses: readonly DesktopRunnerHarnessReport[],
  connected = true,
): MemberRunner => ({
  desktopId,
  appVersion: "1.0.0",
  connected,
  lastSeenAt: new Date(0),
  harnesses,
  linkedFolders: [],
  approvedFolderIds: [],
});

type FakeRun = {
  view: DesktopRunnerRunView;
  messages: unknown[];
};

/** A computer that answers each completion as `answer` says, run by run. */
const fakeDeps = ({
  access = "allowed",
  cloud = { type: "usable" },
  seat = Result.ok(undefined),
  answers,
}: {
  access?: ComputerAccess;
  cloud?: ReturnType<CustomerTextDeps["readCloud"]>;
  /** Read only when the organization's settings are not. */
  seat?: Awaited<ReturnType<CustomerTextDeps["readSeat"]>>;
  answers: readonly (
    | { type: "text"; text: string }
    | {
        type: "finished";
        outcome: "limit_reached" | "failed" | "needs_login";
        resetsAt?: string;
      }
    | {
        type: "ended";
        view: Pick<
          DesktopRunnerRunView,
          "state" | "rejectReason" | "lostReason"
        >;
      }
    | { type: "silent"; state?: "assigned" | "waiting_for_computer" }
  )[];
}) => {
  const runs = new Map<string, FakeRun>();
  const started: { messages: unknown[]; outputSchema: unknown }[] = [];
  const cancelled: string[] = [];
  const cloudCalls: string[] = [];
  let clock = 0;
  const view = (
    runId: string,
    state: DesktopRunnerRunView["state"],
    outcome: DesktopRunnerRunView["outcome"],
  ): DesktopRunnerRunView => ({
    runId,
    desktopId: "desk-1",
    harness: "claude-code",
    harnessVersion: "1.0.0",
    state,
    outcome,
    rejectReason: null,
    harnessSessionId: null,
    ackSeq: 0,
    leaseExpiresAt: new Date(0),
    createdAt: new Date(0),
    deliveredAt: null,
    lostReason: null,
    acceptedAt: null,
  });
  const deps: CustomerTextDeps & CustomerObjectDeps = {
    control: {
      readMemberRunners: async () =>
        await Promise.resolve(
          Result.ok([runner("desk-1", [ready("claude-code")])]),
        ),
      countOpenCompletionRuns: async () => await Promise.resolve(Result.ok(0)),
      startCompletionRun: async (input) => {
        const index = started.length;
        started.push({
          messages: input.messages,
          outputSchema: input.outputSchema,
        });
        const runId = `run-${String(index + 1)}`;
        const answer = answers[index] ?? { type: "silent" };
        switch (answer.type) {
          case "text":
            runs.set(runId, {
              view: view(runId, "finished", "completed"),
              messages: [
                {
                  type: "run.event",
                  chunk: {
                    type: "TEXT_MESSAGE_CONTENT",
                    messageId: "m-1",
                    delta: answer.text.slice(0, 3),
                  },
                },
                {
                  type: "run.event",
                  chunk: {
                    type: "TEXT_MESSAGE_CONTENT",
                    messageId: "m-1",
                    delta: answer.text.slice(3),
                  },
                },
              ],
            });
            break;
          case "finished":
            runs.set(runId, {
              view: view(runId, "finished", answer.outcome),
              messages:
                answer.resetsAt === undefined
                  ? []
                  : [
                      {
                        type: "run.event",
                        chunk: {
                          type: "RUN_ERROR",
                          metadata: {
                            [CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]: {
                              resetsAt: answer.resetsAt,
                            },
                          },
                        },
                      },
                    ],
            });
            break;
          case "ended":
            runs.set(runId, {
              view: { ...view(runId, "lost", null), ...answer.view },
              messages: [],
            });
            break;
          case "silent":
            runs.set(runId, {
              view: view(runId, answer.state ?? "running", null),
              messages: [],
            });
            break;
          default:
            answer satisfies never;
        }
        return await Promise.resolve(Result.ok({ type: "assigned", runId }));
      },
      readRun: async ({ runId }) =>
        await Promise.resolve(Result.ok(runs.get(runId)?.view ?? null)),
      readEvents: async ({ runId }) =>
        await Promise.resolve(
          Result.ok({
            items: (runs.get(runId)?.messages ?? []).map((message, index) => ({
              seq: index + 1,
              message,
            })),
            nextAfterSeq: null,
          }),
        ),
      // A connected computer reports a cancelled run's end at once.
      cancelRun: async ({ runId }) => {
        cancelled.push(runId);
        const run = runs.get(runId);
        if (run !== undefined) {
          run.view = view(runId, "finished", "cancelled");
        }
        return await Promise.resolve(Result.ok({ type: "queued" }));
      },
    },
    runBell: {
      ring: () => undefined,
      listen: () => ({
        wait: async ({ timeoutMs }) => {
          clock += timeoutMs;
          await Promise.resolve();
        },
        close: () => undefined,
      }),
    },
    readAccess: async () => await Promise.resolve(access),
    readCloud: () => cloud,
    readSeat: async () => await Promise.resolve(seat),
    generateText: async () => {
      cloudCalls.push("text");
      return await Promise.resolve("cloud text");
    },
    generateObject: async () => {
      cloudCalls.push("object");
      return await Promise.resolve({ title: "cloud title" });
    },
    now: () => clock,
    answerMs: 5000,
    pollMs: 1000,
  };
  return { deps, started, cancelled, cloudCalls, clock: () => clock };
};

const textOptions = (
  signal = new AbortController().signal,
  userId: SafeId<"user"> | null = USER,
) =>
  asTestRaw<Parameters<typeof generateCustomerText>[0]>({
    admission: {
      userId,
      organizationId: ORG,
      actionKind: "time-entries.polish-narrative",
      signal,
    },
    messages: [{ role: "user", content: "Billed 2h drafting the lease." }],
    system: "Polish the narrative.",
    task: "short-text",
  });

const schema = v.strictObject({ title: v.string() });
const objectOptions = () =>
  asTestRaw<Parameters<typeof generateCustomerObject<typeof schema>>[0]>({
    ...textOptions(),
    outputSchema: schema,
  });

const noModel = {
  type: "no_model",
  refusal: new HandlerError({
    status: 403,
    code: AI_FAILURE_CODES.role_not_configured,
    message: "No cloud model",
  }),
} as const;

/** Lets everything the timers released run on. */
const released = async () => {
  for (let turn = 0; turn < 20; turn += 1) {
    // db-await-in-loop: yields to microtasks; there is no database here
    await Promise.resolve();
  }
};

describe("a customer completion on the member's computer", () => {
  test("answers with the run's final text and records where it ran", async () => {
    const { deps, cloudCalls } = fakeDeps({
      answers: [{ type: "text", text: "Drafted the lease (2 h)." }],
    });
    const result = await generateCustomerText(textOptions(), deps);
    expect(result).toEqual({
      text: "Drafted the lease (2 h).",
      execution: {
        target: "desktop",
        actionKind: "time-entries.polish-narrative",
        harness: "claude-code",
        model: "claude-code-default",
        desktopId: "desk-1",
        runId: "run-1",
      },
    });
    expect(cloudCalls).toEqual([]);
  });

  test.each([
    ["organization_off", "organization_disallows"],
    ["feature_off", "member_disallows"],
  ] as const)(
    "answers from the cloud at once when computers are %s",
    async (access, fallbackReason) => {
      const { deps, started, cloudCalls } = fakeDeps({
        access,
        answers: [{ type: "text", text: "never" }],
      });
      const result = await generateCustomerText(textOptions(), deps);
      expect(result.text).toBe("cloud text");
      expect(result.execution).toMatchObject({
        target: "cloud",
        fallbackReason,
      });
      expect(started).toEqual([]);
      expect(cloudCalls).toEqual(["text"]);
    },
  );

  test("falls back to the cloud when the harness reached its limit", async () => {
    const { deps } = fakeDeps({
      answers: [{ type: "finished", outcome: "limit_reached" }],
    });
    expect(
      (await generateCustomerText(textOptions(), deps)).execution,
    ).toMatchObject({ target: "cloud", fallbackReason: "harness_limited" });
  });

  test("cancels a run that does not answer in time and answers from the cloud", async () => {
    const { deps, cancelled } = fakeDeps({ answers: [{ type: "silent" }] });
    const result = await generateCustomerText(textOptions(), deps);
    expect(result.execution).toMatchObject({
      target: "cloud",
      fallbackReason: "desktop_refused",
    });
    expect(cancelled).toEqual(["run-1"]);
  });

  /** A computer that reports a cancelled run's end only after some reads. */
  const endingLate = (
    reads: number,
    cloud?: ReturnType<CustomerTextDeps["readCloud"]>,
  ) => {
    const fake = fakeDeps({
      ...(cloud === undefined ? {} : { cloud }),
      answers: [{ type: "silent" }],
    });
    const { cancelRun, readRun } = fake.deps.control;
    let left = 0;
    fake.deps.control.cancelRun = async (input) => {
      left = reads;
      return await cancelRun(input);
    };
    fake.deps.control.readRun = async (input) => {
      const read = await readRun(input);
      if (left > 0 && read.isOk() && read.value !== null) {
        left -= 1;
        return Result.ok({ ...read.value, state: "running", outcome: null });
      }
      return read;
    };
    return { ...fake, readsLeft: () => left };
  };

  test("the cloud is asked only once the cancelled run ended", async () => {
    const fake = endingLate(2);
    const leftWhenAsked: number[] = [];
    fake.deps.pollMs = 100;
    fake.deps.generateText = async () => {
      leftWhenAsked.push(fake.readsLeft());
      return await Promise.resolve("cloud text");
    };
    const result = await generateCustomerText(textOptions(), fake.deps);
    expect(result.text).toBe("cloud text");
    expect(leftWhenAsked).toEqual([0]);
  });

  describe.each([
    { behind: "a cloud model behind it", cloud: { type: "usable" } as const },
    { behind: "no cloud model", cloud: noModel },
  ])(
    "an answer that arrives while the run is stopped, with $behind",
    ({ cloud }) => {
      const LATE = {
        text: "Drafted the lease (2 h).",
        object: '{"title":"Lease"}',
      };
      /** A computer that ends its first run by itself as the cancel arrives. */
      const finishingLate = (
        answer: Parameters<typeof fakeDeps>[0]["answers"][number],
      ) => {
        const fake = fakeDeps({ cloud, answers: [answer] });
        const { control } = fake.deps;
        const { readRun } = control;
        let stopping = false;
        control.cancelRun = async () => {
          stopping = true;
          return await Promise.resolve(
            Result.ok({ type: "run_ended", state: "finished" }),
          );
        };
        control.readRun = async (input) => {
          const read = await readRun(input);
          return read.isOk() && read.value !== null && !stopping
            ? Result.ok({ ...read.value, state: "running", outcome: null })
            : read;
        };
        const session = createCompletionSession();
        return { ...fake, session, deps: { ...fake.deps, session } };
      };

      test("is the action's one answer, recorded once on the computer", async () => {
        const fake = finishingLate({ type: "text", text: LATE.text });
        const result = await generateCustomerText(textOptions(), fake.deps);
        expect(result.text).toBe(LATE.text);
        expect(fake.started).toHaveLength(1);
        expect(fake.cloudCalls).toEqual([]);
        expect(fake.session.executions()).toEqual([
          {
            target: "desktop",
            actionKind: "time-entries.polish-narrative",
            harness: "claude-code",
            model: "claude-code-default",
            desktopId: "desk-1",
            runId: "run-1",
          },
        ]);
      });

      test("a structured one too", async () => {
        const fake = finishingLate({ type: "text", text: LATE.object });
        const result = await generateCustomerObject(objectOptions(), fake.deps);
        expect(result.object).toEqual({ title: "Lease" });
        expect(fake.cloudCalls).toEqual([]);
        expect(fake.session.executions()).toHaveLength(1);
        expect(fake.session.ranOn()).toEqual({
          target: "desktop",
          harness: "claude-code",
        });
      });

      test("a limit reached meanwhile keeps its own reason", async () => {
        const resetsAt = "2026-01-02T03:04:05Z";
        const fake = finishingLate({
          type: "finished",
          outcome: "limit_reached",
          resetsAt,
        });
        const pending = generateCustomerText(textOptions(), fake.deps);
        if (cloud.type === "usable") {
          expect((await pending).execution).toMatchObject({
            target: "cloud",
            fallbackReason: "harness_limited",
          });
          return;
        }
        expect(await rejectionOf(pending)).toMatchObject({
          reason: { type: "limited", resetsAt },
        });
      });

      test("is dropped when the action itself was cancelled", async () => {
        const fake = finishingLate({ type: "text", text: LATE.text });
        const abort = new AbortController();
        fake.deps.runBell = {
          ring: () => undefined,
          listen: () => ({
            wait: async () => {
              abort.abort();
              await Promise.resolve();
            },
            close: () => undefined,
          }),
        };
        expect(
          await rejectionOf(
            generateCustomerText(textOptions(abort.signal), fake.deps),
          ),
        ).toBeInstanceOf(CompletionCancelledError);
        expect(fake.cloudCalls).toEqual([]);
        expect(fake.session.executions()).toEqual([]);
      });
    },
  );

  test.each(["while the run is awaited", "while the run is stopped"] as const)(
    "a store that hangs %s holds a cancelled action no longer than its stop",
    async (when) => {
      using _timers = useFakeTimers();
      const fake = fakeDeps({ cloud: noModel, answers: [{ type: "silent" }] });
      const { control } = fake.deps;
      const { readRun } = control;
      const abort = new AbortController();
      const hanging = deferred<undefined>();
      const never = deferred<never>();
      control.readRun = async (input) => {
        const awaited = when === "while the run is awaited";
        if (awaited || abort.signal.aborted) {
          hanging.resolve(undefined);
          return await never.promise;
        }
        return await readRun(input);
      };
      fake.deps.runBell = {
        ring: () => undefined,
        listen: () => ({
          wait: async () => {
            abort.abort();
            await Promise.resolve();
          },
          close: () => undefined,
        }),
      };
      const pending = rejectionOf(
        generateCustomerText(
          { ...textOptions(abort.signal), deadlineMs: 40_000 },
          fake.deps,
        ),
      );
      await hanging.promise;
      abort.abort();
      await released();
      // The stop's own bound, far from the 40 s the caller gave.
      jest.advanceTimersByTime(1000);
      expect(await pending).toBeInstanceOf(CompletionCancelledError);
    },
  );

  test("a cancel still on its way at the deadline is waited for before the cloud", async () => {
    using _timers = useFakeTimers();
    const fake = fakeDeps({ answers: [{ type: "silent" }] });
    const steps: string[] = [];
    const asked = deferred<undefined>();
    const stored = deferred<undefined>();
    const { cancelRun } = fake.deps.control;
    fake.deps.answerMs = 100;
    fake.deps.control.cancelRun = async (input) => {
      asked.resolve(undefined);
      await stored.promise;
      steps.push("cancelled");
      return await cancelRun(input);
    };
    fake.deps.generateText = async () => {
      steps.push("cloud");
      return await Promise.resolve("cloud text");
    };
    const pending = generateCustomerText(textOptions(), fake.deps);
    await asked.promise;
    // Past the run's own deadline, within what the cancel may take.
    jest.advanceTimersByTime(200);
    await released();
    stored.resolve(undefined);
    await pending;
    expect(steps).toEqual(["cancelled", "cloud"]);
  });

  test.each([
    // A caller's short deadline keeps most of the cloud's half for the cloud.
    [4000, 500],
    [60_000, 1000],
  ])(
    "a computer that never reports the end holds a %d ms action up by %d ms at most",
    async (deadlineMs, stopMs) => {
      const fake = endingLate(Infinity);
      const answerMs = Math.min(fake.deps.answerMs, deadlineMs / 2);
      let given: number | undefined;
      fake.deps.generateText = async (cloud) => {
        given = cloud.deadlineMs;
        return await Promise.resolve("cloud text");
      };
      await generateCustomerText({ ...textOptions(), deadlineMs }, fake.deps);
      expect(fake.clock()).toBe(answerMs + stopMs);
      expect(given).toBe(deadlineMs - answerMs - stopMs);
    },
  );

  test.each([
    [200, 25],
    [4000, 500],
    [60_000, 1000],
  ])(
    "without a cloud model it holds a %d ms action up by %d ms at most",
    async (deadlineMs, stopMs) => {
      const fake = endingLate(Infinity, noModel);
      expect(
        await rejectionOf(
          generateCustomerText({ ...textOptions(), deadlineMs }, fake.deps),
        ),
      ).toMatchObject({ reason: { type: "timed_out" } });
      expect(fake.clock()).toBe(deadlineMs + stopMs);
    },
  );

  test("does not start a run after the action is cancelled", async () => {
    const { deps, started, cancelled, cloudCalls } = fakeDeps({ answers: [] });
    const abort = new AbortController();
    abort.abort();
    expect(
      await rejectionOf(generateCustomerText(textOptions(abort.signal), deps)),
    ).toBeInstanceOf(CompletionCancelledError);
    expect(started).toEqual([]);
    expect(cancelled).toEqual([]);
    expect(cloudCalls).toEqual([]);
  });

  test("retries a store failure cancelling a run when the action is cancelled", async () => {
    const { deps, cancelled, cloudCalls } = fakeDeps({
      answers: [{ type: "silent" }],
    });
    const abort = new AbortController();
    const bell = deps.runBell;
    // The action is cancelled while it waits for the run's first ring.
    const runBell: typeof bell = {
      ...bell,
      listen: (runId: string) => {
        const listener = bell.listen(runId);
        return {
          ...listener,
          wait: async (options: Parameters<typeof listener.wait>[0]) => {
            abort.abort();
            await listener.wait(options);
          },
        };
      },
    };
    const cancelRun = deps.control.cancelRun;
    let attempts = 0;
    deps.control.cancelRun = async (input) => {
      attempts += 1;
      return attempts === 1
        ? Result.err(new DatabaseError({ message: "Store unavailable" }))
        : await cancelRun(input);
    };
    expect(
      await rejectionOf(
        generateCustomerText(textOptions(abort.signal), { ...deps, runBell }),
      ),
    ).toBeInstanceOf(CompletionCancelledError);
    expect(attempts).toBe(2);
    expect(cancelled).toEqual(["run-1"]);
    expect(cloudCalls).toEqual([]);
  });

  test("does not retry cancellation of an ended run", async () => {
    const { deps } = fakeDeps({ answers: [{ type: "silent" }] });
    let attempts = 0;
    deps.control.cancelRun = async () => {
      attempts += 1;
      return await Promise.resolve(
        Result.ok({ type: "run_ended", state: "finished" }),
      );
    };
    await generateCustomerText(textOptions(), deps);
    expect(attempts).toBe(1);
  });

  test("falls back to the cloud after a blank text answer", async () => {
    const { deps } = fakeDeps({ answers: [{ type: "text", text: "   " }] });
    expect(
      (await generateCustomerText(textOptions(), deps)).execution,
    ).toMatchObject({
      target: "cloud",
      fallbackReason: "invalid_result",
    });
  });

  test("uses half the original deadline at most and gives the rest to cloud", async () => {
    const { deps, cancelled } = fakeDeps({ answers: [{ type: "silent" }] });
    const now = deps.now;
    let selectionMs = 0;
    deps.readAccess = async () => {
      selectionMs = 300;
      return await Promise.resolve("allowed");
    };
    deps.now = () => now() + selectionMs;
    deps.generateText = async ({ deadlineMs }) => {
      expect(deps.now()).toBe(2000);
      expect(deadlineMs).toBe(2000);
      return await Promise.resolve("cloud text");
    };
    expect(
      (await generateCustomerText({ ...textOptions(), deadlineMs: 4000 }, deps))
        .text,
    ).toBe("cloud text");
    expect(cancelled).toEqual(["run-1"]);
  });

  test("skips the desktop when less than two seconds remain", async () => {
    const { deps, started, cloudCalls } = fakeDeps({ answers: [] });
    await generateCustomerText({ ...textOptions(), deadlineMs: 1999 }, deps);
    expect(started).toEqual([]);
    expect(cloudCalls).toEqual(["text"]);
  });

  test("reports a completion slot lost during desktop assignment as busy", async () => {
    const { deps } = fakeDeps({ answers: [] });
    deps.control.startCompletionRun = async () =>
      await Promise.resolve(Result.ok({ type: "completion_busy" }));
    expect(
      (await generateCustomerText(textOptions(), deps)).execution,
    ).toMatchObject({
      target: "cloud",
      fallbackReason: "desktop_busy",
    });
  });
});

describe("with no usable cloud model", () => {
  const cloud = noModel;

  /** What the action ends with, once nothing on the computer answered it. */
  const refusalOf = async (
    { deps }: ReturnType<typeof fakeDeps>,
    options: Parameters<typeof generateCustomerText>[0] = textOptions(),
  ): Promise<ActionUnavailableError> => {
    const error = await rejectionOf(generateCustomerText(options, deps));
    return error instanceof ActionUnavailableError
      ? error
      : panic("Expected a typed refusal", { error });
  };

  test("the computer answers, as with a cloud model behind it", async () => {
    const { deps, cloudCalls } = fakeDeps({
      cloud,
      answers: [{ type: "text", text: "Drafted the lease (2 h)." }],
    });
    const result = await generateCustomerText(textOptions(), deps);
    expect(result.text).toBe("Drafted the lease (2 h).");
    expect(result.execution.target).toBe("desktop");
    expect(cloudCalls).toEqual([]);
  });

  test("the computer has the caller's whole deadline", async () => {
    const fake = fakeDeps({ cloud, answers: [{ type: "silent" }] });
    const refusal = await refusalOf(fake, {
      ...textOptions(),
      deadlineMs: 9000,
    });
    // Past the 5 s a computer has with a cloud model behind it, and its half.
    expect(fake.clock()).toBe(9000);
    expect(refusal).toMatchObject({
      reason: { type: "timed_out" },
      code: AI_FAILURE_CODES.deadline_exceeded,
    });
    expect(fake.cancelled).toEqual(["run-1"]);
    expect(fake.cloudCalls).toEqual([]);
  });

  test("a caller without a deadline hears back within one HTTP request", async () => {
    const fake = fakeDeps({ cloud, answers: [{ type: "silent" }] });
    await refusalOf(fake);
    expect(fake.clock()).toBe(55_000);
  });

  test("a short deadline is not kept back for a cloud that cannot answer", async () => {
    const fake = fakeDeps({
      cloud,
      answers: [{ type: "text", text: "In time." }],
    });
    const result = await generateCustomerText(
      { ...textOptions(), deadlineMs: 1500 },
      fake.deps,
    );
    expect(result.text).toBe("In time.");
  });

  test("a computer gone when the run is bound ends the action, saying so", async () => {
    const fake = fakeDeps({ cloud, answers: [] });
    fake.deps.control.startCompletionRun = async () =>
      await Promise.resolve(Result.ok({ type: "no_computer" }));
    const refusal = await refusalOf(fake);
    expect(refusal).toMatchObject({
      reason: { type: "went_away" },
      status: 409,
      code: AI_FAILURE_CODES.local_runner_not_reached,
    });
    expect(refusal.message).toContain("Open stella desktop");
    expect(fake.cloudCalls).toEqual([]);
  });

  test.each([
    // A closed laptop reads as connected until its lease ends.
    [{ type: "silent", state: "assigned" }, "not_reached"],
    [{ type: "silent", state: "waiting_for_computer" }, "lost"],
    [
      {
        type: "ended",
        view: { state: "lost", rejectReason: null, lostReason: "not_reached" },
      },
      "not_reached",
    ],
    [
      {
        type: "ended",
        view: { state: "lost", rejectReason: null, lostReason: null },
      },
      "lost",
    ],
    [
      {
        type: "ended",
        view: {
          state: "lost",
          rejectReason: null,
          lostReason: "turned_off_by_member",
        },
      },
      "stopped_by_member",
    ],
    [
      {
        type: "ended",
        view: {
          state: "lost",
          rejectReason: null,
          lostReason: "computer_unlinked",
        },
      },
      "lost",
    ],
    [
      {
        type: "ended",
        view: {
          state: "lost",
          rejectReason: null,
          lostReason: "access_removed",
        },
      },
      "lost",
    ],
    [
      {
        type: "ended",
        view: {
          state: "rejected",
          rejectReason: "at_capacity",
          lostReason: null,
        },
      },
      "busy",
    ],
    [
      {
        type: "ended",
        view: {
          state: "rejected",
          rejectReason: "disk_full",
          lostReason: null,
        },
      },
      "disk_full",
    ],
    [{ type: "finished", outcome: "needs_login" }, "needs_login"],
    [{ type: "finished", outcome: "failed" }, "failed"],
    [{ type: "finished", outcome: "limit_reached" }, "limited"],
    [{ type: "text", text: "  " }, "invalid_answer"],
  ] as const)("a run that ends as %j says %s", async (answer, reason) => {
    const fake = fakeDeps({ cloud, answers: [answer] });
    const refusal = await refusalOf(fake, {
      ...textOptions(),
      deadlineMs: 4000,
    });
    expect(refusal.reason.type).toBe(reason);
    expect(refusal.code).not.toBe(AI_FAILURE_CODES.role_not_configured);
    expect(fake.cloudCalls).toEqual([]);
  });

  test("a reached limit carries the reset time the run reported", async () => {
    const resetsAt = "2099-01-01T00:00:00.000Z";
    const refusal = await refusalOf(
      fakeDeps({
        cloud,
        answers: [{ type: "finished", outcome: "limit_reached", resetsAt }],
      }),
    );
    expect(refusal.reason).toEqual({ type: "limited", resetsAt });
    expect(refusal.retryable).toBe(true);
    expect(refusal.retryAfterMs).toBeGreaterThan(0);
    expect(refusal.hint).toContain(resetsAt);
  });

  test("a request that asked whether anything can run it reads the computers once", async () => {
    const { deps: fake } = fakeDeps({
      cloud,
      answers: [{ type: "text", text: "Drafted the lease." }],
    });
    const reads: string[] = [];
    const deps = {
      ...fake,
      session: createCompletionSession(),
      readAccess: async () => {
        reads.push("access");
        return await Promise.resolve("allowed" as const);
      },
      control: {
        ...fake.control,
        readMemberRunners: async (options: { owner: RunOwner }) => {
          reads.push("runners");
          return await fake.control.readMemberRunners(options);
        },
        countOpenCompletionRuns: async (options: { owner: RunOwner }) => {
          reads.push("open");
          return await fake.control.countOpenCompletionRuns(options);
        },
      },
    };
    expect(
      await refusalBeforeStart(deps, {
        userId: USER,
        organizationId: ORG,
        actionKind: "time-entries.polish-narrative",
        orgAIConfig: null,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
        storedChat: null,
        dataClass: "customer",
        task: "short-text",
      }),
    ).toBeNull();
    const answered = await generateCustomerText(textOptions(), deps);
    expect(answered.execution.target).toBe("desktop");
    expect(reads).toEqual(["access", "runners", "open"]);
  });

  test.each([
    [{ type: "finished", outcome: "failed" }, { type: "failed" }],
    [
      {
        type: "ended",
        view: {
          state: "rejected",
          rejectReason: "disk_full",
          lostReason: null,
        },
      },
      { type: "disk_full" },
    ],
  ] as const)(
    "a request whose computer ends %j ends every later call the same way",
    async (answer, reason) => {
      const fake = fakeDeps({
        cloud,
        answers: [answer, { type: "text", text: "never asked" }],
      });
      const deps = { ...fake.deps, session: createCompletionSession() };
      const first = await refusalOf({ ...fake, deps });
      const second = await refusalOf({ ...fake, deps });
      expect([first.reason, second.reason]).toEqual([reason, reason]);
      expect(fake.started).toHaveLength(1);
    },
  );

  test("turning agents off mid-request stops the computer for later calls in the same session", async () => {
    const turnedOff = {
      type: "ended" as const,
      view: {
        state: "lost" as const,
        rejectReason: null,
        lostReason: "turned_off_by_member" as const,
      },
    };
    // Without a cloud model: call 2 gets the same reason without starting on the computer.
    const noCloud = fakeDeps({
      cloud,
      answers: [turnedOff, { type: "text", text: "never asked" }],
    });
    const noCloudDeps = { ...noCloud.deps, session: createCompletionSession() };
    const first = await refusalOf({ ...noCloud, deps: noCloudDeps });
    const second = await refusalOf({ ...noCloud, deps: noCloudDeps });
    expect([first.reason, second.reason]).toEqual([
      { type: "stopped_by_member" },
      { type: "stopped_by_member" },
    ]);
    expect(noCloud.started).toHaveLength(1);

    // With a cloud model: call 2 goes straight to cloud with member_disallows.
    const withCloud = fakeDeps({
      answers: [turnedOff, { type: "text", text: "never asked" }],
    });
    const withCloudDeps = {
      ...withCloud.deps,
      session: createCompletionSession(),
    };
    const firstCloud = await generateCustomerText(textOptions(), withCloudDeps);
    const secondCloud = await generateCustomerText(
      textOptions(),
      withCloudDeps,
    );
    expect([firstCloud.execution, secondCloud.execution]).toEqual([
      {
        actionKind: "time-entries.polish-narrative",
        target: "cloud",
        model: "short-text",
        fallbackReason: "member_disallows",
      },
      {
        actionKind: "time-entries.polish-narrative",
        target: "cloud",
        model: "short-text",
        fallbackReason: "member_disallows",
      },
    ]);
    expect(withCloud.started).toHaveLength(1);
  });

  test("an action no computer runs keeps the cloud's own refusal", async () => {
    const refusal = await refusalOf(
      fakeDeps({ cloud, answers: [] }),
      textOptions(undefined, null),
    );
    expect(refusal).toMatchObject({
      reason: { type: "no_acting_member" },
      status: 403,
      code: AI_FAILURE_CODES.role_not_configured,
      message: "No cloud model",
    });
  });

  test("a member barred from AI work is refused before any computer is read", async () => {
    const fake = fakeDeps({
      cloud: { type: "barred", refusal: cloud.refusal },
      answers: [{ type: "text", text: "never" }],
    });
    expect((await refusalOf(fake)).reason).toEqual({ type: "barred" });
    expect(fake.started).toEqual([]);
  });

  test("settings that cannot be read keep only the cloud away from an admitted member", async () => {
    const unreadable = { type: "unreadable", refusal: cloud.refusal } as const;
    const answered = fakeDeps({
      cloud: unreadable,
      answers: [{ type: "text", text: "Drafted the lease." }],
    });
    const result = await generateCustomerText(textOptions(), answered.deps);
    expect(result.execution.target).toBe("desktop");

    const silent = fakeDeps({
      cloud: unreadable,
      answers: [{ type: "finished", outcome: "failed" }],
    });
    expect((await refusalOf(silent)).reason).toEqual({ type: "failed" });

    const seatRefusal = new HandlerError({ status: 403, message: "No seat" });
    const unseated = fakeDeps({
      cloud: unreadable,
      seat: Result.err(seatRefusal),
      answers: [{ type: "text", text: "never" }],
    });
    expect(await refusalOf(unseated)).toMatchObject({
      reason: { type: "barred" },
      message: seatRefusal.message,
    });
    expect(unseated.started).toEqual([]);
    expect([
      ...answered.cloudCalls,
      ...silent.cloudCalls,
      ...unseated.cloudCalls,
    ]).toEqual([]);
  });

  test("a caller's own refusal keeps the cloud away, whatever the settings allow", async () => {
    const refused = {
      ...textOptions(),
      cloudRefusal: cloud.refusal,
    };
    const answered = fakeDeps({
      answers: [{ type: "text", text: "Drafted the lease." }],
    });
    const result = await generateCustomerText(refused, answered.deps);
    expect(result.execution.target).toBe("desktop");

    const silent = fakeDeps({
      answers: [{ type: "finished", outcome: "failed" }],
    });
    expect((await refusalOf(silent, refused)).reason).toEqual({
      type: "failed",
    });
    expect([...answered.cloudCalls, ...silent.cloudCalls]).toEqual([]);
  });

  test("a caller's own refusal admits no member the settings or the seat keep out", async () => {
    const refused = { ...textOptions(), cloudRefusal: cloud.refusal };
    const noSeat = new HandlerError({ status: 403, message: "No seat" });
    const answers = [{ type: "text", text: "never" }] as const;
    const kept = [
      fakeDeps({ cloud: { type: "barred", refusal: noSeat }, answers }),
      fakeDeps({
        cloud: { type: "unreadable", refusal: cloud.refusal },
        seat: Result.err(noSeat),
        answers,
      }),
    ];
    for (const fake of kept) {
      expect(await refusalOf(fake, refused)).toMatchObject({
        reason: { type: "barred" },
        message: noSeat.message,
      });
      expect(fake.started).toEqual([]);
      expect(fake.cloudCalls).toEqual([]);
    }

    const admitted = fakeDeps({
      cloud: { type: "unreadable", refusal: cloud.refusal },
      answers: [{ type: "text", text: "Drafted the lease." }],
    });
    const result = await generateCustomerText(refused, admitted.deps);
    expect(result.execution.target).toBe("desktop");
  });
});

describe("a structured customer completion", () => {
  test("passes the schema to the computer and repairs one invalid answer there", async () => {
    const { deps, started, cloudCalls } = fakeDeps({
      answers: [
        { type: "text", text: '{"name":"wrong"}' },
        { type: "text", text: '```json\n{"title":"Lease review"}\n```' },
      ],
    });
    const result = await generateCustomerObject(objectOptions(), deps);
    expect(result.object).toEqual({ title: "Lease review" });
    expect(result.execution).toMatchObject({
      target: "desktop",
      runId: "run-2",
    });
    expect(started[0]?.outputSchema).toMatchObject({
      type: "object",
      required: ["title"],
    });
    expect(started[1]?.messages).toHaveLength(3);
    expect(cloudCalls).toEqual([]);
  });

  test.each(["   ", "not json"])(
    "repairs a blank or malformed answer even when the schema accepts undefined (%j)",
    async (text) => {
      const { deps, started } = fakeDeps({
        answers: [
          { type: "text", text },
          { type: "text", text: '{"title":"Repaired"}' },
        ],
      });
      const result = await generateCustomerObject(
        { ...objectOptions(), outputSchema: v.optional(schema) },
        deps,
      );
      expect(result.object).toEqual({ title: "Repaired" });
      expect(started).toHaveLength(2);
    },
  );

  test("does not reset the desktop budget for the repair turn", async () => {
    const { deps, started } = fakeDeps({
      answers: [{ type: "text", text: "not json" }],
    });
    let readingMs = 0;
    const now = deps.now;
    deps.now = () => now() + readingMs;
    const readEvents = deps.control.readEvents;
    deps.control.readEvents = async (input) => {
      readingMs = 3000;
      return await readEvents(input);
    };
    const result = await generateCustomerObject(
      { ...objectOptions(), deadlineMs: 6000 },
      deps,
    );
    expect(result.execution.target).toBe("cloud");
    expect(started).toHaveLength(1);
  });

  test("says the answers were not usable when no cloud model can answer", async () => {
    const { deps, cloudCalls } = fakeDeps({
      cloud: {
        type: "no_model",
        refusal: new HandlerError({ status: 403, message: "No cloud model" }),
      },
      answers: [
        { type: "text", text: "not json" },
        { type: "text", text: '{"title":3}' },
      ],
    });
    expect(
      await rejectionOf(generateCustomerObject(objectOptions(), deps)),
    ).toMatchObject({
      reason: { type: "invalid_answer" },
      code: AI_FAILURE_CODES.output_invalid,
    });
    expect(cloudCalls).toEqual([]);
  });

  test("answers from the cloud after two invalid answers", async () => {
    const { deps, cloudCalls } = fakeDeps({
      answers: [
        { type: "text", text: "not json" },
        { type: "text", text: '{"title":3}' },
      ],
    });
    const result = await generateCustomerObject(objectOptions(), deps);
    expect(result).toEqual({
      object: { title: "cloud title" },
      execution: {
        target: "cloud",
        actionKind: "time-entries.polish-narrative",
        model: "short-text",
        fallbackReason: "invalid_result",
      },
    });
    expect(cloudCalls).toEqual(["object"]);
  });
});
