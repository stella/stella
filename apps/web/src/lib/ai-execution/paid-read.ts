import type { QueryFunctionContext } from "@tanstack/react-query";

type PaidReadContext = Pick<QueryFunctionContext, "client">;

/**
 * A query function for a read that starts paid work on the server, such as a
 * model call, whose answer stays right for its key. It hands on no signal:
 * once started, the request finishes and its answer lands in the cache, so
 * leaving the page and coming back never pays for the same answer twice.
 *
 * Every other read takes the query's signal. So does a paid read whose input
 * the person is still changing, as nobody asks for a superseded answer again.
 */
export const finishPaidRead =
  <TData>(read: (context: PaidReadContext) => Promise<TData>) =>
  async ({ client }: PaidReadContext): Promise<TData> =>
    await read({ client });
