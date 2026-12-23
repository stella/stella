import { useRef, useState } from "react";

import { useLatest } from "@stll/ui/effects";

/**
 * Saves one change and says whether the native side took it. It gets the
 * values as shown when it is sent, this change included, so a save that
 * waited never sends what another control showed before it.
 */
type Save<Values> = (values: Values) => Promise<boolean>;

/** Runs a one-off action and says whether the native side took it. */
type Action = () => Promise<boolean>;

/** One write of a control's queue; the first of the queue is in flight. */
type Write<Values> =
  | {
      type: "change";
      /** The values with this change on top; applying it twice changes
       *  nothing. */
      show: (values: Values) => Values;
      save: Save<Values>;
      settled: PromiseWithResolvers<boolean>;
    }
  | {
      type: "action";
      action: Action;
      settled: PromiseWithResolvers<boolean>;
    };

type ShownChange<Values> = {
  show: (values: Values) => Values;
  /** The `version` this change is shown over once it is taken. */
  base: unknown;
  inFlight: boolean;
};

/**
 * The one owner of saving settings controls to the native side.
 *
 * A change shows on its own control at once and is saved; nothing else on the
 * page is disabled or dimmed while it is in flight. Another change to the
 * same control while its save is in flight waits, and only the newest one is
 * saved after it, whether the first was taken or refused. A refused change
 * with nothing newer waiting shows the stored value again and names its
 * control in `failed`, so its section can say so. Changes show in the order
 * they were made, so moves of different list entries stack as made.
 *
 * `saving` says whether a control's change is still being saved, for a
 * change worked out from the stored values, which cannot wait for them and
 * is ignored instead.
 *
 * `stored` is what the native side last reported, and `version` the native
 * answer it was read from: `stored` itself unless it is derived anew on each
 * render. A taken change stays shown until a newer version arrives, so a
 * control never flips back between the answer and the read that confirms it.
 *
 * `act` runs a one-off action, such as removing a list entry or a choice the
 * person confirmed first, and answers with its result. It runs after every
 * change made before it, and a later change to its control waits for it, so
 * what the person did last is what stays. A second press while the same
 * action waits or runs is ignored, and nothing is disabled meanwhile.
 */
export const useSettingChanges = <Values, Control extends string>(
  stored: Values,
  version: unknown = stored,
) => {
  const [shown, setShown] = useState<ReadonlyMap<Control, ShownChange<Values>>>(
    () => new Map(),
  );
  const [failed, setFailed] = useState<Control | null>(null);
  const queues = useRef(new Map<Control, Write<Values>[]>());

  let values = stored;
  for (const { base, inFlight, show } of shown.values()) {
    if (inFlight || base === version) {
      values = show(values);
    }
  }
  // Read by saves sent after this render, never during one.
  const latest = useLatest({ values, version });

  const settle = (control: Control, taken: boolean) =>
    setShown((previous) => {
      const change = previous.get(control);
      if (change === undefined) {
        return previous;
      }
      const next = new Map(previous);
      if (taken) {
        // Shown over what is stored now, until a newer read replaces it.
        const base = latest.current.version;
        next.set(control, { ...change, base, inFlight: false });
      } else {
        next.delete(control);
      }
      return next;
    });

  /** Sends a control's writes one at a time until none is left. */
  const drain = async (control: Control, queue: Write<Values>[]) => {
    for (let write = queue.at(0); write !== undefined; write = queue.at(0)) {
      const sent =
        write.type === "change"
          ? write.save(write.show(latest.current.values))
          : write.action();
      // The next write goes out after this one is answered.
      // oxlint-disable-next-line no-await-in-loop
      const taken = await sent.catch(() => false);
      queue.shift();
      if (!queue.some(({ type }) => type === "change")) {
        if (write.type === "change") {
          settle(control, taken);
        } else if (taken) {
          // The action's answer replaces what the control showed before it.
          settle(control, false);
        }
      }
      if (!taken && queue.length === 0) {
        setFailed(control);
      }
      write.settled.resolve(taken);
    }
    queues.current.delete(control);
  };

  const enqueue = (control: Control, write: Write<Values>) => {
    const queue = queues.current.get(control);
    if (queue !== undefined) {
      queue.push(write);
      return;
    }
    const started = [write];
    queues.current.set(control, started);
    void drain(control, started);
  };

  /** Shows `show` on `control` at once and saves the change with `save`. */
  const change = (
    control: Control,
    show: (values: Values) => Values,
    save: Save<Values>,
  ) => {
    setFailed(null);
    setShown((previous) => {
      // Last in the order, so it shows over every earlier change.
      const next = new Map(previous);
      next.delete(control);
      return next.set(control, { base: version, inFlight: true, show });
    });
    const newest = queues.current.get(control)?.slice(1).at(-1);
    if (newest?.type === "change") {
      // It has not been sent: the newer change takes its place.
      newest.show = show;
      newest.save = save;
      return;
    }
    enqueue(control, {
      type: "change",
      show,
      save,
      settled: Promise.withResolvers<boolean>(),
    });
  };

  /** Runs `action` unless the same one is still waiting or running. */
  const act = async (control: Control, action: Action) => {
    if (queues.current.get(control)?.some(({ type }) => type === "action")) {
      return false;
    }
    setFailed(null);
    const earlier = [...queues.current.values()]
      .flat()
      .filter(({ type }) => type === "change")
      .map(async ({ settled }) => await settled.promise);
    const settled = Promise.withResolvers<boolean>();
    enqueue(control, {
      type: "action",
      action:
        earlier.length === 0
          ? action
          : async () => {
              await Promise.all(earlier);
              return await action();
            },
      settled,
    });
    return await settled.promise;
  };

  /** Whether `control` has a change or an action still being saved. */
  const saving = (control: Control) => queues.current.has(control);

  return {
    act,
    change,
    clearFailure: () => setFailed(null),
    failed,
    saving,
    values,
  };
};
