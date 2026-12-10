import { useRef, useState } from "react";

/** Saves one change and says whether the native side took it. */
type Save = () => Promise<boolean>;

type ShownChange<Values> = {
  /** The stored values with this change on top. */
  show: (values: Values) => Values;
  /** The stored values the change was made over. */
  base: Values;
  inFlight: boolean;
};

/**
 * The one owner of saving settings controls to the native side.
 *
 * A change shows on its own control at once and is saved; nothing else on the
 * page is disabled or dimmed while it is in flight. Another change to the
 * same control while its save is in flight waits, and only the newest one is
 * saved after it. A refused change shows the stored value again and names
 * its control in `failed`, so its section can say so.
 *
 * `stored` is what the native side last reported. A taken change stays shown
 * until a newer `stored` arrives, so a control never flips back between the
 * answer and the read that confirms it.
 *
 * `act` runs a one-off action, such as removing a list entry or opening a
 * folder: a second press while the same action runs is ignored, and nothing
 * is disabled meanwhile.
 */
export const useSettingChanges = <Values, Control extends string>(
  stored: Values,
) => {
  const [shown, setShown] = useState<ReadonlyMap<Control, ShownChange<Values>>>(
    () => new Map(),
  );
  const [failed, setFailed] = useState<Control | null>(null);
  // The newest change waiting behind each control's save in flight.
  const waiting = useRef(new Map<Control, Save | null>());
  const acting = useRef(new Set<Control>());

  let values = stored;
  for (const { base, inFlight, show } of shown.values()) {
    if (inFlight || base === stored) {
      values = show(values);
    }
  }

  const settle = (control: Control, taken: boolean) =>
    setShown((previous) => {
      const change = previous.get(control);
      if (change === undefined) {
        return previous;
      }
      const next = new Map(previous);
      if (taken) {
        next.set(control, { ...change, inFlight: false });
      } else {
        next.delete(control);
      }
      return next;
    });

  const run = async (control: Control, save: Save) => {
    waiting.current.set(control, null);
    const taken = await save().catch(() => false);
    const next = waiting.current.get(control) ?? null;
    if (taken && next !== null) {
      await run(control, next);
      return;
    }
    waiting.current.delete(control);
    settle(control, taken);
    if (!taken) {
      setFailed(control);
    }
  };

  /** Shows `show` on `control` at once and saves the change with `save`. */
  const change = (
    control: Control,
    show: (values: Values) => Values,
    save: Save,
  ) => {
    setFailed(null);
    setShown((previous) =>
      new Map(previous).set(control, { base: stored, inFlight: true, show }),
    );
    if (waiting.current.has(control)) {
      waiting.current.set(control, save);
      return;
    }
    void run(control, save);
  };

  /** Runs `action` unless the same one is still running. */
  const act = async (control: Control, action: Save) => {
    if (acting.current.has(control)) {
      return false;
    }
    acting.current.add(control);
    setFailed(null);
    const taken = await action().catch(() => false);
    acting.current.delete(control);
    if (!taken) {
      setFailed(control);
    }
    return taken;
  };

  return { act, change, clearFailure: () => setFailed(null), failed, values };
};
