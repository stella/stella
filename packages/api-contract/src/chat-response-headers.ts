import { Result } from "better-result";
import * as v from "valibot";

import { CHAT_LOWEST_APPROVAL_CEILING } from "./chat-run-target";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  type DesktopRunnerApprovalMode,
} from "./desktop-runner-stored";

/**
 * Every header a chat answer carries for the page to read, by what it says:
 * the one place a chat response header is named. The page reads the API
 * from another origin, where it sees only the headers CORS exposes, so the
 * API exposes every header here (`CORS_EXPOSED_HEADERS`).
 */
export const CHAT_RESPONSE_HEADER = {
  /**
   * The server turn a chat request runs, so the page can stop that turn
   * (`POST /chat/threads/:threadId/turns/:turnId/cancel`).
   */
  turnId: "x-stella-chat-turn-id",
  /**
   * The permission level the server runs that turn at, so the page takes the
   * turn's browser steps no further (`parseTurnLevelHeader`).
   */
  turnLevel: "x-stella-chat-turn-level",
  /**
   * On a refused continuation, the interrupts whose answers the server
   * kept: the refusal came after accepting the turn had stored them. A
   * streamed continuation says the same in its stream
   * (`INTERRUPTS_COMMITTED_EVENT`); a refusal without the header kept none.
   */
  interruptsCommitted: "x-stella-chat-interrupts-committed",
  /**
   * On a refused command, its id once the server looked for its receipt and
   * held none then: this attempt was not accepted, whatever its status.
   * Another attempt of it, one whose connection is gone too, may be yet.
   */
  commandNotAccepted: "x-stella-chat-command-not-accepted",
} as const;

/** A header a chat answer carries (`CHAT_RESPONSE_HEADER`). */
export type ChatResponseHeader =
  (typeof CHAT_RESPONSE_HEADER)[keyof typeof CHAT_RESPONSE_HEADER];

/** Every header in `CHAT_RESPONSE_HEADER`, for CORS to expose. */
export const CHAT_RESPONSE_HEADERS: readonly ChatResponseHeader[] =
  Object.values(CHAT_RESPONSE_HEADER);

const turnLevelSchema = v.picklist(DESKTOP_RUNNER_APPROVAL_MODES);

/**
 * The level `CHAT_RESPONSE_HEADER.turnLevel` names; null for an answer without
 * one. A level this client does not know counts as Ask.
 */
export const parseTurnLevelHeader = (
  value: string | null,
): DesktopRunnerApprovalMode | null => {
  if (value === null) {
    return null;
  }
  const level = v.safeParse(turnLevelSchema, value);
  return level.success ? level.output : CHAT_LOWEST_APPROVAL_CEILING;
};

/**
 * The TanStack AG-UI custom event naming the interrupts whose answers the
 * server keeps (`value: { interruptIds }`). A page whose continuation fails
 * puts every answer it does not name back to unanswered.
 */
export const INTERRUPTS_COMMITTED_EVENT = "interrupts:committed";

/** `CHAT_RESPONSE_HEADER.interruptsCommitted`'s value for `interruptIds`. */
export const formatCommittedInterruptsHeader = (
  interruptIds: readonly string[],
): string => interruptIds.map((id) => encodeURIComponent(id)).join(",");

/**
 * How much one continuation may resume: its interrupts, and the length of
 * each id. The API refuses a request past either; the page reads no more
 * back from `CHAT_RESPONSE_HEADER.interruptsCommitted`.
 */
export const CHAT_RESUME_LIMITS = {
  interruptIdMaxLength: 512,
  interruptsMax: 128,
} as const;

/**
 * The interrupts `CHAT_RESPONSE_HEADER.interruptsCommitted` names that `resumed`, the
 * request's own answers, holds. A value that is absent, empty, unreadable,
 * holds an empty id, or names more ids or longer ones than a continuation may
 * resume (`CHAT_RESUME_LIMITS`) names none, which leaves every answer to be
 * put back.
 */
export const parseCommittedInterruptsHeader = (
  value: string | null,
  resumed: ReadonlySet<string>,
): string[] => {
  if (value === null || value === "") {
    return [];
  }
  const segments = value.split(",");
  if (segments.length > CHAT_RESUME_LIMITS.interruptsMax) {
    return [];
  }
  const ids: string[] = [];
  for (const segment of segments) {
    const decoded = Result.try(() => decodeURIComponent(segment));
    if (decoded.isErr()) {
      return [];
    }
    const id = decoded.value;
    if (id === "" || id.length > CHAT_RESUME_LIMITS.interruptIdMaxLength) {
      return [];
    }
    ids.push(id);
  }
  return ids.filter((id) => resumed.has(id));
};
