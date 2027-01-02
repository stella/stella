import { panic, Result } from "better-result";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { dictationCleanupTimeLimitMs } from "@stll/api-contract/desktop-dictation-cleanup";
import {
  acceptDictationCleanup,
  buildDictationCleanupPrompt,
  parseDictationCleanupText,
} from "@stll/api-contract/dictation-cleanup-model";
import { removeFolder } from "@stll/concurrency/remove-folder";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";

import type { ClaudeWarmCompletion } from "../harness/claude-code/warm-completion";
import type { HarnessFailure } from "../harness/events";
import type { Detached } from "../harness/turn-lifecycle";
import type {
  SidecarDictationCleanUp,
  SidecarDictationFailure,
  SidecarDictationWarm,
  SidecarHostOutput,
} from "./protocol";

/**
 * Cleanup of a dictation in the member's own Claude Code, started while they
 * speak: a process takes seconds to start and to answer its first message, and
 * a dictation has no seconds to spare when it ends.
 *
 * - One process waits at most. It has answered a throwaway message and holds
 *   nothing a member said.
 * - One process cleans up one dictation and ends with it, so no dictation is
 *   ever in the context of another.
 * - A process waits for the account it was started for. Anyone else's
 *   dictation ends it and finds none.
 * - A waiting process ends after the idle wait it was asked for, with the
 *   desktop's connection, and when the desktop says so. One that dies by
 *   itself leaves nothing behind either.
 *
 * Neither the text, its context nor the answer is logged or stored.
 */

/** What the throwaway message dictates: the shape of a real one, no content. */
export const DICTATION_WARM_UP_PROMPT = buildDictationCleanupPrompt({
  transcript: "okay period",
  languages: ["en"],
});

/**
 * How long a process may take to become warm; one takes seconds. It ends
 * here even when no desktop waits for it any more, as after a skipped cleanup.
 */
export const DICTATION_WARMING_LIMIT_MS = 2 * 60_000;

type WarmProcess = Pick<
  ClaudeWarmCompletion,
  "ready" | "ask" | "dispose" | "over"
>;

export type DictationCleanupOptions = {
  /** Starts a process in `workspaceDir` and settles once it is warm. */
  open: (
    message: SidecarDictationWarm,
    start: { workspaceDir: string; signal: AbortSignal },
  ) => Promise<Result<WarmProcess, HarnessFailure>>;
  send: (message: SidecarHostOutput) => void;
  /** One line in the holder's log. Never passed text. */
  log: (line: string) => void;
  detached: Detached;
  schedule: ScheduleTimeout;
  /** Tests stand in for the disk. */
  removeFolder?: typeof removeFolder;
};

type Waiting =
  | {
      status: "warming";
      owner: string;
      launch: string;
      abort: AbortController;
      cancelLimit: () => void;
    }
  | {
      status: "warm";
      owner: string;
      launch: string;
      process: OwnedProcess;
      cancelIdle: () => void;
    }
  | { status: "failed"; owner: string; reason: SidecarDictationFailure };

/** A process with the folder it runs in, which goes when it does. */
type OwnedProcess = {
  completion: WarmProcess;
  /** Settles once it exited. Every call is the same ending. */
  end: () => Promise<void>;
};

const FAILURES = {
  auth_required: "needs_login",
  usage_limit: "usage_limit",
  model_at_capacity: "failed",
  model_unavailable: "failed",
  provider_error: "failed",
  harness_exited: "failed",
  protocol_violation: "failed",
  sandbox_unavailable: "failed",
  permissions_changed: "failed",
  retry_stalled: "failed",
  request_unanswered: "failed",
  tools_unavailable: "failed",
  actions_unchecked: "failed",
  network_policy_unavailable: "failed",
} as const satisfies Record<HarnessFailure["type"], SidecarDictationFailure>;

const launchOf = ({
  executable,
  configDir,
  launch,
}: SidecarDictationWarm): string =>
  JSON.stringify([executable, configDir, launch]);

export class DictationCleanup {
  private readonly options: DictationCleanupOptions;
  private waiting: Waiting | null = null;
  /** Processes cleaning up a dictation, by the request that took each. */
  private readonly asked = new Map<string, OwnedProcess>();
  /**
   * Processes starting or ending and folders being removed, until each is
   * done. Only `stopped` waits for a folder.
   */
  private readonly working = new Map<Promise<void>, "process" | "folder">();

  constructor(options: DictationCleanupOptions) {
    this.options = options;
  }

  warm(message: SidecarDictationWarm) {
    const { owner } = message;
    const launch = launchOf(message);
    const waiting = this.waitingFor(owner);
    if (waiting?.status === "warming" && waiting.launch === launch) {
      return;
    }
    if (
      waiting?.status === "warm" &&
      waiting.launch === launch &&
      waiting.process.completion.ready
    ) {
      waiting.cancelIdle();
      waiting.cancelIdle = this.coolLater(message.idleMs);
      return;
    }
    this.cool();
    const abort = new AbortController();
    const started: Waiting = {
      status: "warming",
      owner,
      launch,
      abort,
      cancelLimit: this.coolLater(DICTATION_WARMING_LIMIT_MS),
    };
    this.waiting = started;
    this.track(
      (async () => {
        const opened = await this.start(message, abort.signal);
        if (this.waiting !== started) {
          if (Result.isOk(opened)) {
            await opened.value.end();
          }
          return;
        }
        started.cancelLimit();
        if (Result.isError(opened)) {
          this.waiting = { status: "failed", owner, reason: opened.error };
          return;
        }
        const warm: Waiting = {
          status: "warm",
          owner,
          launch,
          process: opened.value,
          cancelIdle: this.coolLater(message.idleMs),
        };
        this.waiting = warm;
        this.options.detached(
          this.coolOnceOver(warm),
          "sidecar.dictation.over",
        );
      })(),
    );
  }

  /** End the waiting process; a dictation being cleaned up goes on. */
  cool() {
    const { waiting } = this;
    this.waiting = null;
    switch (waiting?.status) {
      case "warming":
        waiting.cancelLimit();
        waiting.abort.abort();
        return;
      case "warm":
        waiting.cancelIdle();
        this.track(waiting.process.end());
        return;
      case "failed":
      case undefined:
        return;
      default:
        waiting satisfies never;
        panic("Unhandled state of the waiting dictation process");
    }
  }

  /**
   * End the waiting process and answer once every process that runs now has
   * exited: whoever asked may remove the files it runs from next.
   */
  coolFor(requestId: string) {
    this.cool();
    const running = [...this.working].flatMap(([work, of]) =>
      of === "process" ? [work] : [],
    );
    this.options.detached(
      (async () => {
        await Promise.allSettled(running);
        this.options.send({ type: "dictation.cooled", requestId });
      })(),
      "sidecar.dictation.cooled",
    );
  }

  cleanUp({ requestId, owner, request }: SidecarDictationCleanUp) {
    const waiting = this.waitingFor(owner);
    if (waiting?.status !== "warm" || !waiting.process.completion.ready) {
      this.failed(requestId, {
        reason: waiting?.status === "failed" ? waiting.reason : "not_ready",
        warm: false,
      });
      return;
    }
    // Taken before anything is sent, so no second dictation can reach it.
    this.waiting = null;
    waiting.cancelIdle();
    const { process } = waiting;
    this.asked.set(requestId, process);
    this.track(this.answer(requestId, request, process));
  }

  /** The cleanup is not needed any more: nothing answers it. */
  cancel(requestId: string) {
    const process = this.asked.get(requestId);
    if (process !== undefined) {
      this.asked.delete(requestId);
      this.track(process.end());
    }
  }

  /** End every process: whoever asked is gone. */
  stop() {
    this.cool();
    for (const requestId of [...this.asked.keys()]) {
      this.cancel(requestId);
    }
  }

  /** Settles once every process ended and its folder's removal is over. */
  async stopped() {
    this.stop();
    while (this.working.size > 0) {
      // await-in-loop: ending one may start ending another.
      await Promise.allSettled([...this.working.keys()]);
    }
  }

  private async answer(
    requestId: string,
    request: SidecarDictationCleanUp["request"],
    process: OwnedProcess,
  ) {
    const cancelLimit = this.options.schedule(() => {
      this.track(process.end());
    }, dictationCleanupTimeLimitMs(request.transcript));
    const answered = await process.completion.ask(
      buildDictationCleanupPrompt(request),
    );
    cancelLimit();
    if (this.asked.delete(requestId)) {
      if (Result.isError(answered)) {
        this.failed(requestId, {
          reason: FAILURES[answered.error.type],
          warm: true,
        });
      } else {
        const output = parseDictationCleanupText(answered.value);
        const accepted =
          output === null ? null : acceptDictationCleanup(output, request);
        if (accepted === null || Result.isError(accepted)) {
          this.failed(requestId, { reason: "answer_refused", warm: true });
        } else {
          this.options.send({
            type: "dictation.cleaned",
            requestId,
            outcome: { type: "cleaned", segments: accepted.value.segments },
          });
        }
      }
    }
    await process.end();
  }

  private failed(
    requestId: string,
    failure: { reason: SidecarDictationFailure; warm: boolean },
  ) {
    this.options.send({
      type: "dictation.cleaned",
      requestId,
      outcome: { type: "failed", ...failure },
    });
  }

  private async start(
    message: SidecarDictationWarm,
    signal: AbortSignal,
  ): Promise<Result<OwnedProcess, SidecarDictationFailure>> {
    const made = await Result.tryPromise(
      async () => await mkdtemp(path.join(tmpdir(), "stella-dictation-")),
    );
    if (Result.isError(made)) {
      this.options.log("a dictation cleanup's folder could not be made");
      return Result.err("failed");
    }
    const workspaceDir = made.value;
    const opened = await this.options.open(message, { workspaceDir, signal });
    if (Result.isError(opened)) {
      this.options.log(
        `a dictation cleanup process did not start: ${opened.error.type}`,
      );
      this.removeBeside(workspaceDir);
      return Result.err(FAILURES[opened.error.type]);
    }
    const completion = opened.value;
    const finish = async () => {
      await completion.dispose();
      this.removeBeside(workspaceDir);
    };
    let ending: Promise<void> | null = null;
    return Result.ok({
      completion,
      end: async () => {
        ending ??= finish();
        await ending;
      },
    });
  }

  /** Removes the folder of a process that exited; no dictation waits for it. */
  private removeBeside(workspaceDir: string) {
    const remove = this.options.removeFolder ?? removeFolder;
    this.track(
      (async () => {
        if (Result.isError(await remove(workspaceDir))) {
          this.options.log("a dictation cleanup's folder could not be removed");
        }
      })(),
      "folder",
    );
  }

  /** What waits for `owner`; a process that waits for anyone else ends. */
  private waitingFor(owner: string): Waiting | null {
    if (this.waiting !== null && this.waiting.owner !== owner) {
      this.cool();
    }
    return this.waiting;
  }

  /** A process that ends while it waits takes its folder with it. */
  private async coolOnceOver(warm: Extract<Waiting, { status: "warm" }>) {
    await warm.process.completion.over;
    if (this.waiting === warm) {
      this.options.log("a waiting dictation cleanup process ended by itself");
      this.cool();
    }
  }

  private coolLater(idleMs: number): () => void {
    return this.options.schedule(() => {
      this.cool();
    }, idleMs);
  }

  private track(work: Promise<void>, of: "process" | "folder" = "process") {
    const tracked = work.finally(() => {
      this.working.delete(tracked);
    });
    this.working.set(tracked, of);
    this.options.detached(tracked, "sidecar.dictation");
  }
}
