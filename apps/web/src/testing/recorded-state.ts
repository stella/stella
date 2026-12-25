import { panic } from "better-result";

/**
 * What a test's harness hands out of an effect: a hook's result, a controller.
 * React shows a state before its effects have run, so a text on the page says
 * nothing about what is recorded. There is no way to read the state at once:
 * `read` waits until it is there and `pick` finds in it what it needs.
 */
export const createRecordedState = <State>(name: string) => {
  let recorded: { state: State } | undefined;
  return {
    record: (state: State) => {
      recorded = { state };
    },
    /** The part `pick` returns, once it is neither missing nor a throw. */
    read: async <Part>(
      pick: (state: State) => Part,
    ): Promise<NonNullable<Part>> => {
      // The library binds to the document, which a test file registers first.
      const { waitFor } = await import("@testing-library/react");
      return await waitFor(() => {
        const { state } = recorded ?? panic(`${name} is not recorded yet`);
        return pick(state) ?? panic(`${name} does not have it yet`);
      });
    },
  };
};
