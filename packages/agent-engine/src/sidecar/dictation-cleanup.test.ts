import { panic, Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { dictationCleanupTimeLimitMs } from "@stll/api-contract/desktop-dictation-cleanup";
import { DICTATION_CLEANUP_TEXT_SYSTEM_PROMPT } from "@stll/api-contract/dictation-cleanup-model";
import {
  FolderNotRemovedError,
  removeFolder,
} from "@stll/concurrency/remove-folder";
import { createDetached } from "@stll/errors";
import { waitFor } from "@stll/test-kit";

import type { FakeScenarioName } from "../../scripts/fake-claude-code-cli";
import { readFakeHarnessLog } from "../../scripts/fake-harness-peer";
import { openClaudeWarmCompletion } from "../harness/claude-code/adapter";
import { claudeArgValue, hasClaudeFlag } from "../harness/claude-code/argv";
import { PROTOCOL_LOG_OFF } from "../protocol-log";
import {
  DICTATION_WARM_UP_PROMPT,
  DICTATION_WARMING_LIMIT_MS,
  DictationCleanup,
} from "./dictation-cleanup";
import type {
  SidecarDictationFailure,
  SidecarDictationWarm,
  SidecarHostOutput,
} from "./protocol";

/**
 * Each process is the fake Claude Code CLI over real stdio, with a log of its
 * own, so a test sees exactly which text reached which process. Time is the
 * test's: a timer fires when the test says.
 */

const FAKE_CLI = path.join(
  import.meta.dir,
  "../../scripts/fake-claude-code-cli.ts",
);

// timeout: each test starts real processes.
setDefaultTimeout(30_000);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

const IDLE_MS = 5 * 60_000;

/** Whose dictation it is, unless a test says otherwise. */
const OWNER = "account-a";

const LogEntrySchema = v.object({
  startup: v.optional(v.object({ args: v.array(v.string()), cwd: v.string() })),
  received: v.optional(
    v.looseObject({
      type: v.string(),
      message: v.optional(v.object({ content: v.string() })),
      request: v.optional(v.looseObject({ subtype: v.string() })),
    }),
  ),
});

type Timer = { run: () => void; delayMs: number };

const FOLDER_STAYED = "a dictation cleanup's folder could not be removed";

const desk = (
  scenarios: readonly FakeScenarioName[],
  remove: typeof removeFolder = removeFolder,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-dictation-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "claude-config");
  mkdirSync(configDir);
  const logs: string[] = [];
  const sent: SidecarHostOutput[] = [];
  const timers = new Set<Timer>();
  const logged: string[] = [];
  const errors: unknown[] = [];
  /** Every folder asked to be removed, once per ask. */
  const removed: string[] = [];
  const cleanup = new DictationCleanup({
    removeFolder: async (folder, options) => {
      removed.push(folder);
      return await remove(folder, options);
    },
    open: async (message, { workspaceDir, signal }) => {
      const log = path.join(root, `process-${String(logs.length)}.log`);
      const scenario =
        scenarios[logs.length] ?? panic("more processes than scenarios");
      logs.push(log);
      return await openClaudeWarmCompletion(
        {
          launch: { executable: process.execPath, args: [FAKE_CLI, scenario] },
          claudeConfigDir: message.configDir,
          environment: {
            FAKE_HARNESS_LOG: log,
            PATH: process.env["PATH"] ?? "",
          },
          gracePeriodMs: 1000,
          requestTimeoutMs: 20_000,
          onBackgroundError: (error) => {
            errors.push(error);
          },
          protocolLog: PROTOCOL_LOG_OFF,
          platform: "darwin",
        },
        {
          workspaceDir,
          signal,
          model: "haiku",
          reasoningEffort: "low",
          systemPrompt: DICTATION_CLEANUP_TEXT_SYSTEM_PROMPT,
          warmUp: DICTATION_WARM_UP_PROMPT,
        },
      );
    },
    send: (message) => {
      sent.push(message);
    },
    log: (line) => {
      logged.push(line);
    },
    detached: createDetached((error) => {
      errors.push(error);
    }),
    schedule: (run, delayMs) => {
      const timer = { run, delayMs };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
  });
  cleanups.push(async () => {
    await cleanup.stopped();
    expect(errors).toEqual([]);
  });
  const entries = (process: number) =>
    readFakeHarnessLog(
      logs[process] ?? panic("that process never started"),
    ).map((entry) => v.parse(LogEntrySchema, entry));
  const warmMessage = (
    over: Partial<SidecarDictationWarm> = {},
  ): SidecarDictationWarm => ({
    type: "dictation.warm",
    harness: "claude-code",
    executable: "/managed/claude",
    configDir,
    launch: {
      configOverrides: [],
      environment: {},
      removedEnvironment: [],
      clientName: null,
      processGrant: false,
    },
    owner: OWNER,
    idleMs: IDLE_MS,
    ...over,
  });
  /** The transcripts a process was sent, throwaway one included. */
  const transcripts = (process: number) =>
    entries(process).flatMap(({ received }) =>
      received?.message === undefined
        ? []
        : [
            v.parse(
              v.object({ transcript: v.string() }),
              JSON.parse(received.message.content),
            ).transcript,
          ],
    );
  /** Warm is when the throwaway message is answered: the idle wait starts. */
  const untilIdleTimer = async () => {
    await waitFor(
      () =>
        [...timers].some(({ delayMs }) => delayMs === IDLE_MS)
          ? true
          : undefined,
      { description: "a warm process", intervalMs: 5, timeoutMs: 20_000 },
    );
  };
  return {
    cleanup,
    sent,
    logged,
    removed,
    timers,
    started: () => logs.length,
    untilStarted: async () => {
      await waitFor(
        () =>
          logs.length > 0 &&
          entries(0).some(({ startup }) => startup !== undefined)
            ? true
            : undefined,
        { description: "a process to run", intervalMs: 5, timeoutMs: 20_000 },
      );
    },
    startup: (process: number) =>
      entries(process).find(({ startup }) => startup !== undefined)?.startup ??
      panic("the process logged no startup"),
    entries,
    transcripts,
    release: (process: number) => {
      writeFileSync(`${logs[process] ?? panic("no such process")}.release`, "");
    },
    warm: async (over?: Partial<SidecarDictationWarm>) => {
      cleanup.warm(warmMessage(over));
      await untilIdleTimer();
    },
    warmMessage,
    untilIdleTimer,
    ask: (requestId: string, transcript: string, owner = OWNER) => {
      cleanup.cleanUp({
        type: "dictation.clean_up",
        requestId,
        owner,
        request: { transcript, languages: ["en"] },
      });
    },
    answer: async (requestId: string) =>
      await waitFor(
        () =>
          sent.find(
            (message) =>
              message.type === "dictation.cleaned" &&
              message.requestId === requestId,
          ),
        {
          description: `the answer to ${requestId}`,
          intervalMs: 5,
          timeoutMs: 20_000,
        },
      ),
    fire: (delayMs: number) => {
      const due = [...timers].filter((timer) => timer.delayMs === delayMs);
      expect(due.length).toBeGreaterThan(0);
      for (const timer of due) {
        timers.delete(timer);
        timer.run();
      }
    },
  };
};

const cleaned = (requestId: string, text: string): SidecarHostOutput => ({
  type: "dictation.cleaned",
  requestId,
  outcome: { type: "cleaned", segments: [{ type: "text", text, bold: false }] },
});

const failed = (
  requestId: string,
  reason: SidecarDictationFailure,
  { warm = reason !== "not_ready" }: { warm?: boolean } = {},
): SidecarHostOutput => ({
  type: "dictation.cleaned",
  requestId,
  outcome: { type: "failed", reason, warm },
});

const FIRST = "please send the lease to the tenant before friday";
const SECOND = "the hearing moved to the second week of march";

describe("a dictation cleaned up in the member's Claude Code", () => {
  test("runs tool-free under the shared rules, and its process ends with the answer", async () => {
    const { cleanup, warm, ask, answer, startup, entries } = desk([
      "dictation_cleanup",
    ]);
    await warm();
    ask("first", FIRST);
    expect(await answer("first")).toEqual(cleaned("first", `${FIRST}.`));
    const { args, cwd } = startup(0);
    expect(claudeArgValue(args, "--tools")).toBe("");
    expect(claudeArgValue(args, "--setting-sources")).toBe("");
    expect(claudeArgValue(args, "--model")).toBe("haiku");
    for (const flag of [
      "--strict-mcp-config",
      "--no-session-persistence",
      "--disable-slash-commands",
    ] as const) {
      expect(hasClaudeFlag(args, flag)).toBe(true);
    }
    // The prompt travels over stdio, never on the command line.
    expect(JSON.stringify(args)).not.toContain("dictation");
    expect(
      entries(0).find(
        ({ received }) => received?.request?.subtype === "initialize",
      )?.received?.request,
    ).toMatchObject({ systemPrompt: DICTATION_CLEANUP_TEXT_SYSTEM_PROMPT });
    await cleanup.stopped();
    expect(existsSync(cwd)).toBe(false);
  });

  test("never shares a process with another dictation", async () => {
    const { warm, ask, answer, transcripts, started } = desk([
      "dictation_cleanup",
      "dictation_cleanup",
    ]);
    await warm();
    ask("first", FIRST);
    // The second dictation starts while the first is being cleaned up.
    await warm();
    ask("second", SECOND);
    expect(await answer("first")).toEqual(cleaned("first", `${FIRST}.`));
    expect(await answer("second")).toEqual(cleaned("second", `${SECOND}.`));
    expect(started()).toBe(2);
    expect(transcripts(0)).toEqual(["okay period", FIRST]);
    expect(transcripts(1)).toEqual(["okay period", SECOND]);
  });

  test("a second question right after the first finds no process, not the first's", async () => {
    const { warm, ask, answer, transcripts } = desk(["dictation_cleanup"]);
    await warm();
    ask("first", FIRST);
    ask("second", SECOND);
    expect(await answer("second")).toEqual(failed("second", "not_ready"));
    expect(await answer("first")).toEqual(cleaned("first", `${FIRST}.`));
    expect(transcripts(0)).not.toContain(SECOND);
  });

  test("says at once that nothing is warm, and the process still warming serves the next one", async () => {
    const {
      cleanup,
      warmMessage,
      untilStarted,
      untilIdleTimer,
      ask,
      sent,
      answer,
      release,
    } = desk(["dictation_slow_warm_up"]);
    ask("too-early", FIRST);
    cleanup.warm(warmMessage());
    ask("still-warming", FIRST);
    expect(sent).toEqual([
      failed("too-early", "not_ready"),
      failed("still-warming", "not_ready"),
    ]);
    await untilStarted();
    release(0);
    await untilIdleTimer();
    ask("warm", SECOND);
    expect(await answer("warm")).toEqual(cleaned("warm", `${SECOND}.`));
  });

  test("a process that never gets warm ends by itself, and the next one can start", async () => {
    const {
      cleanup,
      warm,
      warmMessage,
      untilStarted,
      ask,
      answer,
      fire,
      startup,
      timers,
    } = desk(["dictation_slow_warm_up", "dictation_cleanup"]);
    cleanup.warm(warmMessage());
    await untilStarted();
    // Asked for again meanwhile, it gets no more time.
    cleanup.warm(warmMessage());
    expect(timers.size).toBe(1);
    fire(DICTATION_WARMING_LIMIT_MS);
    // Nothing else ends it here: its folder goes once it has exited.
    await waitFor(() => (existsSync(startup(0).cwd) ? undefined : true), {
      description: "the process to end",
      intervalMs: 5,
      timeoutMs: 20_000,
    });
    expect(timers.size).toBe(0);
    await warm();
    ask("next", FIRST);
    expect(await answer("next")).toEqual(cleaned("next", `${FIRST}.`));
  });

  test("keeps one waiting process, however often it is asked to warm up", async () => {
    const { warm, started, timers } = desk([
      "dictation_cleanup",
      "dictation_cleanup",
    ]);
    await warm();
    await warm();
    await warm();
    expect(started()).toBe(1);
    expect(timers.size).toBe(1);
    // Another release of the CLI replaces it.
    await warm({ executable: "/managed/newer/claude" });
    expect(started()).toBe(2);
    expect(timers.size).toBe(1);
  });

  test("a waiting process ends after its idle wait, and on request", async () => {
    const { cleanup, warm, ask, fire, sent, startup } = desk([
      "dictation_cleanup",
      "dictation_cleanup",
    ]);
    await warm();
    fire(IDLE_MS);
    ask("after-idle", FIRST);
    await warm();
    cleanup.cool();
    ask("after-cool", FIRST);
    expect(sent).toEqual([
      failed("after-idle", "not_ready"),
      failed("after-cool", "not_ready"),
    ]);
    await cleanup.stopped();
    expect(existsSync(startup(0).cwd)).toBe(false);
    expect(existsSync(startup(1).cwd)).toBe(false);
  });

  test("a waiting process never takes another account's dictation, and ends at it", async () => {
    const { cleanup, warm, ask, answer, sent, startup, transcripts } = desk([
      "dictation_cleanup",
      "dictation_cleanup",
    ]);
    await warm();
    ask("other-account", FIRST, "account-b");
    // It is over for its own account too: the account changed.
    ask("own-account", FIRST);
    expect(sent).toEqual([
      failed("other-account", "not_ready"),
      failed("own-account", "not_ready"),
    ]);
    await cleanup.stopped();
    expect(transcripts(0)).toEqual(["okay period"]);
    expect(existsSync(startup(0).cwd)).toBe(false);

    await warm({ owner: "account-b" });
    ask("its-own", SECOND, "account-b");
    expect(await answer("its-own")).toEqual(cleaned("its-own", `${SECOND}.`));
  });

  test("warming up for another account replaces the process, whatever it was doing", async () => {
    const { cleanup, warm, warmMessage, untilStarted, ask, answer, startup } =
      desk([
        "dictation_slow_warm_up",
        "dictation_cleanup",
        "dictation_cleanup",
      ]);
    cleanup.warm(warmMessage());
    await untilStarted();
    await warm({ owner: "account-b" });
    await warm({ owner: "account-c" });
    ask("c", FIRST, "account-c");
    expect(await answer("c")).toEqual(cleaned("c", `${FIRST}.`));
    await cleanup.stopped();
    for (const process of [0, 1, 2]) {
      expect(existsSync(startup(process).cwd)).toBe(false);
    }
  });

  test("a process asked to end before it connects ends at once", async () => {
    const { cleanup, warmMessage, untilStarted, timers, startup } = desk([
      "dictation_unconnected",
    ]);
    cleanup.warm(warmMessage());
    await untilStarted();
    cleanup.cool();
    // Nothing answers `initialize`, so only ending the process settles this
    // before the request's own time limit.
    await cleanup.stopped();
    expect(timers.size).toBe(0);
    expect(existsSync(startup(0).cwd)).toBe(false);
  });

  test.each([
    { waiting: "a warm process", scenario: "dictation_cleanup" },
    { waiting: "one that still connects", scenario: "dictation_unconnected" },
  ] as const)(
    "ending $waiting is answered once it has exited",
    async ({ scenario }) => {
      const { cleanup, warm, warmMessage, untilStarted, sent, startup } = desk([
        scenario,
      ]);
      if (scenario === "dictation_cleanup") {
        await warm();
      } else {
        cleanup.warm(warmMessage());
        await untilStarted();
      }
      const { cwd } = startup(0);
      cleanup.coolFor("removal");
      // Its folder goes after the process does, and the answer does not wait.
      expect(existsSync(cwd)).toBe(true);
      expect(sent).toEqual([]);
      await waitFor(() => (sent.length > 0 ? true : undefined), {
        description: "the answer",
        intervalMs: 5,
        timeoutMs: 20_000,
      });
      expect(sent).toEqual([
        { type: "dictation.cooled", requestId: "removal" },
      ]);
      await cleanup.stopped();
      expect(existsSync(cwd)).toBe(false);
    },
  );

  test("ending the waiting process is answered when none runs", async () => {
    const { cleanup, sent } = desk([]);
    cleanup.coolFor("removal");
    await waitFor(() => (sent.length > 0 ? true : undefined), {
      description: "the answer",
      intervalMs: 5,
      timeoutMs: 20_000,
    });
    expect(sent).toEqual([{ type: "dictation.cooled", requestId: "removal" }]);
  });

  test("a process that dies while it waits leaves nothing behind", async () => {
    const { warm, release, startup, ask, sent, timers } = desk([
      "dictation_dies_waiting",
    ]);
    await warm();
    const { cwd } = startup(0);
    expect(existsSync(cwd)).toBe(true);
    release(0);
    await waitFor(() => (existsSync(cwd) ? undefined : true), {
      description: "its folder to go",
      intervalMs: 5,
      timeoutMs: 20_000,
    });
    expect(timers.size).toBe(0);
    ask("later", FIRST);
    expect(sent).toEqual([failed("later", "not_ready")]);
  });

  test("a process asked to end while it warms up never becomes the waiting one", async () => {
    const { cleanup, warmMessage, untilStarted, ask, sent, timers } = desk([
      "dictation_slow_warm_up",
    ]);
    cleanup.warm(warmMessage());
    await untilStarted();
    cleanup.cool();
    await cleanup.stopped();
    ask("later", FIRST);
    expect(sent).toEqual([failed("later", "not_ready")]);
    expect(timers.size).toBe(0);
  });

  test("a cancelled cleanup answers nothing and ends its process", async () => {
    const { cleanup, warm, ask, sent, startup, removed } = desk([
      "dictation_unanswered",
    ]);
    await warm();
    ask("first", FIRST);
    cleanup.cancel("first");
    await cleanup.stopped();
    expect(sent).toEqual([]);
    expect(existsSync(startup(0).cwd)).toBe(false);
    // Once: two removals at a time can refuse each other.
    expect(removed).toHaveLength(1);
  });

  test("a folder that is held keeps nobody waiting, and is told when it stays", async () => {
    const held = Promise.withResolvers<undefined>();
    const { cleanup, warm, ask, answer, sent, logged, removed } = desk(
      ["dictation_exit", "dictation_exit"],
      async (folder, options) => {
        await held.promise;
        (await removeFolder(folder, options)).unwrap("the folder goes");
        return Result.err(
          new FolderNotRemovedError({
            message: "The folder could not be removed.",
            code: "EBUSY",
            cause: null,
          }),
        );
      },
    );
    await warm();
    ask("first", FIRST);
    expect(await answer("first")).toEqual(failed("first", "failed"));
    await waitFor(() => (removed.length > 0 ? true : undefined), {
      description: "the first folder's removal",
      intervalMs: 5,
      timeoutMs: 20_000,
    });
    await warm();
    ask("second", FIRST);
    expect(await answer("second")).toEqual(failed("second", "failed"));
    cleanup.coolFor("removal");
    await waitFor(() => sent.find(({ type }) => type === "dictation.cooled"), {
      description: "the answer",
      intervalMs: 5,
      timeoutMs: 5000,
    });
    expect(logged).not.toContain(FOLDER_STAYED);
    held.resolve(undefined);
    await cleanup.stopped();
    expect(logged.filter((line) => line === FOLDER_STAYED)).toHaveLength(2);
    expect(removed).toHaveLength(2);
  });

  test("a cleanup nothing answers ends within the dictation's time limit", async () => {
    const { cleanup, warm, ask, answer, fire, removed } = desk([
      "dictation_unanswered",
    ]);
    await warm();
    ask("first", FIRST);
    fire(dictationCleanupTimeLimitMs(FIRST));
    expect(await answer("first")).toEqual(failed("first", "failed"));
    await cleanup.stopped();
    expect(removed).toHaveLength(1);
  });

  test.each([
    ["dictation_chatty", "answer_refused"],
    ["dictation_exit", "failed"],
    ["dictation_limit", "usage_limit"],
  ] as const)("%s is reported as %s", async (scenario, reason) => {
    const { warm, ask, answer } = desk([scenario]);
    await warm();
    ask("first", FIRST);
    expect(await answer("first")).toEqual(failed("first", reason));
  });

  test("a signed-out Claude Code says so instead of only not being warm", async () => {
    const { cleanup, warmMessage, logged, ask, sent } = desk(["signed_out"]);
    cleanup.warm(warmMessage());
    await waitFor(() => (logged.length > 0 ? true : undefined), {
      description: "the start to fail",
      intervalMs: 5,
      timeoutMs: 20_000,
    });
    await waitFor(
      () => {
        sent.length = 0;
        ask("first", FIRST);
        const [answer] = sent;
        return answer?.type === "dictation.cleaned" &&
          answer.outcome.type === "failed" &&
          answer.outcome.reason === "needs_login"
          ? true
          : undefined;
      },
      { description: "the reason", intervalMs: 5, timeoutMs: 20_000 },
    );
    // Neither the reason nor anything else in the log holds dictated text.
    expect(logged.join("\n")).not.toContain(FIRST);
  });
});
