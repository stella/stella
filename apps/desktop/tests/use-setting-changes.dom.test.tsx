import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useSettingChanges } = await import("../src/shared/use-setting-changes");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

type Settings = { capture: boolean; retention: string };

type HeldSave = PromiseWithResolvers<boolean> & {
  label: string;
  sent: Settings;
};

/** Saves the test answers, recording what each one was sent. */
const heldSaves = () => {
  const calls: HeldSave[] = [];
  const save = (label: string) => async (sent: Settings) => {
    const call = { ...Promise.withResolvers<boolean>(), label, sent };
    calls.push(call);
    return await call.promise;
  };
  const answer = async (taken: boolean) => {
    const call = calls.shift();
    if (call === undefined) {
      throw new TypeError("No save is waiting for an answer");
    }
    await act(async () => {
      call.resolve(taken);
      await call.promise;
    });
  };
  const labels = () => calls.map(({ label }) => label);
  return { answer, calls, labels, save };
};

const STORED: Settings = { capture: true, retention: "month" };

const render = (stored: Settings) =>
  renderHook(
    ({ settings }: { settings: Settings }) =>
      useSettingChanges<Settings, keyof Settings>(settings),
    { initialProps: { settings: stored } },
  );

type Hook = ReturnType<typeof render>;
type Saves = ReturnType<typeof heldSaves>;

const setCapture = (hook: Hook, saves: Saves, capture: boolean) => {
  act(() => {
    hook.result.current.change(
      "capture",
      (shown) => ({ ...shown, capture }),
      saves.save(`capture ${String(capture)}`),
    );
  });
};

const setRetention = (hook: Hook, saves: Saves, retention: string) => {
  act(() => {
    hook.result.current.change(
      "retention",
      (shown) => ({ ...shown, retention }),
      saves.save(retention),
    );
  });
};

test("a change shows at once and stays shown until a newer stored value arrives", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setCapture(hook, saves, false);
  expect(hook.result.current.values).toEqual({
    capture: false,
    retention: "month",
  });

  await saves.answer(true);
  // Taken, but the stored value has not been read again yet.
  expect(hook.result.current.values.capture).toBe(false);
  expect(hook.result.current.failed).toBeNull();

  // The read that follows decides from then on, even when another window
  // changed it back meanwhile.
  hook.rerender({ settings: { ...STORED } });
  expect(hook.result.current.values.capture).toBe(true);
});

test("a refused change goes back to the stored value and names its control", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setRetention(hook, saves, "week");
  expect(hook.result.current.values.retention).toBe("week");

  await saves.answer(false);
  expect(hook.result.current.values.retention).toBe("month");
  expect(hook.result.current.failed).toBe("retention");
});

test("changes to one control are saved one at a time, skipping to the newest", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  for (const retention of ["week", "year", "day"]) {
    setRetention(hook, saves, retention);
  }
  expect(saves.labels()).toEqual(["week"]);
  expect(hook.result.current.values.retention).toBe("day");

  await saves.answer(true);
  // "year" was overtaken while it waited, so only "day" follows.
  expect(saves.labels()).toEqual(["day"]);
  expect(saves.calls[0]?.sent.retention).toBe("day");
  expect(hook.result.current.values.retention).toBe("day");
  await saves.answer(true);
  expect(saves.calls).toHaveLength(0);
  expect(hook.result.current.values.retention).toBe("day");
});

test("different controls save side by side", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setCapture(hook, saves, false);
  setRetention(hook, saves, "year");
  expect(saves.labels()).toEqual(["capture false", "year"]);
  expect(hook.result.current.values).toEqual({
    capture: false,
    retention: "year",
  });
  await saves.answer(false);
  expect(hook.result.current.values).toEqual({
    capture: true,
    retention: "year",
  });
  await saves.answer(true);
  expect(hook.result.current.failed).toBe("capture");
});

test("a save that waited sends what every control shows when it is sent", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setCapture(hook, saves, false);
  setCapture(hook, saves, true);
  setRetention(hook, saves, "year");
  expect(saves.calls[0]?.sent).toEqual({ capture: false, retention: "month" });
  await saves.answer(true);
  // Each save sends everything as shown when it was sent: the waiting
  // capture change carries the retention chosen meanwhile, and never the
  // capture value from before it.
  expect(saves.calls.map(({ label, sent }) => [label, sent])).toEqual([
    ["year", { capture: true, retention: "year" }],
    ["capture true", { capture: true, retention: "year" }],
  ]);
});

test("a taken change stays shown over a read that landed while it saved", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setCapture(hook, saves, false);
  // Another control's read lands while the save is in flight.
  hook.rerender({ settings: { ...STORED, retention: "year" } });
  await saves.answer(true);
  expect(hook.result.current.values).toEqual({
    capture: false,
    retention: "year",
  });
});

test("a refused save still sends the newest change waiting behind it", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setRetention(hook, saves, "week");
  setRetention(hook, saves, "year");
  await saves.answer(false);
  // The newer choice supersedes the refused one: it is shown and sent.
  expect(saves.labels()).toEqual(["year"]);
  expect(hook.result.current.values.retention).toBe("year");
  expect(hook.result.current.failed).toBeNull();
  await saves.answer(false);
  expect(hook.result.current.values.retention).toBe("month");
  expect(hook.result.current.failed).toBe("retention");
});

test("changes show in the order they were made, across controls", () => {
  const saves = heldSaves();
  type Order = { order: string[] };
  const hook = renderHook(() =>
    useSettingChanges<Order, "a" | "b">({ order: ["a", "b"] }),
  );
  // Moves one entry to a place in the list, as a group move does.
  const move = (id: "a" | "b", index: number) => {
    act(() => {
      hook.result.current.change(
        id,
        (shown) => {
          const rest = shown.order.filter((entry) => entry !== id);
          return {
            order: [...rest.slice(0, index), id, ...rest.slice(index)],
          };
        },
        async () => await saves.save(id)(STORED),
      );
    });
  };
  move("a", 1);
  expect(hook.result.current.values.order).toEqual(["b", "a"]);
  move("b", 1);
  expect(hook.result.current.values.order).toEqual(["a", "b"]);
  move("a", 1);
  expect(hook.result.current.values.order).toEqual(["b", "a"]);
});

test("a control says whether its change is still being saved", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  expect(hook.result.current.saving("retention")).toBe(false);
  setRetention(hook, saves, "week");
  expect(hook.result.current.saving("retention")).toBe(true);
  expect(hook.result.current.saving("capture")).toBe(false);
  await saves.answer(true);
  expect(hook.result.current.saving("retention")).toBe(false);
});

test("an action pressed again while it runs is ignored", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  const action = async () => await saves.save("action")(STORED);
  let first: Promise<boolean> | undefined;
  let second: Promise<boolean> | undefined;
  act(() => {
    first = hook.result.current.act("capture", action);
    second = hook.result.current.act("capture", action);
  });
  expect(saves.calls).toHaveLength(1);
  expect(await second).toBe(false);
  await saves.answer(true);
  expect(await first).toBe(true);
  expect(hook.result.current.failed).toBeNull();
});

const confirmRetention = (hook: Hook, saves: Saves, retention: string) => {
  const confirmed: { answer?: Promise<boolean> } = {};
  act(() => {
    confirmed.answer = hook.result.current.act(
      "retention",
      async () => await saves.save(`confirmed ${retention}`)(STORED),
    );
  });
  return confirmed;
};

test("a confirmed choice is written after the changes made before it, and stays", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setRetention(hook, saves, "quarter");
  setRetention(hook, saves, "year");
  const confirmed = confirmRetention(hook, saves, "week");
  // Never beside the write that is still running.
  expect(saves.labels()).toEqual(["quarter"]);
  await saves.answer(true);
  expect(saves.labels()).toEqual(["year"]);
  await saves.answer(true);
  expect(saves.labels()).toEqual(["confirmed week"]);
  hook.rerender({ settings: { ...STORED, retention: "week" } });
  await saves.answer(true);
  expect(await confirmed.answer).toBe(true);
  expect(saves.calls).toHaveLength(0);
  expect(hook.result.current.values.retention).toBe("week");
  expect(hook.result.current.failed).toBeNull();
});

test("a refused confirmed choice leaves the last change that was taken", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setRetention(hook, saves, "year");
  const confirmed = confirmRetention(hook, saves, "week");
  await saves.answer(true);
  await saves.answer(false);
  expect(await confirmed.answer).toBe(false);
  expect(hook.result.current.values.retention).toBe("year");
  expect(hook.result.current.failed).toBe("retention");
});

test("a change made after a confirmed choice waits for it", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  const confirmed = confirmRetention(hook, saves, "week");
  setRetention(hook, saves, "year");
  expect(saves.labels()).toEqual(["confirmed week"]);
  await saves.answer(true);
  expect(await confirmed.answer).toBe(true);
  expect(saves.labels()).toEqual(["year"]);
  expect(hook.result.current.values.retention).toBe("year");
  await saves.answer(true);
  expect(hook.result.current.values.retention).toBe("year");
});

test("an action never waits for a save of an unrelated control", async () => {
  const saves = heldSaves();
  const hook = render(STORED);
  setCapture(hook, saves, false);
  const capture = saves.calls.shift();
  const confirmed = confirmRetention(hook, saves, "week");
  expect(saves.labels()).toEqual(["confirmed week"]);
  await saves.answer(true);
  expect(await confirmed.answer).toBe(true);
  expect(hook.result.current.saving("capture")).toBe(true);
  expect(hook.result.current.saving("retention")).toBe(false);
  capture?.resolve(true);
});

test("controls that name one queue keep their order, and fail on their own", async () => {
  const saves = heldSaves();
  const hook = renderHook(() =>
    useSettingChanges<Settings, keyof Settings>(STORED, {
      queueOf: () => "both",
    }),
  );
  setCapture(hook, saves, false);
  setCapture(hook, saves, true);
  const confirmed = confirmRetention(hook, saves, "week");
  setCapture(hook, saves, false);
  expect(hook.result.current.saving("retention")).toBe(true);
  await saves.answer(true);
  // The second capture change was overtaken before it was sent.
  expect(saves.labels()).toEqual(["confirmed week"]);
  await saves.answer(false);
  expect(await confirmed.answer).toBe(false);
  expect(hook.result.current.failed).toBe("retention");
  expect(hook.result.current.saving("retention")).toBe(false);
  expect(saves.labels()).toEqual(["capture false"]);
  await saves.answer(true);
  expect(hook.result.current.values.capture).toBe(false);
});
