import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { ApiRequestError } from "./api-request";
import { createTurnSteers } from "./turn-steers";

const TURN = "turn-one";
const queued = Result.ok({ type: "queued" as const });
const failed = (status: number) =>
  Result.err(new ApiRequestError({ message: "failed", status }));

/** A phone reading `TURN`, and the posts it made. */
const reading = () => {
  let live: string | undefined = TURN;
  const posts: string[] = [];
  const steers = createTurnSteers();
  return {
    posts,
    steers,
    /** The turn ends, and `next` runs after it. */
    end: (next?: string) => {
      live = undefined;
      steers.close();
      live = next;
    },
    send: async (
      post: () => Promise<
        ReturnType<typeof failed> | typeof queued
      > = async () => await Promise.resolve(queued),
    ) =>
      await steers.steer({
        inputId: "input",
        liveTurnId: live,
        turnId: TURN,
        post: async () => {
          posts.push(TURN);
          return await post();
        },
      }),
  };
};

describe("a message handed to a running turn", () => {
  test("is settled at once when its turn is already over", async () => {
    const { end, posts, send } = reading();
    end();
    expect(await send(async () => await Promise.resolve(failed(408)))).toEqual({
      type: "unsettled",
    });
    expect(posts).toEqual([]);
  });

  test("never waits on a later turn than the one it was sent to", async () => {
    const { end, posts, send } = reading();
    end("turn-two");
    expect(await send()).toEqual({
      type: "refused",
      reason: "turn_not_running",
    });
    expect(posts).toEqual([]);
  });

  test("comes back when the turn ends, though its request failed before or after", async () => {
    for (const order of ["request first", "turn first"] as const) {
      const { end, send } = reading();
      const answered = Promise.withResolvers<ReturnType<typeof failed>>();
      const outcome = send(async () => await answered.promise);
      if (order === "turn first") {
        end();
        answered.resolve(failed(408));
      } else {
        answered.resolve(failed(408));
        await answered.promise;
        end();
      }
      expect(await outcome).toEqual({ type: "unsettled" });
    }
  });

  test("is settled by the turn's word, or by a refusal of its words", async () => {
    const { send, steers } = reading();
    const taken = send();
    steers.settle("input", { type: "steered" });
    expect(await taken).toEqual({ type: "steered" });
    expect(await send(async () => await Promise.resolve(failed(422)))).toEqual({
      type: "unsettled",
    });
  });
});
