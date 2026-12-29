import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  jest,
  mock,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import type { SkillIconName } from "@stll/ui/skill-icon";

import type { SkillLastChange } from "@/components/chat-editor-slash-items";
import messages from "@/i18n/langs/en.json";
import type { LibraryUsage } from "@/lib/knowledge/intelligence-library.logic";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { Button } = await import("@stll/ui/button");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { SkillPreviewCard } =
  await import("@/routes/_protected.chat/-components/skill-preview-card");

afterEach(() => {
  restoreRealTimers();
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ACTIVE_USAGE: LibraryUsage = {
  uses: 14,
  people: 4,
  weekly: [0, 1, 2, 0, 3, 2, 1, 0, 2, 1, 1, 1],
  allTime: { uses: 28, lastUsedAt: "2026-12-20T10:00:00.000Z" },
};

const ZERO_USAGE: LibraryUsage = {
  uses: 0,
  people: 0,
  weekly: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  allTime: { uses: 0, lastUsedAt: null },
};

const MEMBER_CHANGE: SkillLastChange = {
  type: "member",
  user: {
    id: "user-petra",
    name: "Petra Novotná",
    image: null,
  },
  at: "2026-12-28T10:00:00.000Z",
};

type RenderCardOptions = {
  description?: string;
  icon?: SkillIconName;
  lastChange?: SkillLastChange;
  name?: string;
  onSelect?: () => void;
  usage?: LibraryUsage | undefined;
};

const renderCard = (options: RenderCardOptions = {}) => {
  const {
    description = "Use when reviewing commercial lease break clauses and notice periods.",
    icon = "lease",
    lastChange = MEMBER_CHANGE,
    name = "Commercial lease review",
    onSelect = () => undefined,
  } = options;
  const usage = "usage" in options ? options.usage : ACTIVE_USAGE;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <SkillPreviewCard
          description={description}
          icon={icon}
          lastChange={lastChange}
          name={name}
          usage={usage}
        >
          <Button onClick={onSelect} variant="plain">
            <span>{name}</span>
          </Button>
        </SkillPreviewCard>
      </FormattingProvider>
    </IntlProvider>,
  );
  const trigger = view.getByRole("button", { name });
  return { trigger, view };
};

const hover = (element: HTMLElement) => {
  fireEvent.pointerEnter(element, { pointerType: "mouse" });
  fireEvent.mouseEnter(element);
  fireEvent.mouseMove(element);
};

const leave = (element: HTMLElement) => {
  fireEvent.pointerLeave(element, { pointerType: "mouse" });
  fireEvent.mouseLeave(element);
};

const focusByKeyboard = (element: HTMLElement) => {
  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => {
    element.focus();
  });
};

const advance = async (ms: number) => {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  });
};

const popup = () =>
  document.querySelector<HTMLElement>('[data-slot="skill-preview-card"]');

describe("SkillPreviewCard", () => {
  test("open card shows icon, name, description, member author and usage", async () => {
    const { trigger } = renderCard();

    expect(popup()).toBeNull();
    hover(trigger);

    await waitFor(() => {
      expect(popup()).not.toBeNull();
    });

    const card = popup();
    expect(card).not.toBeNull();
    expect(card?.querySelector('[data-slot="skill-mark"]')).not.toBeNull();
    expect(card?.textContent).toContain("Commercial lease review");
    expect(card?.textContent).toContain(
      "Use when reviewing commercial lease break clauses and notice periods.",
    );
    expect(
      card?.querySelector('[data-slot="skill-author-byline"]'),
    ).not.toBeNull();
    expect(card?.textContent).toContain("Petra Novotná");
    const usageLine = card?.querySelector(
      '[data-slot="skill-preview-card-usage"]',
    );
    expect(usageLine).not.toBeNull();
    expect(usageLine?.textContent).toBe(
      "14 uses by 4 people in the last 90 days",
    );
    expect(card?.textContent).not.toContain("28 uses in all");
    expect(card?.querySelector('[data-slot="library-usage"]')).toBeNull();
  });

  test("stella-authored skill shows the stella mark and label", async () => {
    const { trigger } = renderCard({
      lastChange: { type: "stella" },
      usage: undefined,
    });

    hover(trigger);
    await waitFor(() => {
      expect(popup()).not.toBeNull();
    });

    const card = popup();
    const byline = card?.querySelector('[data-slot="skill-author-byline"]');
    expect(byline).not.toBeNull();
    expect(byline?.textContent).toContain(messages.catalogue.firstParty);
    expect(byline?.querySelector("svg")).not.toBeNull();
    expect(
      card?.querySelector('[data-slot="skill-preview-card-usage"]'),
    ).toBeNull();
  });

  test("unknown author, zero usage and empty description omit their sections", async () => {
    const { trigger } = renderCard({
      description: "   ",
      lastChange: { type: "unknown" },
      usage: ZERO_USAGE,
    });

    hover(trigger);
    await waitFor(() => {
      expect(popup()).not.toBeNull();
    });

    const card = popup();
    expect(card?.textContent).toContain("Commercial lease review");
    expect(
      card?.querySelector('[data-slot="skill-preview-card-description"]'),
    ).toBeNull();
    expect(card?.querySelector("p")).toBeNull();
    expect(card?.querySelector('[data-slot="skill-author-byline"]')).toBeNull();
    expect(
      card?.querySelector('[data-slot="skill-preview-card-usage"]'),
    ).toBeNull();
    expect(
      card?.querySelector('[data-slot="skill-preview-card-footer"]'),
    ).toBeNull();
  });

  test("trigger stays a single button without an anchor and fires click once", async () => {
    const onSelect = mock(() => undefined);
    const { trigger, view } = renderCard({ onSelect });

    expect(view.container.querySelectorAll("button")).toHaveLength(1);
    expect(view.container.querySelectorAll("a")).toHaveLength(0);
    expect(trigger.tagName).toBe("BUTTON");

    fireEvent.click(trigger);
    expect(onSelect).toHaveBeenCalledTimes(1);

    leave(trigger);
    hover(trigger);
    await waitFor(() => {
      expect(popup()).not.toBeNull();
    });

    fireEvent.click(trigger);
    expect(onSelect).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(popup()).toBeNull();
    });
  });

  test("clicking during the hover delay keeps the card closed until the pointer leaves and returns", async () => {
    jest.useFakeTimers();
    const onSelect = mock(() => undefined);
    const { trigger } = renderCard({ onSelect });

    hover(trigger);
    await advance(100);
    expect(popup()).toBeNull();

    fireEvent.click(trigger);
    act(() => {
      trigger.blur();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);

    await advance(500);
    expect(popup()).toBeNull();

    leave(trigger);
    hover(trigger);
    await advance(500);
    expect(popup()).not.toBeNull();
  });

  test("keyboard activation during focus delay keeps the card closed until focus leaves and returns", async () => {
    jest.useFakeTimers();
    const onSelect = mock(() => undefined);
    const { trigger } = renderCard({ onSelect });

    focusByKeyboard(trigger);
    await advance(100);
    expect(popup()).toBeNull();

    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(trigger);
    expect(onSelect).toHaveBeenCalledTimes(1);

    await advance(500);
    expect(popup()).toBeNull();

    act(() => {
      trigger.blur();
    });
    focusByKeyboard(trigger);
    await advance(500);
    expect(popup()).not.toBeNull();
  });

  test("Escape closes an open card", async () => {
    jest.useFakeTimers();
    const { trigger } = renderCard();

    hover(trigger);
    await advance(500);
    expect(popup()).not.toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });
    await advance(50);
    expect(popup()).toBeNull();
  });

  test("open card exposes the usage line to assistive tech via aria-describedby", async () => {
    jest.useFakeTimers();
    const { trigger } = renderCard();

    expect(trigger.getAttribute("aria-describedby")).toBeNull();

    focusByKeyboard(trigger);
    await advance(500);
    expect(popup()).not.toBeNull();

    const describedBy = trigger.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const describedEl = describedBy
      ? document.querySelector(`[id="${describedBy}"]`)
      : null;
    expect(describedEl?.textContent).toContain(
      "14 uses by 4 people in the last 90 days",
    );
  });

  test("keyboard activation without pointer over the row does not suppress the next hover", async () => {
    jest.useFakeTimers();
    const onSelect = mock(() => undefined);
    const { trigger } = renderCard({ onSelect });

    focusByKeyboard(trigger);
    await advance(100);
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(trigger);
    expect(onSelect).toHaveBeenCalledTimes(1);

    await advance(500);
    expect(popup()).toBeNull();

    hover(trigger);
    await advance(500);
    expect(popup()).not.toBeNull();
  });

  test("mouse click without focusing the button does not suppress the next keyboard focus", async () => {
    jest.useFakeTimers();
    const onSelect = mock(() => undefined);
    const { trigger } = renderCard({ onSelect });

    hover(trigger);
    await advance(100);
    fireEvent.click(trigger);
    expect(onSelect).toHaveBeenCalledTimes(1);
    leave(trigger);

    focusByKeyboard(trigger);
    await advance(500);
    expect(popup()).not.toBeNull();
  });
});
