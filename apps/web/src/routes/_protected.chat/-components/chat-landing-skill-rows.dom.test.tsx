import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { SuggestedSkills } from "@/lib/prompts/use-suggested-skills";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act, cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ChatLandingSkillRows } =
  await import("@/routes/_protected.chat/-components/chat-landing-skill-rows");

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const NO_SKILLS = messages.chat.landing.noSkills;

const renderRows = (suggestions: SuggestedSkills): ReactElement => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    <ChatLandingSkillRows
      onSelect={() => undefined}
      suggestions={suggestions}
    />
  </IntlProvider>
);

const placeholderRows = (container: HTMLElement) =>
  container.querySelectorAll('[data-slot="landing-row-skeleton"]').length;

test("skills still loading show placeholder rows, never the empty line", () => {
  const { container } = render(renderRows({ type: "pending" }));
  expect(placeholderRows(container)).toBeGreaterThan(0);
  expect(screen.queryByText(NO_SKILLS)).toBeNull();
  expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
});

test("skills that loaded empty show the empty line and no placeholders", () => {
  const { container } = render(
    renderRows({ type: "loaded", feedback: { type: "empty" }, skills: [] }),
  );
  expect(placeholderRows(container)).toBe(0);
  expect(screen.getByText(NO_SKILLS)).toBeDefined();
});

test("loaded skills replace the placeholders with their rows", () => {
  const { container } = render(
    renderRows({
      type: "loaded",
      feedback: { type: "empty" },
      skills: [
        {
          id: "skill-1",
          scope: "team",
          name: "Review the lease",
          command: "review-lease",
          slug: "lease-review",
          icon: "cap",
          usage: {
            uses: 0,
            people: 0,
            weekly: Array.from({ length: 13 }, () => 0),
            allTime: { uses: 0, lastUsedAt: null },
          },
          description: "Check the break clause and the rent review.",
          lastChange: { type: "unknown" },
        },
      ],
    }),
  );
  expect(placeholderRows(container)).toBe(0);
  expect(screen.queryByText(NO_SKILLS)).toBeNull();
  expect(screen.getByText("Review the lease")).toBeDefined();
});

test("row author mark exposes the author to screen readers without a tooltip", () => {
  const { container } = render(
    renderRows({
      type: "loaded",
      feedback: { type: "empty" },
      skills: [
        {
          id: "skill-2",
          scope: "team",
          name: "Review the lease",
          command: "review-lease",
          slug: "lease-review",
          icon: "cap",
          usage: {
            uses: 0,
            people: 0,
            weekly: Array.from({ length: 13 }, () => 0),
            allTime: { uses: 0, lastUsedAt: null },
          },
          description: "Check the break clause and the rent review.",
          lastChange: {
            type: "member",
            user: {
              id: "user-petra",
              name: "Petra Novotná",
              image: null,
            },
            at: "2026-12-28T10:00:00.000Z",
          },
        },
      ],
    }),
  );
  const avatar = container.querySelector('[data-slot="skill-author-avatar"]');
  expect(avatar).not.toBeNull();
  expect(avatar?.closest('[data-slot="tooltip-trigger"]')).toBeNull();
  expect(avatar?.querySelector('[data-slot="tooltip-trigger"]')).toBeNull();
  expect(avatar?.querySelector('[aria-hidden="true"]')).not.toBeNull();
  const srOnly = avatar?.querySelector(".sr-only");
  expect(srOnly?.textContent).toContain("Petra Novotná");
});

test("chat home keeps all three section icons and labels while the rows load", async () => {
  const { ChatIndexPending } =
    await import("@/routes/_protected.chat/-components/chat-index.pending");
  const { PendingTextIntlScope } = await import("@/components/pending-text");
  const { container } = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <PendingTextIntlScope formattingLocale="en">
        <ChatIndexPending />
      </PendingTextIntlScope>
    </IntlProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  for (const label of [
    messages.common.matters,
    messages.chat.landing.skills,
    messages.chat.landing.recentChats,
  ]) {
    expect(screen.getByText(label).querySelector("svg")).toBeTruthy();
  }
  expect(placeholderRows(container)).toBeGreaterThan(0);
});
