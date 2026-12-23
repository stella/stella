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

/** One write in a queue; the first of the queue is in flight. */
type Write<Values, Control> =
  | {
      type: "change";
      control: Control;
      /** The values with this change on top; applying it twice changes
       *  nothing. */
      show: (values: Values) => Values;
      save: Save<Values>;
    }
  | {
      type: "action";
      control: Control;
      action: Action;
      answer: (taken: boolean) => void;
    };

type SettingChangesOptions<Control> = {
  /** The native answer `stored` was read from, where `stored` is derived anew
   *  on each render. */
  version?: unknown;
  /** Names the queue a control's writes go through: its own unless given.
   *  Controls that write the same stored thing name the same one. */
  queueOf?: (control: Control) => string;
};

type ShownChange<Values> = {
  show: (values: Values) => Values;
  /** The `version` this change is shown over once it is taken. */
  base: unknown;
  inFlight: boolean;
};

type ValuesShownOptions<Values, Control> = {
  shown: ReadonlyMap<Control, ShownChange<Values>>;
  stored: Values;
  version: unknown;
};

const valuesShown = <Values, Control>({
  shown,
  stored,
  version,
}: ValuesShownOptions<Values, Control>) => {
  let values = stored;
  for (const { base, inFlight, show } of shown.values()) {
    if (inFlight || base === version) {
      values = show(values);
    }
  }
  return values;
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
 * person confirmed first, and answers with its result. It takes its place in
 * the queue behind the changes made before it, so what the person did last is
 * what stays. A second press while the same action waits or runs is ignored,
 * and nothing is disabled meanwhile.
 *
 * Writes keep their order within a queue only: a save that never answers holds
 * up what touches the same stored thing and nothing else.
 */
export const useSettingChanges = <Values, Control extends string>(
  stored: Values,
  {
    queueOf = (control) => control,
    version = stored,
  }: SettingChangesOptions<Control> = {},
) => {
  const [shown, setShown] = useState<ReadonlyMap<Control, ShownChange<Values>>>(
    () => new Map(),
  );
  const [failed, setFailed] = useState<Control | null>(null);
  const queues = useRef(new Map<string, Write<Values, Control>[]>());

  // The newest shown changes, ahead of the render that shows them: the next
  // write of a queue goes out before it.
  const newest = useRef(shown);
  const showChanges = (next: ReadonlyMap<Control, ShownChange<Values>>) => {
    newest.current = next;
    setShown(next);
  };
  const values = valuesShown({ shown, stored, version });
  const latest = useLatest({ stored, version });

  const settle = (control: Control, taken: boolean) => {
    const settled = newest.current.get(control);
    if (settled === undefined) {
      return;
    }
    const next = new Map(newest.current);
    if (taken) {
      // Shown over what is stored now, until a newer read replaces it.
      const base = latest.current.version;
      next.set(control, { ...settled, base, inFlight: false });
    } else {
      next.delete(control);
    }
    showChanges(next);
  };

  /** Sends a queue's writes one at a time until none is left. */
  const drain = async (name: string, queue: Write<Values, Control>[]) => {
    for (let write = queue.at(0); write !== undefined; write = queue.at(0)) {
      const { control } = write;
      const sent =
        write.type === "change"
          ? write.save(
              write.show(
                valuesShown({ ...latest.current, shown: newest.current }),
              ),
            )
          : write.action();
      // The next write goes out after this one is answered.
      const taken = await sent.catch(() => false);
      queue.shift();
      const later = queue.filter((next) => next.control === control);
      // A taken action's answer replaces what the control showed before it.
      if (
        (write.type === "change" || taken) &&
        !later.some(({ type }) => type === "change")
      ) {
        settle(control, write.type === "change" && taken);
      }
      if (!taken && later.length === 0) {
        setFailed(control);
      }
      if (write.type === "action") {
        write.answer(taken);
      }
    }
    queues.current.delete(name);
  };

  const enqueue = (write: Write<Values, Control>) => {
    const name = queueOf(write.control);
    const queue = queues.current.get(name);
    if (queue === undefined) {
      const started = [write];
      queues.current.set(name, started);
      void drain(name, started);
      return;
    }
    // A newer change overtakes one of its control that was not sent yet.
    const overtaken =
      write.type === "change"
        ? queue.findIndex(
            ({ control, type }, index) =>
              index > 0 && type === "change" && control === write.control,
          )
        : -1;
    if (overtaken !== -1) {
      queue.splice(overtaken, 1);
    }
    queue.push(write);
  };

  const queued = (control: Control) =>
    (queues.current.get(queueOf(control)) ?? []).filter(
      (write) => write.control === control,
    );

  /** Shows `show` on `control` at once and saves the change with `save`. */
  const change = (
    control: Control,
    show: (values: Values) => Values,
    save: Save<Values>,
  ) => {
    setFailed(null);
    // Last in the order, so it shows over every earlier change.
    const next = new Map(newest.current);
    next.delete(control);
    showChanges(next.set(control, { base: version, inFlight: true, show }));
    enqueue({ type: "change", control, save, show });
  };

  /** Runs `action` unless the same one is still waiting or running. */
  const act = async (control: Control, action: Action) => {
    if (queued(control).some(({ type }) => type === "action")) {
      return false;
    }
    setFailed(null);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    enqueue({ type: "action", action, answer: resolve, control });
    return await promise;
  };

  /** Whether `control` has a change or an action still being saved. */
  const saving = (control: Control) => queued(control).length > 0;

  return {
    act,
    change,
    clearFailure: () => setFailed(null),
    failed,
    saving,
    values,
  };
};
