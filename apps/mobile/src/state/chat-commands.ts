import { Result } from "better-result";

import type { ChatUndelivered } from "@stll/api-contract/chat-command";
import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import type {
  ChatCommandLedger,
  ChatCommandTry,
} from "@stll/api-contract/chat-command-ledger";

import type { StoredSession } from "@/connection/session";

import { ApiRequestError } from "./api-request";
import type { ApiError } from "./api-request";
import { ownerOf } from "./chat-drafts";
import type { Owner } from "./chat-drafts";

/** A chat request that failed. */
export type RequestFailure = {
  readonly error: ApiError;
  /** Whether the server may have what the request carried; null once it is
   *  known to. */
  readonly undelivered: ChatUndelivered | null;
};

type SayCommandOptions<TIds> = {
  /** The body as it goes out under `ids`. */
  readonly bodyUnder: (ids: TIds) => unknown;
  readonly commands: ChatCommandLedger;
  /** The command's id, unless this is another try of an earlier one. */
  readonly newId: string;
  /** The ids a body goes out under, left blank: another try has others. */
  readonly noIds: TIds;
};

/**
 * The command of a body that is about to go out. What the command says is the
 * body itself without its ids, so whatever a body comes to carry tells two
 * commands apart.
 */
export const sayCommand = async <TIds>({
  bodyUnder,
  commands,
  newId,
  noIds,
}: SayCommandOptions<TIds>): Promise<Result<ChatCommandTry, RequestFailure>> =>
  (
    await Result.tryPromise(
      async () =>
        await commands.say({
          content: JSON.stringify(bodyUnder(noIds)),
          newId,
        }),
    )
  ).mapError((cause) => ({
    error: new ApiRequestError({
      message: "The command could not be prepared",
      cause,
    }),
    undelivered: "not_sent",
  }));

/**
 * The sends and answers whose outcome is open, over all threads of a signed-in
 * member. Kept past a thread's screen, as the draft a send hands back is: sent
 * again when the member returns, it is still the same command.
 */
export const createChatCommands = (
  digest: (content: string) => Promise<string>,
) => {
  const owners = new Map<string, ChatCommandLedger>();

  const of = (session: Owner): ChatCommandLedger => {
    const owner = ownerOf(session);
    const ledger = owners.get(owner) ?? createChatCommandLedger({ digest });
    owners.set(owner, ledger);
    return ledger;
  };

  /** Forgets what was said under a session that ends. */
  const forget = (_reason: unknown, session: StoredSession): void => {
    owners.delete(ownerOf(session));
  };

  return { forget, of };
};
