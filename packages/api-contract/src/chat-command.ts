import { DAY_IN_MS } from "@stll/time";

import { CHAT_COMMAND_ERROR_CODE } from "./chat-command-codes";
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
 * a refused command runs again when retried. A refusal the server gave after
 * looking for the receipt says that it holds none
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
 * What a refusal that names no turn says of the request it answers:
 * - `none`: nothing of it was accepted. For a command, the server looked for
 *   a receipt and holds none, of any attempt; a request that is no command
 *   is sent once, so a 4xx speaks for all of it;
 * - `used`: the command was accepted earlier, and its turn has left the
 *   thread since: the id is spent, and the same action sent again needs
 *   another;
 * - `unknown`: it does not say. The request was refused before anything
 *   looked (sign-in, a rate limit), or the server broke off.
 */
export type ChatCommandReceiptState = "none" | "used" | "unknown";

/**
 * What became of a chat request whose response arrived, a command or not:
 * - `accepted`: a 2xx stream;
 * - `taken`: the server stored the request in the turn the response names,
 *   and that turn failed before its stream opened. Every answer from then on
 *   names the turn, so this holds whatever the status and the code;
 * - `replayed`: an earlier attempt of the command was accepted, and the
 *   client joins the named turn as its own;
 * - `refused`: no turn is named, and `receipt` says what is known instead.
 * This is the one place that tells them apart.
 */
export type ChatRequestOutcome =
  | { type: "accepted" }
  | { type: "taken" }
  | { type: "replayed"; turnId: string }
  | { type: "refused"; receipt: ChatCommandReceiptState };

export const chatRequestOutcomeOf = ({
  code,
  commandId,
  notAccepted,
  status,
  turnId,
}: {
  /** The refusal's error code, when its body carried one. */
  code: string | undefined;
  /** The id the request was sent under; null for one that is no command. */
  commandId: string | null;
  /** The not-accepted header of the response, if any. */
  notAccepted: string | null;
  status: number;
  /** The chat turn id header of the response, if any. */
  turnId: string | null;
}): ChatRequestOutcome => {
  if (status >= 200 && status < 300) {
    return { type: "accepted" };
  }
  const isReplay = status === 409 && code === CHAT_COMMAND_ERROR_CODE.replayed;
  if (turnId !== null) {
    return isReplay ? { type: "replayed", turnId } : { type: "taken" };
  }
  if (isReplay) {
    return { type: "refused", receipt: "used" };
  }
  const isNotAccepted =
    commandId === null
      ? !mayHaveReachedServer(status)
      : notAccepted === commandId;
  return { type: "refused", receipt: isNotAccepted ? "none" : "unknown" };
};
