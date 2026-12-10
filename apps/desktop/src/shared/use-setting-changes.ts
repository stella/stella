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

type Change<Values> = {
  /** The values with this change on top; applying it twice changes nothing. */
  show: (values: Values) => Values;
  save: Save<Values>;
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
 * `act` runs a one-off action, such as removing a list entry or opening a
 * folder: a second press while the same action runs is ignored, and nothing
 * is disabled meanwhile.
 */
export const useSettingChanges = <Values, Control extends string>(
  stored: Values,
  version: unknown = stored,
) => {
  const [shown, setShown] = useState<ReadonlyMap<Control, ShownChange<Values>>>(
    () => new Map(),
  );
  const [failed, setFailed] = useState<Control | null>(null);
  // The newest change waiting behind each control's save in flight.
  const waiting = useRef(new Map<Control, Change<Values> | null>());
  const acting = useRef(new Set<Control>());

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

  const run = async (control: Control, { save, show }: Change<Values>) => {
    waiting.current.set(control, null);
    const taken = await save(show(latest.current.values)).catch(() => false);
    const next = waiting.current.get(control) ?? null;
    if (next !== null) {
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
    save: Save<Values>,
  ) => {
    setFailed(null);
    setShown((previous) => {
      // Last in the order, so it shows over every earlier change.
      const next = new Map(previous);
      next.delete(control);
      return next.set(control, { base: version, inFlight: true, show });
    });
    if (waiting.current.has(control)) {
      waiting.current.set(control, { save, show });
      return;
    }
    void run(control, { save, show });
  };

  /** Runs `action` unless the same one is still running. */
  const act = async (control: Control, action: Action) => {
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

  /** Whether `control` has a change still being saved. */
  const saving = (control: Control) => waiting.current.has(control);

  return {
    act,
    change,
    clearFailure: () => setFailed(null),
    failed,
    saving,
    values,
  };
};
