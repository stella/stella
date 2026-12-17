import { panic, Result } from "better-result";
import * as v from "valibot";

import type { Temporal } from "@stll/time";

import type { HarnessFailure, HarnessSessionId } from "../events";
import type { ClaudeCliClient, ClaudeCliHandlers } from "./cli-client";
import { blockingReset, classifyResultFailure } from "./errors";
import {
  AssistantMessageSchema,
  CLAUDE_AUTONOMOUS_ORIGINS,
  RateLimitEventSchema,
  ResultMessageSchema,
} from "./protocol";

/**
 * One tool-free Claude Code process that answers a throwaway message first,
 * then exactly one real one. The process holds its whole conversation, so a
 * second real message would be read beside the first: it is a defect, never a
 * second turn. Only the final text of a turn is read; nothing is kept.
 */

type Answer = Result<string, HarnessFailure>;

export const WARM_COMPLETION_STOPPED = {
  type: "harness_exited",
  message: "The harness was stopped.",
  exitCode: null,
  signal: null,
} as const satisfies HarnessFailure;

export class ClaudeWarmCompletion {
  private readonly sessionId: HarnessSessionId;
  private client: ClaudeCliClient | null = null;
  private pending: PromiseWithResolvers<Answer> | null = null;
  private assistantError: string | null = null;
  private rejectedResets: Temporal.Instant[] = [];
  private stage: "cold" | "warm" | "used" = "cold";
  /** Set once the process can answer nothing more. */
  private ended: HarnessFailure | null = null;
  private readonly ending = Promise.withResolvers<undefined>();

  constructor(sessionId: HarnessSessionId) {
    this.sessionId = sessionId;
  }

  readonly handlers: ClaudeCliHandlers = {
    message: (type, raw) => {
      this.message(type, raw);
    },
    controlRequest: (requestId, subtype) => {
      this.client?.respondError(
        requestId,
        `Stella does not answer ${subtype}.`,
      );
    },
    controlCancel: () => undefined,
    violation: (message) => {
      this.end({ type: "protocol_violation", message });
    },
    exit: ({ exitCode, signal }) => {
      this.end({
        type: "harness_exited",
        message: "The harness exited before it answered.",
        exitCode,
        signal,
      });
    },
  };

  attach(client: ClaudeCliClient) {
    this.client = client;
  }

  /** Whether the process can still take its one message. */
  get ready(): boolean {
    return this.stage === "warm" && this.ended === null;
  }

  /** Settles once the process can answer nothing more, whatever ended it. */
  get over(): Promise<undefined> {
    return this.ending.promise;
  }

  async warmUp(content: string): Promise<Answer> {
    if (this.stage !== "cold") {
      panic("A warm completion is warmed up once");
    }
    const answer = await this.turn(content);
    this.stage = "warm";
    return answer;
  }

  /** The one real message, and the model's text for it. */
  async ask(content: string): Promise<Answer> {
    if (this.stage !== "warm") {
      panic("A warm completion answers one message, after its warm-up");
    }
    this.stage = "used";
    return await this.turn(content);
  }

  /** End the process, whatever it is doing. */
  async dispose(): Promise<void> {
    this.end(WARM_COMPLETION_STOPPED);
    await this.client?.kill();
  }

  private async turn(content: string): Promise<Answer> {
    if (this.ended !== null) {
      return Result.err(this.ended);
    }
    const client =
      this.client ?? panic("A warm completion takes a turn once connected");
    const pending = Promise.withResolvers<Answer>();
    this.pending = pending;
    this.assistantError = null;
    this.rejectedResets = [];
    client.sendUser({
      content,
      sessionId: this.sessionId,
      uuid: crypto.randomUUID(),
      author: "stella",
      context: false,
    });
    return await pending.promise;
  }

  private settle(answer: Answer) {
    const { pending } = this;
    this.pending = null;
    pending?.resolve(answer);
  }

  private end(failure: HarnessFailure) {
    this.ended ??= failure;
    this.ending.resolve(undefined);
    this.settle(Result.err(this.ended));
  }

  private message(type: string, raw: unknown) {
    switch (type) {
      case "assistant": {
        const parsed = v.safeParse(AssistantMessageSchema, raw);
        if (parsed.success && parsed.output.error !== undefined) {
          this.assistantError = parsed.output.error;
        }
        return;
      }
      case "rate_limit_event": {
        const parsed = v.safeParse(RateLimitEventSchema, raw);
        const reset = parsed.success
          ? blockingReset(parsed.output.rate_limit_info)
          : null;
        if (reset !== null) {
          this.rejectedResets.push(reset);
        }
        return;
      }
      case "result": {
        const parsed = v.safeParse(ResultMessageSchema, raw);
        if (!parsed.success) {
          this.end({
            type: "protocol_violation",
            message: "The harness wrote a malformed result.",
          });
          return;
        }
        const result = parsed.output;
        if (
          typeof result.origin?.kind === "string" &&
          CLAUDE_AUTONOMOUS_ORIGINS.has(result.origin.kind)
        ) {
          return;
        }
        this.settle(
          result.is_error || result.subtype !== "success"
            ? Result.err(
                classifyResultFailure({
                  result,
                  assistantError: this.assistantError,
                  rejectedResets: this.rejectedResets,
                }),
              )
            : Result.ok(result.result ?? ""),
        );
        return;
      }
      default:
    }
  }
}
