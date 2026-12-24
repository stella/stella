import type { Page, Request } from "@playwright/test";

import { expect } from "../helpers/test";
import {
  chooseOrganization,
  expectOrganizationHome,
  openOrganizationMenu,
  test,
} from "../helpers/two-organizations-test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const WARM_UP = 2;
const SWITCHES = 12;

const median = (values: readonly number[]) =>
  values.toSorted((one, other) => one - other)[Math.floor(values.length / 2)];

/** What is drawn, read again and again: text, only placeholders, or nothing. */
const blankShare = async (page: Page, until: Promise<unknown>) => {
  const state = { done: false, pictures: 0, blank: 0, empty: 0 };
  const stop = until.finally(() => {
    state.done = true;
  });
  while (!state.done) {
    const drawn = await page
      .evaluate(() => {
        if ((document.body?.innerText.trim() ?? "") !== "") {
          return "text";
        }
        return [...document.querySelectorAll('[data-slot="skeleton"]')].some(
          (placeholder) => placeholder.getBoundingClientRect().height > 0,
        )
          ? "placeholders"
          : "nothing";
      })
      // swallow-ok: the document was exchanged under the read; its successor is read next
      .catch(() => null);
    if (drawn !== null) {
      state.pictures += 1;
      state.blank += drawn === "text" ? 0 : 1;
      state.empty += drawn === "nothing" ? 1 : 0;
    }
  }
  await stop;
  return state;
};

type Sent = { path: string; type: string; start: number; end: number };

/** Every request of the page with its start and end, in epoch milliseconds. */
const recordRequests = (page: Page) => {
  const sent: Sent[] = [];
  page.on("requestfinished", (request: Request) => {
    const { startTime, responseEnd } = request.timing();
    sent.push({
      path: new URL(request.url()).pathname,
      type: request.resourceType(),
      start: startTime,
      end: startTime + Math.max(responseEnd, 0),
    });
  });
  return sent;
};

/** What the browser itself recorded of the document on screen. */
const readDocument = async (page: Page) =>
  await page.evaluate(async () => {
    const [navigation] = performance.getEntriesByType("navigation");
    const scripts = performance
      .getEntriesByType("resource")
      .filter(({ name }) => new URL(name).pathname.endsWith(".js"));
    const paint = performance.getEntriesByName("first-contentful-paint").at(0);
    const busy = await new Promise<{ start: number; duration: number }[]>(
      (resolve) => {
        const observer = new PerformanceObserver((list) => {
          resolve(
            list
              .getEntries()
              .map(({ startTime, duration }) => ({ start: startTime, duration })),
          );
        });
        observer.observe({ type: "longtask", buffered: true });
        // No long task was recorded.
        setTimeout(() => resolve([]), 250);
      },
    );
    return {
      origin: performance.timeOrigin,
      received:
        navigation instanceof PerformanceNavigationTiming
          ? navigation.responseEnd
          : 0,
      painted: paint?.startTime ?? 0,
      scripts: scripts.map(({ startTime }) => startTime),
      fetchedScripts: scripts.filter(
        (entry) =>
          entry instanceof PerformanceResourceTiming && entry.transferSize > 0,
      ).length,
      busy,
    };
  });

type SplitOptions = {
  chosen: number;
  usable: number;
  field: number;
  sent: readonly Sent[];
  shown: Awaited<ReturnType<typeof readDocument>>;
};

/** One switch in consecutive parts, which add up to its whole time. */
const split = ({ chosen, usable, field, sent, shown }: SplitOptions) => {
  const during = sent.filter(({ start }) => start >= chosen && start <= usable);
  const isApi = ({ path }: Sent) =>
    path.startsWith("/api/") || path.startsWith("/v1/");
  const switched =
    during.find(({ path }) => path.endsWith("/organization/set-active"))?.end ??
    chosen;
  const isNew = shown.origin > chosen;
  const received = isNew
    ? Math.max(switched, shown.origin + shown.received)
    : switched;
  const session = during
    .filter(
      ({ path, start }) =>
        path.endsWith("/get-session") && start >= switched - 1,
    )
    .toSorted((one, other) => one.start - other.start)
    .at(0);
  const asked = Math.max(received, session?.start ?? received);
  const answered = Math.max(asked, session?.end ?? asked);
  const data = during.filter(
    (request) => isApi(request) && request.end <= field,
  );
  const lastData = Math.max(answered, ...data.map(({ end }) => end));
  const inDocument = isNew ? shown.origin : chosen;
  return {
    setActive: switched - chosen,
    document: received - switched,
    scriptsUntilSession: asked - received,
    session: answered - asked,
    routeData: lastData - answered,
    draw: Math.max(field, lastData) - lastData,
    firstClick: usable - Math.max(field, lastData),
    total: usable - chosen,
    newDocument: isNew ? 1 : 0,
    paintedAfter: isNew ? shown.origin + shown.painted - chosen : 0,
    scripts: isNew
      ? shown.scripts.filter((start) => shown.origin + start <= usable).length
      : during.filter(({ type }) => type === "script").length,
    fetchedScripts: isNew ? shown.fetchedScripts : 0,
    apiRequests: during.filter(isApi).length,
    longTasks: shown.busy
      .filter(({ start }) => {
        const at = shown.origin + start;
        return at >= inDocument && at <= usable;
      })
      .reduce((sum, { duration }) => sum + duration, 0),
    order: during
      .filter(isApi)
      .toSorted((one, other) => one.start - other.start)
      .map(
        ({ path, start, end }) =>
          `${path} ${String(Math.round(start - chosen))}-${String(Math.round(end - chosen))}`,
      ),
  };
};

test("time from choosing an organization until its page can be used", async ({
  organizations: { email, first, second },
  page,
}, testInfo) => {
  // timeout: fourteen switches are measured one after another
  test.setTimeout(300_000);
  await page.goto("/chat", { waitUntil: "commit" });
  await expectOrganizationHome(page);
  const sent = recordRequests(page);
  const parts: ReturnType<typeof split>[] = [];
  const measured: {
    usable: number;
    blank: number;
    empty: number;
    pictures: number;
  }[] = [];
  for (let turn = 0; turn < WARM_UP + SWITCHES; turn += 1) {
    const target = turn % 2 === 0 ? second : first;
    await openOrganizationMenu(page, email);
    const item = page.getByRole("menuitemradio", { name: target.name });
    await expect(item).toBeVisible();
    const opened = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/organization/set-active"),
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );
    // The page of the organization left keeps its own field until it goes.
    await page
      .getByRole("textbox", { name: /type your question/iu })
      .evaluate((field) => {
        if (field instanceof HTMLElement) {
          field.dataset["former"] = "";
        }
      });
    // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the elapsed real time is what is measured
    const start = performance.now();
    // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the elapsed real time is what is measured
    const chosen = Date.now();
    let field = 0;
    await item.click();
    const usable = (async () => {
      expect((await opened).ok()).toBe(true);
      await expect(
        page.locator('[contenteditable="true"]:not([data-former])').first(),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
      await expectOrganizationHome(page);
      // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the elapsed real time is what is measured
      field = Date.now();
      await page.getByRole("textbox", { name: /type your question/iu }).click();
      // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the elapsed real time is what is measured
      return performance.now() - start;
    })();
    const { blank, empty, pictures } = await blankShare(page, usable);
    if (turn === WARM_UP) {
      await page.screenshot({ path: testInfo.outputPath("switched.png") });
    }
    if (turn >= WARM_UP) {
      const elapsed = await usable;
      measured.push({ usable: elapsed, blank, empty, pictures });
      parts.push(
        split({
          chosen,
          usable: chosen + elapsed,
          field,
          sent,
          shown: await readDocument(page),
        }),
      );
    }
    await openOrganizationMenu(page, email);
    await expect(
      page.getByRole("menuitemradio", { name: target.name, checked: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
  const times = measured.map(({ usable }) => Math.round(usable));
  process.stdout.write(
    `\nSWITCH ${JSON.stringify({
      median: median(times),
      min: Math.min(...times),
      max: Math.max(...times),
      times,
      blank: measured.reduce((sum, { blank }) => sum + blank, 0),
      empty: measured.reduce((sum, { empty }) => sum + empty, 0),
      pictures: measured.reduce((sum, { pictures }) => sum + pictures, 0),
    })}\n`,
  );
  const keys = [
    "setActive",
    "document",
    "scriptsUntilSession",
    "session",
    "routeData",
    "draw",
    "firstClick",
    "total",
    "newDocument",
    "paintedAfter",
    "scripts",
    "fetchedScripts",
    "apiRequests",
    "longTasks",
  ] as const;
  process.stdout.write(
    `\nPARTS ${JSON.stringify(
      Object.fromEntries(
        keys.map((key) => {
          const values = parts.map((part) => Math.round(part[key]));
          return [
            key,
            {
              median: median(values),
              min: Math.min(...values),
              max: Math.max(...values),
            },
          ];
        }),
      ),
    )}\n`,
  );
  process.stdout.write(`\nREQUESTS ${JSON.stringify(parts.at(-1)?.order)}\n`);
  await chooseOrganization(page, { email, name: first.name });
  await expectOrganizationHome(page);
});
