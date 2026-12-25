import { panic } from "better-result";

/**
 * What a test's harness hands out of an effect: a hook's result, a controller.
 * React shows a state before its effects have run, so a text on the page says
 * nothing about what is recorded, and the newest record may still be the one
 * from before an action. So nothing here reads the state at once: `read` waits
 * for the first state, and `after` for one recorded since an action began.
 *
 * `pick` finds in the state what the test needs. It is asked again until that
 * is there, so it only looks: a pick that makes the harness record is refused.
 */
export const createRecordedState = <State>(name: string) => {
  let recorded: { state: State } | undefined;
  let records = 0;
  let isFirstRead = true;

  type Look<Part> = (state: State) => Part;

  /** The part `pick` returns, once it is neither missing nor a throw. */
  const pickAfter = async <Part>(
    seen: number,
    pick: Look<Part>,
  ): Promise<NonNullable<Part>> => {
    // The library binds to the document, which a test file registers first.
    const { waitFor } = await import("@testing-library/react");
    let recordsByPick = 0;
    const part = await waitFor(() => {
      if (recordsByPick > 0) {
        return undefined;
      }
      if (recorded === undefined || records === seen) {
        return panic(`${name} is not recorded yet`);
      }
      const before = records;
      try {
        return pick(recorded.state) ?? panic(`${name} does not have it yet`);
      } finally {
        recordsByPick = records - before;
      }
    });
    return recordsByPick > 0 || part === undefined
      ? panic(`${name} changed while it was read: act in \`after\`'s action`)
      : part;
  };

  return {
    record: (state: State) => {
      recorded = { state };
      records += 1;
    },
    /** From the first state on. What an action changes is read with `after`. */
    read: async <Part>(pick: Look<Part>): Promise<NonNullable<Part>> => {
      if (!isFirstRead) {
        return panic(`${name} was read before: read a change with \`after\``);
      }
      isFirstRead = false;
      return await pickAfter(0, pick);
    },
    /** Runs `action`, and reads only what is recorded from its start on. */
    after: async <Part>(
      action: () => unknown,
      pick: Look<Part>,
    ): Promise<NonNullable<Part>> => {
      isFirstRead = false;
      const seen = records;
      await action();
      return await pickAfter(seen, pick);
    },
  };
};
