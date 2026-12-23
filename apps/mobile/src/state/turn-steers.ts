import { Result } from "better-result";

import type {
  ChatLocalRunSteerOutcome,
  ChatLocalRunSteerRefusal,
} from "@stll/api-contract/chat-run-target";

import type { ApiError } from "@/state/api-request";

/** The API read the words and refused them: nothing was handed over. */
const STEER_TEXT_REFUSED_STATUS = 422;

/**
 * What became of a message steered into a turn: the agent took it
 * (`steered`), it did not and says why (`refused`), or the turn ended before
 * either (`unsettled`).
 */
export type SteerOutcome =
  | { readonly type: "steered" }
  | { readonly type: "refused"; readonly reason: ChatLocalRunSteerRefusal }
  | { readonly type: "unsettled" };

type SteerRequest = {
  readonly inputId: string;
  /** The turn the phone reads now; none once it is over. */
  readonly liveTurnId: string | undefined;
  readonly post: () => Promise<Result<ChatLocalRunSteerOutcome, ApiError>>;
  /** The turn the message was sent to, fixed as the member sent it. */
  readonly turnId: string;
};

/**
 * The messages handed to the running turn that wait to hear from it. The
 * turn's stream settles each, or its end does; a message for a turn that is
 * already over is settled at once, since nothing would settle it later.
 */
export const createTurnSteers = () => {
  const waiting = new Map<string, (outcome: SteerOutcome) => void>();
  const settle = (inputId: string, outcome: SteerOutcome) => {
    const resolve = waiting.get(inputId);
    waiting.delete(inputId);
    resolve?.(outcome);
  };
  return {
    settle,
    /** The turn is over: a message it never answered was not taken. */
    close: () => {
      for (const inputId of [...waiting.keys()]) {
        settle(inputId, { type: "unsettled" });
      }
    },
    /** Posts the message, unless its turn no longer runs. */
    steer: async ({
      inputId,
      liveTurnId,
      post,
      turnId,
    }: SteerRequest): Promise<SteerOutcome> => {
      if (liveTurnId !== turnId) {
        return liveTurnId === undefined
          ? { type: "unsettled" }
          : { type: "refused", reason: "turn_not_running" };
      }
      const settled = new Promise<SteerOutcome>((resolve) => {
        waiting.set(inputId, resolve);
      });
      const asked = await post();
      // Any other failed request may still have reached the computer: the
      // turn's stream or its end settles the message, never a guess.
      if (Result.isError(asked)) {
        if (
          asked.error._tag === "ApiRequestError" &&
          asked.error.status === STEER_TEXT_REFUSED_STATUS
        ) {
          settle(inputId, { type: "unsettled" });
        }
      } else if (asked.value.type === "refused") {
        settle(inputId, asked.value);
      }
      return await settled;
    },
  };
};
