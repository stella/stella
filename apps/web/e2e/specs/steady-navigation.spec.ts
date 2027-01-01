// The records are read inside the browser.
/// <reference lib="dom" />
import type {
  APIRequestContext,
  APIResponse,
  Page,
  Route,
} from "@playwright/test";
import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { toSafeId } from "@stll/api-contract/safe-id";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiPut, E2E_API_ORIGIN } from "../helpers/api";
import { LOADED_MAIN } from "../helpers/app-shell";
import { gotoWithBusyRetry } from "../helpers/busy-navigation";
import { createTestCorrespondence } from "../helpers/correspondence";
import {
  pushRouterPath,
  waitForHydratedPage,
} from "../helpers/decision-reader";
import {
  E2E_CLEANUP_TARGET_TYPE,
  registerDeferredE2eCleanup,
} from "../helpers/deferred-cleanup";
import { createUploadedDocumentRoute } from "../helpers/document";
import { apiJson, relay, respond } from "../helpers/route-mock";
import {
  SMOKE_ROUTE_DEFS,
  type SmokeRouteDef,
  type SmokeWorld,
} from "../helpers/smoke-route-defs";
import { waitForStableGeometry } from "../helpers/stable-geometry";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const STORAGE_STATE = path.resolve(
  import.meta.dirname,
  "../../../../.playwright/storage-state.json",
);

/**
 * Every screen, reached from another page while the server's replies come in
 * one at a time, as they do on a slow connection. `route-smoke` measures full
 * loads against a fast server, where parts that arrive one after another still
 * land in one frame. Two things are held here: nothing on the page moves once
 * drawn, and every part the placeholder already shows stands where the page
 * then puts it, which the browser's own shift score leaves out (it compares an
 * element with itself, not a placeholder with what replaces it).
 *
 * The screens are `SMOKE_ROUTE_DEFS`, which a new route has to join, so a new
 * screen is held to this from its first pull request.
 */
const MAX_SHIFT = 0.01;
const MAX_PART_TRAVEL_PX = 4;
/**
 * Two seconds of frames: longer than a page waits for its later parts
 * (`settlePageParts`). A page that is drawn without them has to stay in place
 * too, and on a fast machine only this shows it.
 */
const HELD_FRAMES = 120;

/** What stands for a screen's parts: its headings by their text, and these. */
const PART_SLOTS = [
  "composer-frame",
  "grid-row",
  "intelligence-library-toolbar",
  "landing-columns",
  "member-directory",
  "templates-toolbar",
];

/** What stands in for something on its way: bars, rows, whole parts. */
const PLACEHOLDER =
  'main :is([data-slot$="skeleton"], [data-slot$="pending"]):visible';

type SteadyRecord = {
  /** The frames in which neither page was on screen. */
  blank: number;
  /** The frames drawn since the previous page gave way. */
  frames: number;
  /** Every shift but those of the frame that swaps the pages. */
  shifts: { moves: string[]; value: number }[];
  /** Where each part has stood, in order. */
  tops: Record<string, number[]>;
};

declare global {
  var __steadyNavigation: SteadyRecord | undefined;
}

const record = async (page: Page) => {
  await page.evaluate((slots) => {
    const steady: SteadyRecord = {
      blank: 0,
      frames: 0,
      shifts: [],
      tops: {},
    };
    // React can keep the previous main mounted but hidden during the swap.
    const visibleMain = () =>
      Array.from(document.querySelectorAll("main")).find((element) =>
        element.checkVisibility({ visibilityProperty: true }),
      );
    const previousPage = visibleMain()?.textContent;
    globalThis.__steadyNavigation = steady;
    let arrival: "awaited" | "underway" | "over" = "awaited";
    const keep = (entries: PerformanceEntryList) => {
      // Giving way to another page is no movement: a page with a pane beside
      // it is narrower from its first frame on.
      if (arrival === "underway") {
        return;
      }
      for (const entry of entries) {
        // SAFETY: `observe` below asks for layout-shift entries only.
        const { sources, value } = entry as PerformanceEntry & {
          sources: {
            currentRect: DOMRectReadOnly;
            node: Node | null;
            previousRect: DOMRectReadOnly;
          }[];
          value: number;
        };
        const moves: string[] = [];
        steady.shifts.push({ moves, value });
        for (const { currentRect, node, previousRect } of sources) {
          const name = node === null ? "removed" : node.nodeName.toLowerCase();
          const text = node?.textContent?.slice(0, 40) ?? "";
          moves.push(
            `${value.toFixed(4)} ${name} "${text}" x ${previousRect.x} to ${currentRect.x}, y ${previousRect.y} to ${currentRect.y}`,
          );
        }
      }
    };
    const observer = new PerformanceObserver((list) => {
      keep(list.getEntries());
    });
    observer.observe({ type: "layout-shift" });
    const stand = (part: string, element: Element) => {
      const { height, top } = element.getBoundingClientRect();
      const tops = steady.tops[part] ?? [];
      steady.tops[part] = tops;
      // React hides what it is about to replace: a hidden part has no box.
      if (height > 0 && top !== tops.at(-1)) {
        tops.push(top);
      }
    };
    const look = () => {
      // What the frame before this one moved, before this one is judged.
      keep(observer.takeRecords());
      const main = visibleMain();
      if (main === undefined) {
        steady.blank += 1;
        requestAnimationFrame(look);
        return;
      }
      if (arrival === "awaited") {
        if (main.textContent === previousPage) {
          requestAnimationFrame(look);
          return;
        }
        arrival = "underway";
      } else if (arrival === "underway") {
        arrival = "over";
      }
      steady.frames += 1;
      const seen = new Set<string>();
      for (const heading of main.querySelectorAll("h1, h2, h3")) {
        // How many a list has arrives with the list: the heading it joins is
        // the same one.
        const text = heading.textContent.trim().replace(/[\s\d.,]+$/u, "");
        if (text !== "" && !seen.has(text)) {
          seen.add(text);
          stand(`"${text}"`, heading);
        }
      }
      for (const slot of slots) {
        const element = main.querySelector(`[data-slot="${slot}"]`);
        if (element !== null) {
          stand(slot, element);
        }
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, PART_SLOTS);
};

const framesDrawn = async (page: Page, count: number) => {
  await page.evaluate(async (frames) => {
    for (let drawn = 0; drawn < frames; drawn += 1) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    }
  }, count);
};

/** Two frames: what a reply changed is laid out, and the frame is recorded. */
const nextPaint = async (page: Page) => {
  await framesDrawn(page, 2);
};

/**
 * A matter's tabs name its layout, which its placeholder is drawn from. And
 * what the session may open is asked before a page is entered, its second
 * factor again each time: until that is answered, the previous page rightly
 * stays. The first page asks for professional use once, which can be after its
 * network was idle for a moment.
 */
const NEVER_HELD =
  /\/v1\/(?:views\/|me\/(?:professional-use|two-factor-requirement))/u;

/**
 * The lists every test's work shows up in: the sidebar's matters, the audit
 * log, the contacts and the playbooks. The tests run side by side as one
 * person, so what another one creates meanwhile would join the list and push
 * its rows down: each list stays as this test first read it.
 * Only what they say is fixed. They are held back and let in like every other
 * reply, so a page that moves when one of them comes late still fails.
 */
const SHARED_LISTS =
  /\/v1\/(?:workspaces\/navigation|audit-logs|contacts|playbooks(?:\/recent)?)(?:\?|$)/u;

/** What the member always allows: a list shown only when it holds something.
 *  Stored in the shared account it would join every other test's pages. */
const STANDING_PERMISSIONS = /\/v1\/chat\/agent-permissions(?:\?|$)/u;

/**
 * Which held reply is let in next. No part of a page may count on another
 * being first, its own or the page's.
 */
type ReplyOrder = "newest" | "oldest";

/**
 * Controls are taller under a finger and a phone lays a page out anew, so a
 * placeholder can fit one screen and not another: every page is measured on
 * each, and both orders of replies are met.
 */
const SCREEN_KINDS = {
  desktop: {
    order: "newest",
    use: { hasTouch: false, viewport: { width: 1280, height: 720 } },
  },
  tablet: {
    order: "oldest",
    use: { hasTouch: true, viewport: { width: 1280, height: 720 } },
  },
  phone: {
    order: "oldest",
    use: { hasTouch: true, viewport: { width: 390, height: 844 } },
  },
} as const satisfies Record<
  string,
  {
    order: ReplyOrder;
    use: {
      hasTouch: boolean;
      viewport: { width: number; height: number };
    };
  }
>;

/** Frames each reply is on screen alone before the next one is let in. */
const REPLY_FRAMES = 12;

const createSteadyWorld = async (
  request: APIRequestContext,
  outputDir: string,
): Promise<SmokeWorld> => {
  const workspace = await createTestWorkspace(request, "route-smoke");
  await registerDeferredE2eCleanup(outputDir, {
    type: E2E_CLEANUP_TARGET_TYPE.WORKSPACE,
    id: workspace.id,
  });
  // As many tasks and documents as the placeholder has rows: how many a matter
  // has is not known before it loads, where its parts then stand is.
  await Promise.all(
    ["Draft", "Review", "File"].map(
      async (name) =>
        await apiPut(request, `/tasks/${workspace.id}`, {
          name,
          dueDate: "2099-01-01",
        }),
    ),
  );
  for (const fileName of ["first.docx", "second.docx"]) {
    await createUploadedDocumentRoute({ fileName, request, workspace });
  }
  const [contact, documentRoute, session] = await Promise.all([
    apiPut<{ id: string }>(request, "/contacts", {
      type: "person",
      displayName: "Steady Navigation",
      firstName: "Steady",
      lastName: "Navigation",
    }),
    createUploadedDocumentRoute({
      fileName: "steady-navigation.docx",
      request,
      workspace,
    }),
    request.get(`${E2E_API_ORIGIN}/api/auth/get-session`),
  ]);
  const {
    session: { activeOrganizationId },
    user: { email },
  } = v.parse(
    v.object({
      session: v.object({ activeOrganizationId: v.string() }),
      user: v.object({ email: v.string() }),
    }),
    await session.json(),
  );
  await registerDeferredE2eCleanup(outputDir, {
    type: E2E_CLEANUP_TARGET_TYPE.CONTACT,
    id: contact.id,
  });
  return {
    workspace,
    contactId: contact.id,
    documentRoute,
    correspondenceId: await createTestCorrespondence(workspace.id, {
      organizationId: activeOrganizationId,
      email,
    }),
  };
};

/** Answers every request as the server does, the shared lists as first read. */
const answerSharedLists = async (page: Page) => {
  const sharedLists = new Map<string, Promise<APIResponse>>();
  const answer = async (route: Route) => {
    const url = route.request().url();
    if (STANDING_PERMISSIONS.test(url)) {
      await respond(
        route,
        apiJson("v1/chat/agent-permissions", "get", {
          organizationLimit: "none",
          permissions: [
            {
              harness: "codex",
              id: toSafeId<"chatAgentPermission">(
                "0198a2b4-6a1e-7c2d-9a3b-1c2d3e4f5a6b",
              ),
              subject: { type: "web_search" },
            },
          ],
        }),
      );
      return;
    }
    if (!SHARED_LISTS.test(url)) {
      await route.continue();
      return;
    }
    const listed = sharedLists.get(url) ?? route.fetch();
    sharedLists.set(url, listed);
    await relay(route, await listed);
  };
  await page.route(SHARED_LISTS, answer);
  await page.route(STANDING_PERMISSIONS, answer);
  return answer;
};

const expectSteadyArrival = async (
  page: Page,
  { from, order, to }: { from: string; order: ReplyOrder; to: string },
) => {
  const answer = await answerSharedLists(page);
  await gotoWithBusyRetry(page, from, 30_000);
  const main = page.locator("main:visible");
  const loaded = main.and(page.locator(LOADED_MAIN));
  await expect(loaded).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await waitForHydratedPage(page);
  // The first page's own reads, the session's among them, are not held.
  await page.waitForLoadState("networkidle");
  const held: Route[] = [];
  let isHolding = true;
  await page.route(`${E2E_API_ORIGIN}/**`, async (route) => {
    if (!isHolding || NEVER_HELD.test(route.request().url())) {
      await answer(route);
      return;
    }
    held.push(route);
  });
  await record(page);
  const previousPage = await main.textContent();
  await pushRouterPath(page, to);
  // The router keeps the previous page for a moment. Every reply is held
  // back, so what takes its place is the placeholder.
  await expect(main).not.toHaveText(previousPage ?? "");
  await waitForStableGeometry(page, main);
  await page.waitForFunction(
    (frames) => (globalThis.__steadyNavigation?.frames ?? 0) >= frames,
    HELD_FRAMES,
  );
  await waitForStableGeometry(page, main);
  const takeHeld = () => (order === "newest" ? held.pop() : held.shift());
  // What a reply leads the page to ask for next is held and released too.
  const releaseHeld = async () => {
    for (let route = takeHeld(); route !== undefined; route = takeHeld()) {
      await answer(route);
      // Its answer, not its end: live updates stay open.
      await route.request().response();
      await framesDrawn(page, REPLY_FRAMES);
    }
  };
  await expect
    .poll(
      async () => {
        await releaseHeld();
        await nextPaint(page);
        return held.length + (await page.locator(PLACEHOLDER).count());
      },
      {
        message: `${to} still shows a placeholder after every reply`,
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      },
    )
    .toBe(0);
  // One held since that last look would otherwise never be answered.
  isHolding = false;
  await releaseHeld();
  await expect(loaded).toBeVisible();
  await waitForStableGeometry(page, main);

  const { blank, shifts, tops } =
    (await page.evaluate(() => globalThis.__steadyNavigation)) ??
    panic(`${to} reloaded the document instead of navigating`);
  await page.unrouteAll({ behavior: "wait" });
  const shift = shifts.reduce((total, { value }) => total + value, 0);
  const moves = shifts.flatMap((entry) => entry.moves);
  const travelled = Object.entries(tops)
    .filter(
      ([, stood]) =>
        Math.max(...stood) - Math.min(...stood) > MAX_PART_TRAVEL_PX,
    )
    .map(([part, stood]) => `${part} stood at ${stood.join(", ")}`);
  expect(
    {
      blank,
      moved: shift > MAX_SHIFT ? [`by ${shift.toFixed(4)}`, ...moves] : [],
      travelled,
    },
    `${to} moved while it loaded. Its placeholder must keep the page's layout, and a part that pushes others must arrive with the page (settlePageParts). One of the two pages is on screen in every frame.`,
  ).toEqual({ blank: 0, moved: [], travelled: [] });
};

/** Each part of the frame, by what stands for it while the page loads and after. */
const FRAME_PARTS = {
  page: "main",
  panel:
    '[data-slot="inspector-pending-dock"], [data-slot="inspector-dock-pane"], [data-slot="inspector-pending-sheet"], [data-slot="sheet-popup"]',
  // On a phone the panel's own head is all there is of it at first.
  back: '[data-slot="inspector-pending-sheet"] svg, [data-slot="inspector-phone-navigation"] svg',
  // The file's mark: the name stands right behind it.
  name: '[data-slot="inspector-pending-sheet"] [data-slot="skeleton"]:nth-last-of-type(2), [data-slot="inspector-phone-navigation"] + *',
  strip: "[data-strip-row], [data-slot='inspector-rail-content'] button",
  matters:
    '[data-pending-place="matter"], [data-slot="sidebar-content"] [role="group"] li:not(li li)',
};

type FrameRecord = {
  /** Every place each part stood at, in order, and `gone` where it was there
   *  before and is not. */
  places: Record<string, string[]>;
  /** Each time a document's page was wider than what it stood in. */
  tooWide: string[];
  /** The frames with a page and no panel. */
  withoutPanel: number;
};

declare global {
  var __steadyRefresh: FrameRecord | undefined;
}

/** Runs in the page before any of its own code, and looks at every frame. */
const recordFrame = (parts: Record<string, string>) => {
  const frame: FrameRecord = { places: {}, tooWide: [], withoutPanel: 0 };
  globalThis.__steadyRefresh = frame;
  const standing = (selector: string) =>
    [...document.querySelectorAll(selector)]
      .map((element) => element.getBoundingClientRect())
      .filter(({ height, width }) => height > 0 && width > 0);
  const note = (part: string, stands: string | undefined) => {
    const places = frame.places[part] ?? [];
    if (stands === undefined && places.length === 0) {
      return;
    }
    const place = stands ?? "gone";
    frame.places[part] = places;
    if (place !== places.at(-1)) {
      places.push(place);
    }
  };
  const look = () => {
    const [page] = standing(parts["page"] ?? "");
    const [panel] = standing(parts["panel"] ?? "");
    if (page !== undefined) {
      note("page", `${page.left} to ${page.right}`);
      frame.withoutPanel += panel === undefined ? 1 : 0;
    }
    if (panel !== undefined) {
      note("panel", `${panel.left} to ${panel.right}`);
      for (const sheet of document.querySelectorAll(
        ".folio-docx-preview > div, .folio-docx-preview .layout-page",
      )) {
        // Until the editor has fitted its page to the panel, the page stands
        // hidden at full size under the loading sheet: nobody sees it.
        const isSeen = sheet.checkVisibility({ visibilityProperty: true });
        const { width } = sheet.getBoundingClientRect();
        if (isSeen && width > panel.width) {
          frame.tooWide.push(`${width} in ${panel.width}`);
        }
      }
    }
    const [back] = standing(parts["back"] ?? "");
    note("back", back && `${back.left}, ${back.top}`);
    const [name] = standing(parts["name"] ?? "");
    note("name", back && name && `${name.left}`);
    for (const part of ["strip", "matters"]) {
      const rows = standing(parts[part] ?? "");
      // A row is a tile in the middle of its place: to the nearest 8px.
      const stands = rows
        .map(({ height, top }) =>
          part === "matters"
            ? Math.round(top / 8)
            : Math.round((top + height / 2) / 8),
        )
        .join(" ");
      note(part, stands === "" ? undefined : stands);
    }
  };
  // A message sent from a frame's callback arrives once the frame is drawn.
  const drawn = new MessageChannel();
  const nextFrame = () => {
    requestAnimationFrame(() => drawn.port2.postMessage(null));
  };
  drawn.port1.addEventListener("message", () => {
    look();
    nextFrame();
  });
  drawn.port1.start();
  nextFrame();
};

const PRESENTATION_COOKIE = "stella-presentation";
const UPRIGHT_TABLET = { width: 820, height: 1180 };

/**
 * Holds the document's page wider than its panel, first hidden and then in
 * sight: the record must leave out the one and hold the other.
 */
const expectWidePagesRecorded = async (page: Page) => {
  const sheet = page.locator(".folio-docx-preview .layout-page").first();
  const widePages = async (visibility: "hidden" | "visible") => {
    await sheet.evaluate((element, shown) => {
      if (!(element instanceof HTMLElement)) {
        throw new TypeError("The document's page is not an HTML element");
      }
      element.style.width = "400vw";
      element.style.maxWidth = "none";
      element.style.visibility = shown;
    }, visibility);
    await framesDrawn(page, REPLY_FRAMES);
    return await page.evaluate(
      () => globalThis.__steadyRefresh?.tooWide.length ?? 0,
    );
  };
  expect(await widePages("hidden")).toBe(0);
  expect(await widePages("visible")).toBeGreaterThan(0);
};

/**
 * A refresh draws the page anew from the server's first paint, which knows the
 * reader's frame only from what the presentation cookie kept of it. Nothing of
 * the frame may move from there to the loaded page.
 */
const expectSteadyRefresh = async (
  page: Page,
  {
    kind,
    outputDir,
    request,
  }: { kind: string; outputDir: string; request: APIRequestContext },
) => {
  const { workspace } = await createSteadyWorld(request, outputDir);
  await answerSharedLists(page);
  await gotoWithBusyRetry(
    page,
    `/workspaces/${workspace.id}/${workspace.viewId}`,
    30_000,
  );
  await page
    .locator(LOADED_MAIN)
    .getByText("steady-navigation.docx")
    .first()
    .click();
  const text = page.locator(".layout-run-text").first();
  await expect(text).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await page.addInitScript(recordFrame, FRAME_PARTS);
  const overview = `/workspaces/${workspace.id}/${workspace.viewId}`;
  const timesheets = `/workspaces/${workspace.id}/timesheets`;
  const passes = [
    { address: overview, isUpright: false, tabs: 1 },
    { address: timesheets, isUpright: false, tabs: 1 },
  ];
  if (kind === "tablet") {
    // Too narrow for both: the sidebar folds to its rail beside the panel.
    passes.push({ address: overview, isUpright: true, tabs: 1 });
  }
  if (kind === "phone") {
    // A button for the tabs stands before the name once there are two.
    passes.push({ address: overview, isUpright: false, tabs: 2 });
  }
  for (const { address, isUpright, tabs } of passes) {
    if (isUpright) {
      await page.setViewportSize(UPRIGHT_TABLET);
    }
    await gotoWithBusyRetry(page, address, 30_000);
    await expect(text).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    if (tabs === 2) {
      await page
        .locator('[data-slot="inspector-phone-navigation"]')
        .getByRole("button", { name: messages.common.back })
        .click();
      await page.locator(LOADED_MAIN).getByText("first.docx").first().click();
      await expect(
        page.locator('[data-slot="inspector-tab-switcher"]'),
      ).toBeVisible();
      await expect(text).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
    }
    await page.waitForLoadState("networkidle");
    await expect
      .poll(async () => {
        const cookies = await page.context().cookies();
        const kept = cookies.find(
          ({ name }) => name === PRESENTATION_COOKIE,
        )?.value;
        return decodeURIComponent(kept ?? "");
      })
      .toMatch(
        kind !== "phone"
          ? new RegExp(
              `"paneOpen":true.*"paneStrip":"g?t+".*"sideRail":${String(isUpright)}.*"matterRows":"[pr]*[PR].*"matterRoom":[1-9]`,
              "u",
            )
          : new RegExp(`"paneOpen":true.*"paneStrip":"g?t{${tabs}}"`, "u"),
      );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(text).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await page.waitForLoadState("networkidle");
    await framesDrawn(page, REPLY_FRAMES);
    const { places, tooWide, withoutPanel } =
      (await page.evaluate(() => globalThis.__steadyRefresh)) ??
      panic("The refreshed page was not recorded");
    expect(Object.keys(places).toSorted()).toEqual(
      kind === "phone"
        ? ["back", "name", "page", "panel"]
        : ["matters", "page", "panel", "strip"],
    );
    expect(
      {
        moved: Object.entries(places)
          .filter(([, stood]) => stood.length > 1)
          .map(([part, stood]) => `${part}: ${stood.join(" | ")}`),
        tooWide,
        withoutPanel,
      },
      `${address} moved while it was refreshed. The loading frame must stand as the member's frame last stood (frame-hints.ts).`,
    ).toEqual({ moved: [], tooWide: [], withoutPanel: 0 });
  }
  await expectWidePagesRecorded(page);
};

/** Where the reader comes from: the contacts, unless they are going there. */
const PREVIOUS_PAGE = new Map([
  ["/contacts", "/inbox"],
  // From another public page, whose head already has the law's metadata.
  ["/law", "/law/coverage"],
]);

type Screen = Pick<SmokeRouteDef, "path" | "template">;

const SCREENS: readonly Screen[] = [
  ...SMOKE_ROUTE_DEFS.filter((def) => def.expectation?.kind !== "redirectsTo"),
  {
    template: "/workspaces/$workspaceId",
    path: ({ workspace }: SmokeWorld) => `/workspaces/${workspace.id}`,
  },
  { template: "/law", path: () => "/law" },
];

test.describe("arrives once on a slow connection", () => {
  let world: SmokeWorld | null = null;
  let api: APIRequestContext | null = null;

  test.beforeAll(async ({ playwright }, testInfo) => {
    api = await playwright.request.newContext({ storageState: STORAGE_STATE });
    world = await createSteadyWorld(api, testInfo.project.outputDir);
  });

  test.afterAll(async () => {
    await api?.dispose();
  });

  const declareScreen = (
    { path: pathIn, template }: Screen,
    order: ReplyOrder,
  ) => {
    test(`${template}, ${order} reply first`, async ({ page }) => {
      await expectSteadyArrival(page, {
        order,
        from: PREVIOUS_PAGE.get(template) ?? "/contacts",
        to: pathIn(world ?? panic("The matter to visit was not created")),
      });
    });
  };

  for (const [kind, { order, use }] of Object.entries(SCREEN_KINDS)) {
    test.describe(`on a ${kind}`, () => {
      test.use(use);
      for (const screen of SCREENS) {
        declareScreen(screen, order);
      }
      // In a matter of its own: an open document is time spent, which the
      // other tests' matter would show on its page.
      test("a refresh beside an open document", async ({
        page,
        request,
      }, testInfo) => {
        await expectSteadyRefresh(page, {
          kind,
          outputDir: testInfo.project.outputDir,
          request,
        });
      });
    });
  }
});
