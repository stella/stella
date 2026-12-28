import type { Locator } from "@playwright/test";
import * as v from "valibot";

import { aiDisclosure } from "@stll/api-contract/ai-disclosure";
import {
  INSPECTOR_STORAGE,
  inspectorStorageBaseKey,
  ownerStorageKey,
} from "@stll/api-contract/browser-storage";
import { createCaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { decisionTitle } from "@stll/decision-reader/decision-title";
import { READER_BREADCRUMB_CLEARANCE } from "@stll/decision-reader/reader-landing";
import type { DecisionAnalysis } from "@stll/legal-ast/analysis";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { INSPECTOR_PANE_MIN_WIDTH } from "@stll/ui/inspector";

import { wordingReadOn } from "../../src/__fixtures__/wording-check";
import { createStatuteViewTab } from "../../src/features/statutes/statute-inspector.logic";
import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { E2E_API_ORIGIN } from "../helpers/api";
import { expectMemberDecisionReader } from "../helpers/decision-reader";
import {
  DOCKED_CHAT_LEGAL_ROUTES,
  DOCKED_LEGAL_DAY,
  installDockedLegalFixtures,
} from "../helpers/docked-chat-legal-fixtures";
import { dockedChatLegalPayloads } from "../helpers/docked-chat-legal-payloads";
import { apiJson, respond } from "../helpers/route-mock";
import type { RouteReply } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const headings = [
  { title: "Část druhá", level: 1 },
  { title: "Hlava I", level: 2 },
  { title: "Oddíl A", level: 3 },
  { title: "Díl 1", level: 4 },
  { title: "§ 5 Žádost o poskytnutí přímé platby", level: 5 },
] as const;
const ast = {
  version: 1,
  source: {
    system: "synthetic",
    documentId: "breadcrumb",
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
  blocks: [
    {
      id: "introduction",
      anchorId: "introduction",
      type: "paragraph",
      inlines: [
        { type: "text", text: "Úvodní ustanovení před nadpisy. ".repeat(40) },
      ],
      plainText: "Úvodní ustanovení před nadpisy. ".repeat(40),
    },
    ...headings.flatMap(({ title, level }, index) => [
      {
        id: `heading-${index}`,
        anchorId: `heading-${index}`,
        type: "heading" as const,
        level,
        inlines: [{ type: "text" as const, text: title }],
        plainText: title,
      },
      {
        id: `text-${index}`,
        anchorId: `text-${index}`,
        type: "paragraph" as const,
        inlines: [
          {
            type: "text" as const,
            text: "Soud posoudil podmínky žádosti a předložené listiny. ".repeat(
              30,
            ),
          },
        ],
        plainText:
          "Soud posoudil podmínky žádosti a předložené listiny. ".repeat(30),
      },
    ]),
  ],
} satisfies DocumentAst;
const decision = { ...dockedChatLegalPayloads.decision, documentAst: ast };
const statute = { ...dockedChatLegalPayloads.statute, documentAst: ast };
const paragraphOnlyAst = {
  ...ast,
  blocks: [
    {
      id: "introduction",
      anchorId: "introduction",
      type: "paragraph" as const,
      inlines: [
        { type: "text" as const, text: "Úvodní ustanovení. ".repeat(40) },
      ],
      plainText: "Úvodní ustanovení. ".repeat(40),
    },
    ...headings.map(({ title }, index) => ({
      id: `paragraph-${index}`,
      anchorId: `paragraph-${index}`,
      type: "paragraph" as const,
      inlines: [
        {
          type: "text" as const,
          text: `${title}. Soud posoudil podmínky žádosti a předložené listiny. `.repeat(
            30,
          ),
        },
      ],
      plainText:
        `${title}. Soud posoudil podmínky žádosti a předložené listiny. `.repeat(
          30,
        ),
    })),
    // Text below the last section, so its note can scroll out of the margin.
    {
      id: "closing",
      anchorId: "closing",
      type: "paragraph" as const,
      inlines: [
        { type: "text" as const, text: "Závěrečné poučení. ".repeat(80) },
      ],
      plainText: "Závěrečné poučení. ".repeat(80),
    },
  ],
} satisfies DocumentAst;
const paragraphOnlyDecision = {
  ...dockedChatLegalPayloads.decision,
  documentAst: paragraphOnlyAst,
};
const paragraphAnalysisHeadingAt = (
  index: number,
): DecisionAnalysis["tree"][number] => {
  const heading = headings.at(index);
  if (heading === undefined) {
    throw new Error(`Missing analysis heading at index ${index}`);
  }
  return {
    id: `analysis-${index}`,
    label: heading.title,
    category: index === headings.length - 1 ? "holding" : "reasoning",
    startAnchorId: `paragraph-${index}`,
    endAnchorId: "paragraph-4",
    annotations: [],
    children:
      index + 1 < headings.length
        ? [paragraphAnalysisHeadingAt(index + 1)]
        : [],
  };
};
const paragraphOnlyAnalysis = {
  version: 2,
  generatedAt: "2026-10-06T08:00:00.000Z",
  model: "synthetic",
  inputFingerprint: "f".repeat(64),
  tree: [paragraphAnalysisHeadingAt(0)],
} satisfies DecisionAnalysis;
const decisionTab = {
  type: "case-law-decision",
  id: `case-law-decision:${decision.id}`,
  label: decisionTitle(decision),
  payload: {
    caseNumber: decision.caseNumber,
    country: decision.country,
    court: decision.court,
    decisionId: decision.id,
    route: createCaseLawDecisionRouteParams({
      ...decision,
      decisionId: decision.id,
    }),
  },
};
const decisionReads = (value: typeof decision) =>
  new Map<string, RouteReply>([
    [
      `/v1/case/decisions/${value.id}`,
      apiJson("v1/case/decisions/:decisionId", "get", value),
    ],
    [
      `/v1/case/decisions/by-slug/${value.slug}`,
      apiJson("v1/case/decisions/by-slug/:slug", "get", value),
    ],
  ]);
const views = [
  {
    kind: "decision",
    value: decision,
    // The inspector's tab factory module reaches the router types, which the
    // e2e program cannot load; the restore assertions below catch a drift.
    tab: decisionTab,
    mainPath: DOCKED_CHAT_LEGAL_ROUTES.decision.path,
    reads: decisionReads(decision),
    anchors: {
      introduction: "introduction",
      first: "heading-0",
      active: "heading-4",
      afterHeading: "text-4",
    },
    analysis: null,
  },
  {
    kind: "statute",
    value: statute,
    tab: createStatuteViewTab({
      ...statute,
      documentId: statute.id,
      statuteTitle: statute.title,
    }),
    mainPath: DOCKED_CHAT_LEGAL_ROUTES.statute.path,
    reads: new Map<string, RouteReply>([
      [
        `/v1/law/statutes/${statute.id}`,
        apiJson("v1/law/statutes/:documentId", "get", statute),
      ],
      [
        `/v1/law/statutes/by-slug/${statute.slug}`,
        apiJson(
          "v1/law/statutes/by-slug/:slug",
          "get",
          wordingReadOn(statute, DOCKED_LEGAL_DAY),
        ),
      ],
    ]),
    anchors: {
      introduction: "introduction",
      first: "heading-0",
      active: "heading-4",
      afterHeading: "text-4",
    },
    analysis: null,
  },
  {
    kind: "paragraph-only decision",
    value: paragraphOnlyDecision,
    tab: decisionTab,
    mainPath: DOCKED_CHAT_LEGAL_ROUTES.decision.path,
    reads: decisionReads(paragraphOnlyDecision),
    anchors: {
      introduction: "introduction",
      first: "paragraph-0",
      active: "paragraph-4",
      afterHeading: "closing",
    },
    analysis: paragraphOnlyAnalysis,
  },
];
const sessionSchema = v.object({
  user: v.object({ id: v.string() }),
  session: v.object({ activeOrganizationId: v.string() }),
});

/** Scrolls a block's reader until the block has passed the reading line. */
const scrollPastTop = async (block: Locator) => {
  await block.evaluate((heading, clearance) => {
    let viewport = heading.parentElement;
    while (
      viewport !== null &&
      !["auto", "scroll"].includes(getComputedStyle(viewport).overflowY)
    ) {
      viewport = viewport.parentElement;
    }
    if (viewport === null) {
      throw new Error("Reader viewport not found");
    }
    // Cross the cutoff despite fractional heading geometry and scroll rounding.
    viewport.scrollTop +=
      heading.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top -
      clearance +
      1;
  }, READER_BREADCRUMB_CLEARANCE);
};

for (const view of views) {
  test(`the ${view.kind} names its section in the side panel's bar and in the page around the full text`, async ({
    page,
    request,
  }) => {
    if (view.analysis !== null) {
      expect(new Set(paragraphOnlyAst.blocks.map(({ type }) => type))).toEqual(
        new Set(["paragraph"]),
      );
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await installDockedLegalFixtures(page);
    await page.route(
      (url) =>
        url.origin === E2E_API_ORIGIN &&
        (view.reads.has(url.pathname) ||
          (view.analysis !== null &&
            (url.pathname ===
              `/v1/case/decisions/${paragraphOnlyDecision.id}/analysis` ||
              url.pathname === "/v1/organization-settings/ai-availability"))),
      async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith("/analysis") && view.analysis !== null) {
          await respond(
            route,
            apiJson("v1/case/decisions/:decisionId/analysis", "get", {
              status: "done",
              analysis: view.analysis,
              aiDisclosure: aiDisclosure("caseLaw"),
            }),
          );
          return;
        }
        if (pathname === "/v1/organization-settings/ai-availability") {
          const availability = {
            available: true,
            instanceProvisioned: true,
            orgConfigured: false,
            unavailableReason: null,
            providerConfiguration: "allowed",
            deferredServiceTierAvailable: false,
            mockAnswers: false,
            computer: { status: "none" },
            computerActionKinds: [],
          } satisfies OrganizationAIAvailability;
          await respond(
            route,
            apiJson(
              "v1/organization-settings/ai-availability",
              "get",
              availability,
            ),
          );
          return;
        }
        const read = view.reads.get(pathname);
        if (read === undefined) {
          throw new Error(`Unregistered reader read ${pathname}`);
        }
        await respond(route, read);
      },
    );
    const response = await request.get(
      `${E2E_API_ORIGIN}/api/auth/get-session`,
    );
    expect(response.ok()).toBe(true);
    const session = v.parse(sessionSchema, await response.json());
    const scope = {
      userId: session.user.id,
      organizationId: session.session.activeOrganizationId,
    };
    const tab = {
      type: "view",
      viewType: view.tab.type,
      id: view.tab.id,
      label: view.tab.label,
      payload: view.tab.payload,
    };
    await page.addInitScript(
      ({
        restoredTab,
        stateKey,
        minimizedKey,
        stateVersion,
        minimizedVersion,
      }) => {
        localStorage.setItem(
          stateKey,
          JSON.stringify({
            version: stateVersion,
            value: {
              tabs: [restoredTab],
              groups: [],
              groupAssignments: {},
              activeId: restoredTab.id,
              collapsedGroupIds: [],
            },
          }),
        );
        localStorage.setItem(
          minimizedKey,
          JSON.stringify({ version: minimizedVersion, value: false }),
        );
      },
      {
        restoredTab: tab,
        stateKey: ownerStorageKey(
          inspectorStorageBaseKey(
            INSPECTOR_STORAGE.state,
            scope.organizationId,
          ),
          { kind: "user", userId: scope.userId },
        ),
        minimizedKey: ownerStorageKey(
          inspectorStorageBaseKey(
            INSPECTOR_STORAGE.minimized,
            scope.organizationId,
          ),
          { kind: "user", userId: scope.userId },
        ),
        stateVersion: INSPECTOR_STORAGE.state.version,
        minimizedVersion: INSPECTOR_STORAGE.minimized.version,
      },
    );
    await page.goto("/chat", { waitUntil: "domcontentloaded" });
    const inspector = page.locator('[data-slot="inspector-dock-pane"]');
    await expect(
      inspector.locator(`[data-anchor="${view.anchors.active}"]`),
    ).toBeAttached({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    {
      const root = inspector;
      const breadcrumb = root.locator('[data-slot="reader-breadcrumb"]');
      await expect(breadcrumb).toHaveCount(1);
      const pinnedControls = breadcrumb.locator("..");
      for (const name of ["Zoom in", "Zoom out", "Reset zoom"]) {
        await expect(
          pinnedControls.getByRole("button", { name, exact: true }),
        ).toHaveCount(1);
      }
      // Attachment precedes layout during inspector restoration and route
      // changes. Read geometry only once the actual scroll viewport has size.
      await expect
        .poll(
          async () =>
            await root
              .locator(`[data-anchor="${view.anchors.introduction}"]`)
              .evaluate((introduction) => {
                const content =
                  introduction.closest(
                    '[data-slot="reader-document-column"]',
                  ) ?? introduction.closest(".reader-paper");
                const first = Array.from(
                  content?.querySelectorAll("h1, h2, h3, p") ?? [],
                ).find((element) => {
                  const bounds = element.getBoundingClientRect();
                  return bounds.width > 1 && bounds.height > 1;
                });
                let reader: Element | null = introduction;
                while (
                  reader?.querySelector('[data-slot="reader-breadcrumb"]') ===
                  null
                ) {
                  reader = reader.parentElement;
                }
                const controls = reader?.querySelector(
                  '[data-slot="reader-breadcrumb"]',
                )?.parentElement;
                let viewport = introduction.parentElement;
                while (
                  viewport !== null &&
                  !["auto", "scroll"].includes(
                    getComputedStyle(viewport).overflowY,
                  )
                ) {
                  viewport = viewport.parentElement;
                }
                if (
                  viewport === null ||
                  viewport.clientWidth <= 1 ||
                  viewport.clientHeight <= 1 ||
                  first === undefined ||
                  controls === null ||
                  controls === undefined
                ) {
                  return null;
                }
                return (
                  first.getBoundingClientRect().top -
                  controls.getBoundingClientRect().bottom
                );
              }),
          {
            message: `initial ${view.kind} content clears the laid-out controls`,
          },
        )
        .toBeGreaterThanOrEqual(0);
      const initialContents = breadcrumb.getByRole("button", {
        name: "Contents",
        exact: true,
      });
      await expect(initialContents).toBeVisible();
      await initialContents.click();
      await expect(initialContents).toHaveAttribute("aria-expanded", "true");
      await expect(
        page.locator(`[data-contents-anchor="${view.anchors.first}"]`),
      ).toBeVisible();
      await page
        .locator(`[data-contents-anchor="${view.anchors.first}"]`)
        .focus();
      await page.keyboard.press("Escape");
      await expect(initialContents).toHaveAttribute("aria-expanded", "false");
      await expect(initialContents).toBeFocused();
      await expect(
        page.locator('[data-slot="inspector-dock"]'),
      ).toHaveAttribute("data-state", "expanded");
      const before = await breadcrumb.boundingBox();
      expect(before).not.toBeNull();
      await scrollPastTop(
        root.locator(`[data-anchor="${view.anchors.active}"]`),
      );
      const current = breadcrumb.getByRole("button", {
        name: `Contents: ${headings[4].title}`,
      });
      await expect(current).toBeVisible();
      expect(await breadcrumb.boundingBox()).toEqual(before);
      const geometry = await current.evaluate((button) => {
        const row = button.closest(
          '[data-slot="reader-breadcrumb"]',
        )?.parentElement;
        if (row === undefined || row === null) {
          throw new Error("Controls row not found");
        }
        const bounds = row.getBoundingClientRect();
        return {
          height: bounds.height,
          position: getComputedStyle(row).position,
          centers: [...row.querySelectorAll("button")].map(
            (control) =>
              control.getBoundingClientRect().top +
              control.getBoundingClientRect().height / 2,
          ),
        };
      });
      expect(geometry.position).toBe("absolute");
      expect(geometry.height).toBe(48);
      expect(
        Math.max(...geometry.centers) - Math.min(...geometry.centers),
      ).toBeLessThanOrEqual(1);
      await current.click();
      await expect(
        page.locator(
          `[data-contents-anchor="${view.anchors.active}"][aria-current="location"]`,
        ),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await breadcrumb.evaluate((navigation) => {
        navigation.style.flex = "0 0 60px";
        navigation.style.width = "60px";
      });
      await expect(
        breadcrumb.getByRole("button", { name: "Část druhá", exact: true }),
      ).toHaveCount(0);
      await expect(
        breadcrumb.getByRole("button", { name: "Díl 1", exact: true }),
      ).toHaveCount(0);
      await expect(
        breadcrumb.getByRole("button", { name: "Show more", exact: true }),
      ).toHaveCount(0);
      await expect
        .poll(async () =>
          current.evaluate((button) => {
            const number = button.querySelector("bdi");
            const navigation = button.closest(
              '[data-slot="reader-breadcrumb"]',
            );
            if (number === null || navigation === null) {
              return false;
            }
            const bounds = navigation.getBoundingClientRect();
            const numberBounds = number.getBoundingClientRect();
            return (
              bounds.width === 60 &&
              number.textContent === "§ 5" &&
              numberBounds.left >= bounds.left &&
              numberBounds.right <= bounds.right
            );
          }),
        )
        .toBe(true);
      await breadcrumb.evaluate((navigation) => {
        navigation.style.flex = "";
        navigation.style.width = "";
      });
      const handle = page.locator('[data-slot="inspector-resize-handle"]');
      await handle.hover();
      await handle.press("Home");
      await expect(handle).toHaveAttribute(
        "aria-valuenow",
        String(INSPECTOR_PANE_MIN_WIDTH),
      );
      // Narrower paragraphs reflow past the active-heading cutoff. Select
      // the intended section again before measuring its number.
      await breadcrumb
        .getByRole("button", { name: `${messages.statutes.outline}:` })
        .click();
      const activeDestination = page.locator(
        `[data-contents-anchor="${view.anchors.active}"]`,
      );
      await expect(activeDestination).toBeVisible();
      await activeDestination.click();
      await expect(
        root.locator(`[data-anchor="${view.anchors.active}"]`),
      ).toBeInViewport();
      await expect(current).toBeVisible();
      await expect
        .poll(async () =>
          current.evaluate((button) => {
            const number = button.querySelector("bdi");
            if (number === null) {
              return false;
            }
            const numberRect = number.getBoundingClientRect();
            const bounds = button
              .closest('[data-slot="reader-breadcrumb"]')
              ?.getBoundingClientRect();
            return (
              bounds !== undefined &&
              numberRect.left >= bounds.left &&
              numberRect.right <= bounds.right
            );
          }),
        )
        .toBe(true);
      await inspector
        .getByRole("link", { name: messages.inspector.moveToMain })
        .click();
      await expect(page).toHaveURL(
        new RegExp(view.mainPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
      );
      await expect(
        page.locator('[data-slot="inspector-dock"]'),
      ).toHaveAttribute("data-state", "collapsed");
      await expect(
        inspector.locator('[data-slot="reader-breadcrumb"]'),
      ).toHaveCount(0);
    }

    if (view.kind !== "statute") {
      await expectMemberDecisionReader(page);
    }
    const text = page.locator('[data-slot="reader-document-column"]');
    const active = text.locator(`[data-anchor="${view.anchors.active}"]`);
    await expect(active).toBeAttached();

    const topRow = page.locator("header").first();

    // No bar stands over the text: its settings are one button in the top row.
    await expect(page.locator('[data-slot="reader-breadcrumb"]')).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("button", { name: messages.common.zoomIn, exact: true }),
    ).toHaveCount(0);
    await expect(
      topRow.getByRole("button", { name: messages.legalReader.textSize }),
    ).toBeVisible();

    // Every section keeps its tick, whoever named it.
    const rail = page.getByRole("group", { name: messages.statutes.outline });
    for (const name of ["Část druhá", "Hlava I", "Oddíl A", "Díl 1", "§ 5"]) {
      await expect(rail.getByRole("button", { name }).first()).toBeAttached();
    }

    // At the start no section is named; once its heading and any note beside
    // it have passed the top it is, and pressing it leads back to where the
    // section starts.
    const section =
      view.kind === "statute"
        ? topRow.locator('[data-slot="header-current-section"]')
        : page.locator(
            // The mark beside a heading a model wrote is a button as well.
            '[data-slot="reader-current-section"][aria-hidden="false"] button:not([data-slot="ai-label"])',
          );
    await expect(section).toHaveCount(0);
    await scrollPastTop(
      text.locator(`[data-anchor="${view.anchors.afterHeading}"]`),
    );
    await expect(section).toContainText(headings[4].title);
    if (view.kind !== "statute") {
      const heldSection = page.locator('[data-slot="reader-current-section"]');
      await expect(heldSection.locator('[data-slot="ai-label"]')).toHaveCount(
        view.analysis === null ? 0 : 1,
      );
      // It takes no press while a note in view shows the same name, and a
      // press that has to be retried scrolls the reader to another section.
      await expect(heldSection).toHaveCSS("opacity", "1");
    }
    await section.click();
    await expect(active).toHaveAttribute("data-highlight", "");
    await expect(active).toBeInViewport();
  });
}
