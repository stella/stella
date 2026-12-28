import { act } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import {
  type OutlineItem,
  OutlineRail,
  type OutlineRailTrigger,
} from "./outline-rail";

const OUTLINE_LABELS = {
  expand: (entry: string) => `Expand ${entry}`,
  collapse: (entry: string) => `Collapse ${entry}`,
};

const items = [
  { id: "introduction", label: "Introduction", level: 1 },
  { id: "analysis", label: "Analysis", level: 1 },
] satisfies OutlineItem[];

let previousActEnvironment: unknown;

beforeAll(() => {
  GlobalRegistrator.register();
  previousActEnvironment = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterAll(async () => {
  if (previousActEnvironment === undefined) {
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  } else {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  }
  await unregisterDomEnvironment();
});

const renderOutline = async (presentation: "popover" | "rail" = "popover") => {
  const container = document.createElement("div");
  const scrollContainer = document.createElement("div");
  document.body.append(container, scrollContainer);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OutlineRail
        labels={OUTLINE_LABELS}
        ariaLabel="Document outline"
        items={items}
        onJump={() => undefined}
        presentation={presentation}
        resolvePct={(id) => (id === "introduction" ? 10 : 80)}
        scrollContainerRef={{ current: scrollContainer }}
      />,
    );
  });
  return { container, root, scrollContainer };
};

// React derives mouseenter from a mouseover whose related target is outside.
const hover = async (target: HTMLElement | null | undefined) => {
  await act(async () => {
    target?.dispatchEvent(
      new MouseEvent("mouseover", {
        bubbles: true,
        relatedTarget: document.body,
      }),
    );
  });
};

const cleanup = async (
  root: Root,
  container: HTMLElement,
  scrollContainer: HTMLElement,
) => {
  await act(async () => root.unmount());
  container.remove();
  scrollContainer.remove();
};

test("popover renders no outline toggle button", async () => {
  const rendered = await renderOutline();
  try {
    expect(
      rendered.container.querySelector('button[aria-label="Document outline"]'),
    ).toBeNull();
  } finally {
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("focusing a tick opens the popover", async () => {
  const rendered = await renderOutline();
  try {
    const ticks = rendered.container.querySelector<HTMLElement>(
      "[data-outline-ticks]",
    );
    const tick = ticks?.querySelector<HTMLButtonElement>("button");
    expect(ticks).not.toBeNull();
    expect(tick).not.toBeNull();
    expect(ticks?.hasAttribute("aria-controls")).toBe(false);
    expect(tick?.getAttribute("aria-controls")).toBe(
      rendered.container.querySelector("nav")?.id,
    );
    await act(async () => tick?.focus());
    expect(tick?.getAttribute("aria-expanded")).toBe("true");
  } finally {
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("Escape closes the popover and restores focus to its tick", async () => {
  const rendered = await renderOutline();
  try {
    const ticks = rendered.container.querySelector<HTMLElement>(
      "[data-outline-ticks]",
    );
    const tick = ticks?.querySelector<HTMLButtonElement>("button");
    const panel = rendered.container.querySelector<HTMLElement>("nav");
    const panelButton = panel?.querySelector<HTMLButtonElement>("button");
    await act(async () => tick?.focus());
    await act(async () => panelButton?.focus());
    await act(async () => {
      panelButton?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });
    expect(tick?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(tick ?? null);
  } finally {
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("moving focus outside the rail closes the popover", async () => {
  const rendered = await renderOutline();
  const outside = document.createElement("button");
  document.body.append(outside);
  try {
    const ticks = rendered.container.querySelector<HTMLElement>(
      "[data-outline-ticks]",
    );
    const tick = ticks?.querySelector<HTMLButtonElement>("button");
    await act(async () => tick?.focus());
    await act(async () => outside.focus());
    expect(tick?.getAttribute("aria-expanded")).toBe("false");
  } finally {
    outside.remove();
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("rail presentation remains a host-owned tick strip", async () => {
  const rendered = await renderOutline("rail");
  try {
    const group = rendered.container.querySelector('[role="group"]');
    const ticks = rendered.container.querySelector("[data-outline-ticks]");
    expect(group?.getAttribute("aria-label")).toBe("Document outline");
    expect(ticks).not.toBeNull();
    expect(ticks?.hasAttribute("aria-controls")).toBe(false);
    expect(ticks?.querySelector("button")?.hasAttribute("aria-controls")).toBe(
      false,
    );
    expect(rendered.container.querySelector("nav")).toBeNull();
  } finally {
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("leaving the rail from inside the panel closes the popover", async () => {
  const rendered = await renderOutline();
  const outside = document.createElement("button");
  document.body.append(outside);
  try {
    const ticks = rendered.container.querySelector<HTMLElement>(
      "[data-outline-ticks]",
    );
    const tick = ticks?.querySelector<HTMLButtonElement>("button");
    const panelButton = rendered.container
      .querySelector<HTMLElement>("nav")
      ?.querySelector<HTMLButtonElement>("button");
    await act(async () => tick?.focus());
    await act(async () => panelButton?.focus());
    expect(tick?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => outside.focus());
    expect(tick?.getAttribute("aria-expanded")).toBe("false");
  } finally {
    outside.remove();
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("the tick strip opens the panel only when the pointer rests on it", async () => {
  const rendered = await renderOutline();
  const outside = document.createElement("div");
  document.body.append(outside);
  jest.useFakeTimers();
  try {
    const strip = rendered.container.querySelector<HTMLElement>(
      "[data-outline-ticks]",
    );
    const tick = strip?.querySelector<HTMLButtonElement>("button");
    const leave = () =>
      strip?.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: outside }),
      );

    // Crossing the strip on the way elsewhere opens nothing, then or later.
    await hover(strip);
    await act(async () => {
      jest.advanceTimersByTime(60);
      leave();
      jest.advanceTimersByTime(500);
    });
    expect(tick?.getAttribute("aria-expanded")).toBe("false");

    // Resting on it does.
    await hover(strip);
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(tick?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(tick?.getAttribute("aria-expanded")).toBe("true");
  } finally {
    restoreRealTimers();
    outside.remove();
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("focus inside a hover-opened panel holds it open after the pointer leaves", async () => {
  const rendered = await renderOutline();
  const outside = document.createElement("div");
  document.body.append(outside);
  try {
    const tick = rendered.container.querySelector<HTMLButtonElement>(
      "[data-outline-ticks] button",
    );
    const panel = rendered.container.querySelector<HTMLElement>("nav");
    const panelButton = panel?.querySelector<HTMLButtonElement>("button");
    await hover(panel);
    await act(async () => panelButton?.focus());
    expect(document.activeElement).toBe(panelButton ?? null);
    jest.useFakeTimers();
    try {
      await act(async () => {
        panel?.dispatchEvent(
          new MouseEvent("mouseout", { bubbles: true, relatedTarget: outside }),
        );
        // Past the hover close delay.
        jest.advanceTimersByTime(200);
      });
    } finally {
      restoreRealTimers();
    }
    expect(tick?.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.hasAttribute("inert")).toBe(false);
  } finally {
    outside.remove();
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("Escape from a panel opened without a focused tick lands on a tick", async () => {
  const rendered = await renderOutline();
  try {
    const ticks = rendered.container.querySelectorAll<HTMLButtonElement>(
      "[data-outline-ticks] button",
    );
    const panel = rendered.container.querySelector<HTMLElement>("nav");
    const panelButton = panel?.querySelector<HTMLButtonElement>("button");
    await hover(panel);
    await act(async () => panelButton?.focus());
    expect(document.activeElement).toBe(panelButton ?? null);
    await act(async () => {
      panelButton?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });
    expect([...ticks].some((tick) => tick === document.activeElement)).toBe(
      true,
    );
    expect(ticks[0]?.getAttribute("aria-expanded")).toBe("false");
  } finally {
    await cleanup(rendered.root, rendered.container, rendered.scrollContainer);
  }
});

test("a branch the reader closed stays closed when the items are rebuilt", async () => {
  const nested = [
    { id: "terms", label: "Terms", level: 0, meta: "1" },
    { id: "waiver", label: "Waiver", level: 1, meta: "2" },
    { id: "notices", label: "Notices", level: 0, meta: "3" },
  ] satisfies OutlineItem[];
  const container = document.createElement("div");
  const scrollContainer = document.createElement("div");
  document.body.append(container, scrollContainer);
  const root = createRoot(container);
  const renderItems = async (next: OutlineItem[]) =>
    await act(async () => {
      root.render(
        <OutlineRail
          labels={OUTLINE_LABELS}
          items={next}
          onJump={() => undefined}
          presentation="panel"
          resolvePct={() => 50}
          scrollContainerRef={{ current: scrollContainer }}
        />,
      );
    });
  try {
    await renderItems(nested);
    const collapse = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse Terms"]',
    );
    expect(collapse).not.toBeNull();
    await act(async () => collapse?.click());
    expect(container.textContent).not.toContain("Waiver");
    // The control names the branch it opens, now that it is closed.
    expect(
      container.querySelector('button[aria-label="Expand Terms"]'),
    ).not.toBeNull();

    // A relayout moves a later heading to another page.
    await renderItems(
      nested.map((item) =>
        item.id === "notices" ? { ...item, meta: "4" } : { ...item },
      ),
    );

    expect(container.textContent).not.toContain("Waiver");
    expect(container.textContent).toContain("4");
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

const renderItems = async (railItems: OutlineItem[]) => {
  const container = document.createElement("div");
  const scrollContainer = document.createElement("div");
  document.body.append(container, scrollContainer);
  const root = createRoot(container);
  const render = async (next: OutlineItem[]) => {
    await act(async () => {
      root.render(
        <OutlineRail
          labels={OUTLINE_LABELS}
          ariaLabel="Document outline"
          items={next}
          onJump={() => undefined}
          resolvePct={(id) => (id === "opinion" ? 90 : 10)}
          scrollContainerRef={{ current: scrollContainer }}
        />,
      );
    });
  };
  await render(railItems);
  return { container, render, root, scrollContainer };
};

const OPINION = {
  id: "opinion",
  label: "Soudce zpravodaj",
  level: 0,
  portraits: [{ image: null, name: "Soudce zpravodaj" }],
  title: "Dissenting opinion",
} satisfies OutlineItem;

const opinionTick = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>(
    '[data-outline-ticks] button[aria-label="Soudce zpravodaj Dissenting opinion"]',
  );

test("a lone heading is offered in the panel, a lone entry with people by its tick", async () => {
  const lone = await renderItems([OPINION]);
  const tick = await renderItems([{ id: "only", label: "Only", level: 0 }]);
  try {
    expect(opinionTick(lone.container)).not.toBeNull();
    expect(lone.container.querySelector("nav")).toBeNull();
    expect(
      tick.container.querySelector('[data-outline-ticks] [aria-label="Only"]'),
    ).not.toBeNull();
    expect(tick.container.querySelector("nav")?.textContent).toContain("Only");
  } finally {
    await cleanup(lone.root, lone.container, lone.scrollContainer);
    await cleanup(tick.root, tick.container, tick.scrollContainer);
  }
});

test("an entry a model wrote is marked in the panel and named so on its tick", async () => {
  const { container, root, scrollContainer } = await renderItems([
    { id: "printed", label: "Reasons", level: 0 },
    {
      ai: { label: "AI" },
      id: "written",
      label: "Costs",
      level: 1,
    },
  ]);
  try {
    const marks = [
      ...container.querySelectorAll('nav [data-slot="heading-ai-mark"]'),
    ];
    expect(marks.map((mark) => mark.textContent)).toEqual(["AI"]);
    // Beside the entry's own control, never inside it.
    expect(marks[0]?.parentElement?.closest("button")).toBeNull();
    expect(
      [...container.querySelectorAll("[data-outline-ticks] button")].map(
        (tick) => tick.getAttribute("aria-label"),
      ),
    ).toEqual(["Reasons", "Costs (AI)"]);
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("every control of an entry a model wrote says so in its name", async () => {
  const { container, root, scrollContainer } = await renderItems([
    { ai: { label: "AI" }, id: "written", label: "Facts", level: 0 },
    { id: "printed", label: "The contract", level: 1 },
  ]);
  try {
    const names = [...container.querySelectorAll("button")]
      .map(
        (control) => control.getAttribute("aria-label") ?? control.textContent,
      )
      .filter((name) => name.includes("Facts"));
    // The tick, the branch control and the entry itself.
    expect(names.toSorted()).toEqual([
      "Collapse Facts (AI)",
      "Facts (AI)",
      "Facts (AI)",
    ]);
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("focus stays on its entry while sections arrive around it", async () => {
  const court = { id: "court", label: "Reasons", level: 0 };
  const { container, render, root, scrollContainer } = await renderItems([
    court,
  ]);
  const focused = () =>
    document.activeElement instanceof HTMLElement
      ? document.activeElement.dataset["outlineEntry"]
      : undefined;
  try {
    for (const selector of [
      "[data-outline-ticks] button",
      '[data-outline-entry="court"]',
    ]) {
      await act(async () =>
        container.querySelector<HTMLElement>(selector)?.focus(),
      );
    }
    expect(focused()).toBe("court");
    const facts = { ai: { label: "AI" }, id: "facts", label: "Facts" };
    await render([{ ...facts, level: 0 }, court]);
    expect(focused()).toBe("court");
    // Now the arriving section is the entry's parent.
    await render([
      { ...facts, level: 0 },
      { ...court, level: 1 },
    ]);
    expect(focused()).toBe("court");
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("a tick with people draws no face until it is asked", async () => {
  const { container, root, scrollContainer } = await renderItems([OPINION]);
  try {
    const tick = opinionTick(container);
    expect(tick?.textContent).toBe("");
    expect(tick?.style.height).toBe("2px");
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("a lone tick answers with its card, not a list of one", async () => {
  const { container, root, scrollContainer } = await renderItems([OPINION]);
  try {
    expect(container.querySelector("nav")).toBeNull();
    expect(opinionTick(container)?.getAttribute("aria-controls")).toBeNull();
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("an entry with people stays on a rail too dense for its level", async () => {
  const dense = Array.from({ length: 60 }, (_, index) => ({
    id: `shallow-${index}`,
    label: `Shallow ${index}`,
    level: index % 2,
  })) satisfies OutlineItem[];
  const { container, root, scrollContainer } = await renderItems([
    ...dense,
    { ...OPINION, level: 1 },
  ]);
  try {
    expect(
      container.querySelector('button[aria-label="Shallow 1"]'),
    ).toBeNull();
    expect(opinionTick(container)).not.toBeNull();
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("a changed person reaches the panel when the items are rebuilt", async () => {
  const other = { id: "other", label: "Other", level: 0 };
  const { container, render, root, scrollContainer } = await renderItems([
    OPINION,
    other,
  ]);
  try {
    await render([
      { ...OPINION, portraits: [{ image: null, name: "Náhradní Přísedící" }] },
      other,
    ]);
    expect(container.querySelector("nav")?.textContent).toContain("NP");
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("a tick shows once the resolver places its heading, and goes when it no longer does", async () => {
  const container = document.createElement("div");
  const scrollContainer = document.createElement("div");
  document.body.append(container, scrollContainer);
  const root = createRoot(container);
  const resolved: [string, HTMLElement][] = [];
  const renderWith = async (resolvePct: (id: string) => number | null) =>
    await act(async () => {
      root.render(
        <OutlineRail
          labels={OUTLINE_LABELS}
          items={items}
          onJump={() => undefined}
          presentation="rail"
          resolvePct={(id, scrolled) => {
            resolved.push([id, scrolled]);
            return resolvePct(id);
          }}
          scrollContainerRef={{ current: scrollContainer }}
        />,
      );
    });
  const ticks = () =>
    [
      ...container.querySelectorAll<HTMLButtonElement>("button[aria-label]"),
    ].map((tick) => tick.getAttribute("aria-label"));
  try {
    await renderWith((id) => (id === "introduction" ? 10 : 80));
    expect(ticks()).toEqual(["Introduction", "Analysis"]);
    expect(resolved.every(([, scrolled]) => scrolled === scrollContainer)).toBe(
      true,
    );

    await renderWith((id) => (id === "introduction" ? 30 : null));
    expect(ticks()).toEqual(["Introduction"]);
  } finally {
    await cleanup(root, container, scrollContainer);
  }
});

test("the ticks are placed again when the text grows inside the same scroll box", async () => {
  const observed = new Map<Element, () => void>();
  const stub = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class ResizeObserver {
    readonly notify: () => void;
    constructor(callback: ResizeObserverCallback) {
      this.notify = () => callback([], this);
    }
    observe(target: Element) {
      observed.set(target, this.notify);
    }
    unobserve() {}
    disconnect() {}
  };
  const container = document.createElement("div");
  const scrollContainer = document.createElement("div");
  const text = document.createElement("article");
  scrollContainer.append(text);
  document.body.append(container, scrollContainer);
  const root = createRoot(container);
  // The later heading has no place until the rest of the text is laid out.
  let laidOut = false;
  try {
    await act(async () => {
      root.render(
        <OutlineRail
          labels={OUTLINE_LABELS}
          items={items}
          onJump={() => undefined}
          presentation="rail"
          resolvePct={(id) => {
            if (id === "introduction") {
              return 10;
            }
            return laidOut ? 80 : null;
          }}
          scrollContainerRef={{ current: scrollContainer }}
        />,
      );
    });
    const analysis = () => container.querySelector('[aria-label="Analysis"]');
    expect(analysis()).toBeNull();

    laidOut = true;
    await act(async () => observed.get(text)?.());
    expect(analysis()).not.toBeNull();
  } finally {
    globalThis.ResizeObserver = stub;
    await cleanup(root, container, scrollContainer);
  }
});

const renderTriggeredOutline = async (
  outline: OutlineItem[] = items,
  onJump: (id: string) => void = () => undefined,
) => {
  const container = document.createElement("div");
  const scrollContainer = document.createElement("div");
  const topBar = document.createElement("div");
  document.body.append(topBar, container, scrollContainer);
  const Trigger = (trigger: OutlineRailTrigger) =>
    createPortal(
      <button type="button" {...trigger}>
        Contents
      </button>,
      topBar,
    );
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OutlineRail
        activeId="analysis"
        ariaLabel="Document outline"
        items={outline}
        labels={OUTLINE_LABELS}
        onJump={onJump}
        Trigger={Trigger}
        resolvePct={() => 10}
        scrollContainerRef={{ current: scrollContainer }}
      />,
    );
  });
  const press = async (key: string) => {
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }),
      );
    });
  };
  return {
    container,
    press,
    trigger: topBar.querySelector("button"),
    cleanup: async () => {
      await cleanup(root, container, scrollContainer);
      topBar.remove();
    },
  };
};

test("a host's own control opens the one panel at the active entry", async () => {
  const { container, press, trigger, ...rendered } =
    await renderTriggeredOutline();
  try {
    const panel = container.querySelector("nav");
    expect(trigger?.getAttribute("aria-controls")).toBe(panel?.id ?? null);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => trigger?.click());
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toBe("Analysis");
    await press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Analysis");
    await press("ArrowUp");
    expect(document.activeElement?.textContent).toBe("Introduction");
    await press("End");
    expect(document.activeElement?.textContent).toBe("Analysis");
    await press("Escape");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  } finally {
    await rendered.cleanup();
  }
});

test("pressing the host's control again closes the panel", async () => {
  const { trigger, ...rendered } = await renderTriggeredOutline();
  try {
    const press = async () => {
      await act(async () => {
        trigger?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        trigger?.focus();
      });
      await act(async () => {
        trigger?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, detail: 1 }),
        );
      });
    };
    await press();
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    await press();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  } finally {
    await rendered.cleanup();
  }
});

test("choosing an entry closes a panel the host's control opened", async () => {
  const jumps: string[] = [];
  const { container, trigger, ...rendered } = await renderTriggeredOutline(
    items,
    (id) => {
      jumps.push(id);
    },
  );
  try {
    await act(async () => trigger?.click());
    await act(async () =>
      container.querySelector<HTMLElement>("nav [data-outline-entry]")?.click(),
    );
    expect(jumps).toEqual(["introduction"]);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  } finally {
    await rendered.cleanup();
  }
});

test("a document without entries offers no control to open them", async () => {
  const { trigger, ...rendered } = await renderTriggeredOutline([]);
  try {
    expect(trigger).toBeNull();
  } finally {
    await rendered.cleanup();
  }
});
