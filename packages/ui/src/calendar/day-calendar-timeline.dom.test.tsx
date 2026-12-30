import { act } from "react";
import { createRoot } from "react-dom/client";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  DayCalendarTimeline,
  type TimelineBlock,
} from "./day-calendar-timeline";
import type { DayCalendarRange } from "./day-calendar.logic";

let previousActEnvironment: unknown;

beforeAll(() => {
  GlobalRegistrator.register();
  previousActEnvironment = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterAll(async () => {
  if (previousActEnvironment === undefined) {
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  } else {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  }
  await unregisterDomEnvironment();
});

const range = (start: number, end: number) => ({
  startMs: start * 60_000,
  endMs: end * 60_000,
});
const render = async () => {
  const edits: { id: string; range: DayCalendarRange }[] = [];
  const opened: string[] = [];
  const blocks: TimelineBlock[] = [
    {
      id: "lease",
      matter: null,
      accessibleLabel: "Lease 09:00 to 09:42",
      state: "draft",
      ...range(540, 582),
    },
    {
      id: "schedule",
      matter: null,
      accessibleLabel: "Schedule 09:32 to 10:20",
      state: "final",
      ...range(572, 620),
    },
  ];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <DayCalendarTimeline
        header="Worked"
        day={range(0, 1440)}
        view={range(540, 660)}
        stepMinutes={5}
        rows={blocks.map((block) => ({
          id: block.id,
          content: block.id,
          blocks: [block],
        }))}
        formatTick={String}
        formatRange={(r) => String((r.endMs - r.startMs) / 60_000)}
        onEdit={(id, interval) => {
          edits.push({ id, range: interval });
        }}
        onOpen={(id) => {
          opened.push(id);
        }}
      />,
    ),
  );
  const [draft, saved] = container.querySelectorAll("button");
  if (!draft?.parentElement || !saved) {
    throw new Error("Missing timeline buttons");
  }
  draft.setPointerCapture = () => undefined;
  draft.parentElement.getBoundingClientRect = () => new DOMRect(0, 0, 240, 64);
  draft.getBoundingClientRect = () => new DOMRect(0, 0, 84, 26);
  const pointer = async (type: string, clientX: number) => {
    await act(async () => {
      draft.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          button: 0,
          clientX,
          pointerId: 1,
        }),
      );
    });
  };
  const key = async (
    target: HTMLElement,
    value: string,
    options: KeyboardEventInit = {},
  ) => {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: value, ...options }),
      );
    });
  };
  const cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return { draft, saved, key, pointer, edits, opened, cleanup, container };
};

test("a pull previews the range and commits only on release, even over saved time", async () => {
  const { draft, pointer, edits, cleanup, container } = await render();
  try {
    await pointer("pointerdown", 82);
    await pointer("pointermove", 122);
    expect(edits).toHaveLength(0);
    expect(container.textContent).toContain("62");
    await pointer("pointerup", 122);
    expect(edits).toEqual([{ id: "lease", range: range(540, 602) }]);
    await pointer("pointerdown", 2);
    await pointer("pointerup", -58);
    expect(edits.at(-1)).toEqual({ id: "lease", range: range(510, 582) });
    expect(draft.getAttribute("aria-label")).toContain("Lease");
  } finally {
    await cleanup();
  }
});

test("cancelled drags leave no change, and a press opens the line", async () => {
  const { draft, key, pointer, edits, opened, cleanup } = await render();
  try {
    for (const type of ["pointercancel", "lostpointercapture", "Escape"]) {
      await pointer("pointerdown", 42);
      await pointer("pointermove", 62);
      if (type === "Escape") {
        await key(draft, type);
      } else {
        await pointer(type, 62);
      }
      await pointer("pointerup", 62);
    }
    expect(edits).toEqual([]);
    await pointer("pointerdown", 42);
    await pointer("pointerup", 42);
    expect(opened).toEqual(["lease"]);
    await pointer("pointerdown", 42);
    await pointer("pointerup", 62);
    expect(edits).toEqual([{ id: "lease", range: range(550, 592) }]);
  } finally {
    await cleanup();
  }
});

test("arrow keys move the line or either end and leave saved time unchanged", async () => {
  const { draft, saved, key, edits, cleanup } = await render();
  try {
    await key(draft, "ArrowRight");
    await key(draft, "ArrowLeft", { shiftKey: true });
    await key(draft, "ArrowRight", { altKey: true });
    await key(saved, "ArrowRight");
    expect(edits.map((edit) => edit.range)).toEqual([
      range(545, 587),
      range(535, 582),
      range(540, 587),
    ]);
  } finally {
    await cleanup();
  }
});
