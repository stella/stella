import type { Locator, Page } from "@playwright/test";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  DECISION_READER_BOOT_PATH,
  openVisitorDecision,
} from "../helpers/decision-reader";
import {
  DOCKED_CHAT_LEGAL_ROUTES,
  installDockedLegalFixtures,
} from "../helpers/docked-chat-legal-fixtures";
import { dockedChatLegalPayloads } from "../helpers/docked-chat-legal-payloads";
import { readPresentationPrefsCookie } from "../helpers/presentation-prefs";
import { apiJson, respond } from "../helpers/route-mock";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";

// A decision opened from an assistant's link lands in that assistant's
// built-in browser pane: a phone-width column, usually signed out.
const NARROW_VIEWPORTS = [
  { width: 400, height: 860 },
  { width: 580, height: 900 },
] as const;

type DecisionRead = ApiOk<"v1/case/decisions/by-slug/:slug", "get">;

const { bilingualDecision, decision } = dockedChatLegalPayloads;

/** Six joined cases, wider than either viewport's row. */
const LONG_CASE_NUMBER = Array.from(
  { length: 6 },
  (_, index) => `24 Cdo ${String(1234 + index)}/2025`,
).join(", ");

const HEADINGS = ["Výrok", "Odůvodnění", "Poučení"] as const;

/** The same decision with headings, and so with a list of its contents. */
const outlinedDecision = {
  ...decision,
  documentAst: {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "outlined",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      ecli: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: HEADINGS.flatMap((title, index) => {
      const text = "Soud posoudil předložené listiny. ".repeat(40);
      return [
        {
          id: `heading-${index}`,
          anchorId: `heading-${index}`,
          type: "heading" as const,
          level: 1,
          inlines: [{ type: "text" as const, text: title }],
          plainText: title,
        },
        {
          id: `text-${index}`,
          anchorId: `text-${index}`,
          type: "paragraph" as const,
          inlines: [{ type: "text" as const, text }],
          plainText: text,
        },
      ];
    }),
  },
} satisfies DecisionRead;

const FOLDED_HEADING = "Poznámka vydavatele";

/** The same decision under a publisher's heading, which the reader folds. */
const foldedHeadingDecision = {
  ...outlinedDecision,
  documentAst: {
    ...outlinedDecision.documentAst,
    blocks: [
      {
        id: "publisher",
        anchorId: "publisher",
        type: "heading" as const,
        level: 1,
        role: "publisher-heading" as const,
        inlines: [{ type: "text" as const, text: FOLDED_HEADING }],
        plainText: FOLDED_HEADING,
      },
      ...outlinedDecision.documentAst.blocks,
    ],
  },
} satisfies DecisionRead;

/** The same decision under a joined number, with a second document on file. */
const longNumberDecision = {
  ...outlinedDecision,
  caseFile: {
    ...decision.caseFile,
    items: [
      {
        id: bilingualDecision.id,
        caseNumber: decision.caseNumber,
        country: decision.country,
        court: decision.court,
        decisionDate: decision.decisionDate,
        decisionType: decision.decisionType,
        ecli: null,
        language: decision.language,
        languageGroupKey: null,
        languageAlternates: [],
        slug: "another-document",
      },
    ],
  },
  caseNumber: LONG_CASE_NUMBER,
} satisfies DecisionRead;

const openDecision = async (page: Page, shown?: DecisionRead) => {
  await installDockedLegalFixtures(page);
  if (shown !== undefined) {
    await page.route(
      (url) => url.pathname === `/v1/case/decisions/by-slug/${decision.slug}`,
      async (route) => {
        await respond(
          route,
          apiJson("v1/case/decisions/by-slug/:slug", "get", shown),
        );
      },
    );
  }
  await openVisitorDecision(page, {
    bootPath: DECISION_READER_BOOT_PATH,
    path: DOCKED_CHAT_LEGAL_ROUTES.decision.path,
  });
  await expect(page.locator(".reader-scroll article")).toBeVisible();
};

/** The element painted at a locator's centre, as the pointer would hit it. */
const topmostAtCentreIsInside = async (
  target: Locator,
  container: Locator,
): Promise<boolean> => {
  const box = await target.boundingBox();
  if (box === null) {
    return false;
  }
  const handle = await container.elementHandle();
  return target
    .page()
    .evaluate(
      ({ x, y, element }) => element.contains(document.elementFromPoint(x, y)),
      {
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
        element: handle,
      },
    );
};

const readerTextScale = async (page: Page) =>
  page
    .locator('[data-slot="reader-text-root"]')
    .first()
    .evaluate((element) =>
      Number(getComputedStyle(element).getPropertyValue("--reader-text-scale")),
    );

for (const viewport of NARROW_VIEWPORTS) {
  test.describe(`narrow decision reader at ${String(viewport.width)}px`, () => {
    test.use({
      storageState: { cookies: [], origins: [] },
      locale: "en-US",
      viewport,
    });

    test("a visitor gets a sign-in offer where the composer would float", async ({
      page,
    }) => {
      await openDecision(page);

      const offer = page.locator('[data-slot="gated-chat-sign-in"]');
      await expect(offer).toBeVisible();
      await expect(offer).toContainText("Sign in to chat about");
      // No bar that looks typeable but cannot send.
      await expect(
        page.locator('[data-slot="docked-chat-composer"] [contenteditable]'),
      ).toHaveCount(0);

      await offer.getByRole("button", { name: "Sign in" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
    });

    test("the page background continues the paper past the bottom edge", async ({
      page,
    }) => {
      await openDecision(page);

      // Safari paints the strip under its floating toolbar in the page's
      // background; it must be the paper's colour, not a darker band.
      const colours = await page
        .locator('[data-slot="reader-document-column"]')
        .evaluate((paper) => ({
          paper: getComputedStyle(paper).backgroundColor,
          page: getComputedStyle(paper.ownerDocument.body).backgroundColor,
        }));
      expect(colours.page).toBe(colours.paper);
    });

    test("the open sidebar covers the docked offer and keeps sign-in reachable", async ({
      page,
    }) => {
      await openDecision(page);
      const offer = page.locator('[data-slot="gated-chat-sign-in"]');
      await expect(offer).toBeVisible();

      await page
        .locator("header")
        .getByRole("button", { name: "Toggle sidebar" })
        .click();
      // The mobile sidebar is a sheet that names its own slot.
      const sheet = page.locator('[data-slot="sidebar"][data-mobile="true"]');
      await expect(sheet).toBeVisible();

      const signIn = sheet.getByRole("button", { name: "Sign in" });
      await expect(signIn).toBeVisible();
      expect(await topmostAtCentreIsInside(signIn, signIn)).toBe(true);
      // The sheet is modal: whatever sits where the offer floats belongs to
      // the sheet or its backdrop, never to the offer.
      expect(await topmostAtCentreIsInside(offer, offer)).toBe(false);
    });

    test("the reader steps its text size and keeps it on this device", async ({
      page,
    }) => {
      await openDecision(page);
      expect(await readerTextScale(page)).toBe(1);

      await page.getByRole("button", { name: "Text size" }).click();
      await page.getByRole("button", { name: "Zoom in" }).click();
      await expect.poll(async () => readerTextScale(page)).toBeGreaterThan(1);
      const enlarged = await readerTextScale(page);
      // The page shows the size before it is stored; leaving in between
      // would test the timing, not the device's memory.
      await expect
        .poll(
          async () =>
            (await readPresentationPrefsCookie(page.context(), page.url()))
              ?.prefs.readerTextScale,
        )
        .toBe(enlarged);

      await openDecision(page);
      await expect.poll(async () => readerTextScale(page)).toBe(enlarged);

      await page.getByRole("button", { name: "Text size" }).click();
      await page.getByRole("button", { name: "Zoom out" }).click();
      await expect
        .poll(async () => readerTextScale(page))
        .toBeLessThan(enlarged);
    });

    test("header crumbs never paint over each other", async ({ page }) => {
      await openDecision(page);
      const header = page.locator("header").first();
      // The trail above the document gives way at this width; only the
      // crumbs still drawn can collide.
      const crumbs = header
        .locator(
          '[data-slot="breadcrumb-item"], [data-slot="breadcrumb-separator"]',
        )
        .filter({ visible: true });
      await expect(crumbs.first()).toBeVisible();

      const boxes = await crumbs.evaluateAll((elements) =>
        elements
          .map((element) => element.getBoundingClientRect())
          .filter((rect) => rect.width > 0 && rect.height > 0)
          .map((rect) => ({ left: rect.left, right: rect.right })),
      );
      expect(boxes.length).toBeGreaterThan(0);
      for (let index = 1; index < boxes.length; index += 1) {
        const previous = boxes[index - 1];
        const current = boxes[index];
        if (previous === undefined || current === undefined) {
          continue;
        }
        expect(current.left).toBeGreaterThanOrEqual(previous.right - 0.5);
      }

      // Each crumb's own text stays inside its own box.
      const overflowing = await header
        .locator('[data-slot="breadcrumb-item"] a, [aria-current="page"]')
        .evaluateAll(
          (elements) =>
            elements.filter((element) => {
              const style = getComputedStyle(element);
              return (
                element.getClientRects().length > 0 &&
                style.overflow === "visible" &&
                element.scrollWidth > element.clientWidth + 1
              );
            }).length,
        );
      expect(overflowing).toBe(0);
    });

    test("the contents button's word gives way to a long number", async ({
      page,
    }) => {
      await openDecision(page, longNumberDecision);
      const button = page.locator('[data-slot="reader-contents-button"]');
      await expect(button.locator("svg")).toBeVisible();
      await expect(button).toHaveAccessibleName(messages.statutes.outline);
    });

    test("an ordinary case number stands whole", async ({ page }) => {
      await openDecision(page);
      const text = page.locator(
        'header [data-law-crumb-part="number"] [data-slot="truncated-text"]',
      );
      await expect(text).toHaveText(decision.caseNumber);
      expect(
        await text.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
    });

    for (const direction of ["ltr", "rtl"] as const) {
      test(`a number longer than the row stays inside it (${direction})`, async ({
        page,
      }) => {
        await openDecision(page, longNumberDecision);
        const number = page
          .locator("header")
          .first()
          .locator('[data-law-crumb-part="number"]');
        const text = number.locator('[data-slot="truncated-text"]');
        const switcher = number.getByRole("button", {
          name: messages.caseLaw.viewer.caseFileDocuments,
        });
        await expect(switcher).toBeVisible();
        await page.evaluate((dir) => {
          document.documentElement.dir = dir;
        }, direction);

        await expect
          .poll(async () =>
            number.evaluate((part) => {
              const list = part.closest('[data-slot="breadcrumb-list"]');
              if (list === null) {
                return false;
              }
              const row = list.getBoundingClientRect();
              return [part, ...part.children].every((element) => {
                const box = element.getBoundingClientRect();
                return (
                  box.width > 0 &&
                  box.left >= row.left - 0.5 &&
                  box.right <= row.right + 0.5
                );
              });
            }),
          )
          .toBe(true);
        expect(
          await text.evaluate(
            (element) => element.scrollWidth > element.clientWidth,
          ),
        ).toBe(true);
        // A screen reader reads all of it; so does a pointer.
        await expect(text).toHaveText(LONG_CASE_NUMBER);
        await text.hover();
        await expect(page.locator('[data-slot="tooltip-popup"]')).toHaveText(
          LONG_CASE_NUMBER,
        );
        expect(await topmostAtCentreIsInside(switcher, switcher)).toBe(true);
      });
    }

    test("a visitor is told the AI notes open with an account", async ({
      page,
    }) => {
      await openDecision(page);
      const offer = page.locator(
        '[data-slot="gated-analysis-invitation-narrow"]',
      );
      await expect(offer).toBeVisible();
      await offer.getByRole("button", { name: "Sign in" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
    });
  });
}

for (const viewport of [
  ...NARROW_VIEWPORTS,
  { width: 1440, height: 900 },
] as const) {
  test.describe(`a decision's contents at ${String(viewport.width)}px`, () => {
    test.use({
      storageState: { cookies: [], origins: [] },
      locale: "en-US",
      viewport,
    });

    test("a contents entry inside a folded part opens the part", async ({
      page,
    }) => {
      await openDecision(page, foldedHeadingDecision);
      const heading = page.locator('[data-anchor="publisher"]');
      await expect(heading).toBeHidden();
      await page.locator('[data-slot="reader-contents-button"]').click();
      await page
        .getByRole("navigation", { name: messages.statutes.outline })
        .getByRole("button", { name: FOLDED_HEADING })
        .click();
      await expect(heading).toBeInViewport();
    });

    test("the contents button opens the list and leaves the number whole", async ({
      page,
    }) => {
      await openDecision(page, outlinedDecision);
      const button = page.locator('[data-slot="reader-contents-button"]');
      await expect(button).toHaveAccessibleName(messages.statutes.outline);
      const number = page.locator(
        'header [data-law-crumb-part="number"] [data-slot="truncated-text"]',
      );
      const cut = async () =>
        number.evaluate((text) => text.scrollWidth - text.clientWidth);
      await expect.poll(cut).toBeLessThanOrEqual(0);

      const list = page.getByRole("navigation", {
        name: messages.statutes.outline,
      });
      await expect(list).toBeHidden();
      await button.press("Enter");
      await expect(button).toHaveAttribute("aria-expanded", "true");
      await expect(button).toHaveAttribute("data-pressed", "");
      // It hangs under the top row, in line with the row's buttons, and is as
      // tall as its entries.
      const edges = async (target: Locator) =>
        target.evaluate((element) => {
          const { bottom, right, top } = element.getBoundingClientRect();
          return { bottom, right, top };
        });
      const row = await edges(page.locator("header").first());
      const panel = await edges(list);
      const lastAction = await edges(
        page.locator("header button:visible").last(),
      );
      expect(panel.top - row.bottom).toBe(8);
      expect(Math.abs(panel.right - lastAction.right)).toBeLessThanOrEqual(2);
      const lastEntry = await edges(list.getByRole("listitem").last());
      expect(panel.bottom - lastEntry.bottom).toBeLessThanOrEqual(12);
      const firstEntry = await edges(list.getByRole("listitem").first());
      expect(
        Math.abs(
          firstEntry.top - panel.top - (panel.bottom - lastEntry.bottom),
        ),
      ).toBeLessThanOrEqual(1);
      const entries = list.locator("[data-outline-entry]");
      await page.keyboard.press("Home");
      await expect(entries.first()).toBeFocused();
      await page.keyboard.press("End");
      await expect(entries.last()).toBeFocused();
      // One Escape, although a cut entry's own hint may be open too.
      await page.keyboard.press("Escape");
      await expect(button).toHaveAttribute("aria-expanded", "false");
      await expect(button).not.toHaveAttribute("data-pressed");
      await expect(button).toBeFocused();

      await button.click();
      await entries.last().click();
      await expect(button).toHaveAttribute("aria-expanded", "false");
    });
  });
}

test.describe("the contents list opened from its lines", () => {
  test.use({
    storageState: { cookies: [], origins: [] },
    locale: "en-US",
    viewport: { width: 1440, height: 900 },
  });

  test("the way from the lowest line to the list keeps it open and the text free", async ({
    page,
  }) => {
    await page.clock.install();
    await openDecision(page, outlinedDecision);
    const boxOf = async (target: Locator) => {
      const box = await target.boundingBox();
      expect(box).not.toBeNull();
      return box ?? { height: 0, width: 0, x: 0, y: 0 };
    };
    const list = page.getByRole("navigation", {
      name: messages.statutes.outline,
    });
    const line = await boxOf(
      page.locator("[data-outline-ticks] button").last(),
    );
    const start = {
      x: line.x + line.width / 2,
      y: line.y + line.height / 2,
    };
    await page.mouse.move(start.x, start.y);
    await expect(list).toBeVisible();
    await expect(list).toHaveCSS("opacity", "1");
    const panel = await boxOf(list);
    // The line stands below the list: the case this test is about.
    expect(start.y).toBeGreaterThan(panel.y + panel.height + 40);

    const column = panel.x + panel.width / 2;
    await page.mouse.move(column, start.y, { steps: 8 });
    // Far longer than the list waits before it closes.
    await page.clock.runFor(1000);
    await expect(list).toHaveAttribute("aria-hidden", "false");
    // Nothing stands between the pointer and the text there.
    expect(
      await page.evaluate(
        ([x, y]) =>
          document.elementFromPoint(x ?? 0, y ?? 0)?.closest("nav") === null,
        [column, start.y],
      ),
    ).toBe(true);

    await page.mouse.move(column, panel.y + panel.height / 2, { steps: 8 });
    await list.locator("[data-outline-entry]").last().click();
    await expect(
      page.locator(`[data-anchor="heading-${String(HEADINGS.length - 1)}"]`),
    ).toBeInViewport();
    await page.mouse.move(400, start.y, { steps: 8 });
    await page.locator("body").click({ position: { x: 700, y: 500 } });
    await expect(list).toBeHidden();
  });
});
