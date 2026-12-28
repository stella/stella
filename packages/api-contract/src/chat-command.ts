import { panic } from "better-result";

import { DAY_IN_MS } from "@stll/time";

import { CHAT_COMMAND_ERROR_CODE } from "./chat-command-codes";
import {
  CHAT_RESPONSE_HEADER,
  parseCommittedInterruptsHeader,
} from "./chat-response-headers";
import { mayHaveReachedServer } from "./request-delivery";

export { CHAT_COMMAND_ERROR_CODE } from "./chat-command-codes";

/**
 * Commands a chat client sends with an id of its own, so a retry after a lost
 * response learns what became of the first attempt instead of acting twice.
 *
 * The client mints the id once per member action (one send, one answer) and
 * sends it on every retry of that action in `CHAT_COMMAND_ID_HEADER`. The
 * server stores a receipt in the transaction that accepts the command; a
 * request whose id already has one is not run again and is answered with
 * `CHAT_COMMAND_ERROR_CODE.replayed` (status 409) naming the turn the first
 * attempt started or continued in the chat turn id header. Only accepted
 * commands leave a receipt: every refusal depends on state that changes, so
 * a refused command runs again when retried, and a refusal keeps no attempt
 * that is still on its way from being accepted after it. A refusal the server
 * gave after looking for the receipt says that it held none
 * (`CHAT_RESPONSE_HEADER.commandNotAccepted`).
 */
export const CHAT_COMMAND_ID_HEADER = "x-stella-chat-command-id";

/** What a receipt records a command as. */
export const CHAT_COMMAND_TYPES = ["send", "answer"] as const;
export type ChatCommandType = (typeof CHAT_COMMAND_TYPES)[number];

/** How long a receipt answers a retry; older ones are deleted. */
export const CHAT_COMMAND_RECEIPT_RETENTION_MS = DAY_IN_MS;

/**
 * How often a client sends a command again after losing its response (a
 * connection error, or no answer within `CHAT_COMMAND_CONFIRMATION_MS`): at
 * most twice, so three attempts in all, each under the same command id. A
 * response that arrived, a refusal included, is never retried.
 */
export const CHAT_COMMAND_MAX_RETRIES = 2;

/**
 * How long a client waits for an attempt's answer before it asks again under
 * the same id. The attempt it asks after is left to finish: a server still
 * preparing the turn would otherwise see the member leave and stop it.
 */
export const CHAT_COMMAND_CONFIRMATION_MS = 60_000;

/**
 * What a refusal that names no turn says of the request it answers, and of
 * that one only: a command's other attempts are requests of their own, and
 * the server may still accept one after it refused a later one.
 * - `none`: nothing of it was accepted, nor will be. The server says so by
 *   refusing it (a 4xx), or, whatever the status, by naming the command it
 *   holds no receipt of;
 * - `used`: the command was accepted earlier, and its turn has left the
 *   thread since: the id is spent, and the same action sent again needs
 *   another;
 * - `unknown`: the server, or something before it, broke off, and the request
 *   may be accepted still.
 */
export type ChatRequestReceiptState = "none" | "used" | "unknown";

/**
 * What became of a chat request whose response arrived, a command or not:
 * - `accepted`: a 2xx stream;
 * - `taken`: the server stored the request in the turn the response names,
 *   and that turn failed before its stream opened. Every answer from then on
 *   names the turn, so this holds whatever the status and the code.
 *   `interruptIds` are the answers it gave that the server keeps;
 * - `given_back`: the same, of a request that gave answers, none of which the
 *   server keeps;
 * - `replayed`: an earlier attempt of the command was accepted, and the
 *   client joins the named turn as its own;
 * - `refused`: no turn is named, and `receipt` says what is known instead.
 * This is the one place that tells them apart.
 */
export type ChatRequestOutcome =
  | { type: "accepted"; turnId: string | null }
  | { type: "taken"; interruptIds: readonly string[]; turnId: string }
  | { type: "given_back" }
  | { type: "replayed"; turnId: string }
  | { type: "refused"; receipt: ChatRequestReceiptState };

export const chatRequestOutcomeOf = ({
  code,
  commandId,
  headers,
  resumed,
  status,
}: {
  /** The refusal's error code, when its body carried one. */
  code: string | undefined;
  /** The id the request was sent under; null for one that is no command. */
  commandId: string | null;
  /** The headers of the response. */
  headers: { readonly get: (name: string) => string | null };
  /** The interrupts the request gave answers to. */
  resumed: ReadonlySet<string>;
  status: number;
}): ChatRequestOutcome => {
  const turnId = headers.get(CHAT_RESPONSE_HEADER.turnId);
  if (status >= 200 && status < 300) {
    return { type: "accepted", turnId };
  }
  const isReplay = status === 409 && code === CHAT_COMMAND_ERROR_CODE.replayed;
  if (turnId !== null) {
    if (isReplay) {
      return { type: "replayed", turnId };
    }
    const interruptIds = parseCommittedInterruptsHeader(
      headers.get(CHAT_RESPONSE_HEADER.interruptsCommitted),
      resumed,
    );
    return resumed.size > 0 && interruptIds.length === 0
      ? { type: "given_back" }
      : { type: "taken", interruptIds, turnId };
  }
  if (isReplay) {
    return { type: "refused", receipt: "used" };
  }
  const isNotAccepted =
    !mayHaveReachedServer(status) ||
    (commandId !== null &&
      headers.get(CHAT_RESPONSE_HEADER.commandNotAccepted) === commandId);
  return { type: "refused", receipt: isNotAccepted ? "none" : "unknown" };
};

/**
 * Whether the server may have what a request that failed carried: `not_sent`
 * once it is known not to, `unknown` for everything else.
 */
export type ChatUndelivered = "not_sent" | "unknown";

/** What a chat request comes to for the client: the server has it, in the
 *  turn the outcome names, or it failed. */
export type ChatRequestEnd =
  | Extract<ChatRequestOutcome, { type: "accepted" | "taken" | "replayed" }>
  | { type: "failed"; delivery: ChatUndelivered };

/** What `outcome` comes to for a request that is sent once. A command, which
 *  may be sent more often, is told by its ledger (`chat-command-ledger.ts`). */
export const chatRequestEndOf = (
  outcome: ChatRequestOutcome,
): ChatRequestEnd => {
  switch (outcome.type) {
    case "accepted":
    case "taken":
    case "replayed":
      return outcome;
    case "given_back":
      return { type: "failed", delivery: "not_sent" };
    case "refused":
      return {
        type: "failed",
        delivery: outcome.receipt === "none" ? "not_sent" : "unknown",
      };
    default:
      outcome satisfies never;
      return panic("Unhandled chat request outcome");
  }
};
