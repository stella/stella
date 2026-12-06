import { SSR_BUSY_CAUSE, SSR_BUSY_CAUSE_HEADER } from "../../src/ssr-busy";
import { gotoWithBusyRetry } from "../helpers/busy-navigation";
import { respond, staticBody } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";

test.use({ storageState: { cookies: [], origins: [] } });

const BOOT_URL = "http://busy-navigation.test/boot";
const NAVIGATION_BUDGET_MS = 5000;

test("navigation honors one typed SSR busy response", async ({ page }) => {
  let requests = 0;
  await page.route(BOOT_URL, async (route) => {
    requests += 1;
    if (requests === 1) {
      await respond(
        route,
        staticBody({
          status: 503,
          contentType: "text/plain",
          headers: {
            [SSR_BUSY_CAUSE_HEADER]: SSR_BUSY_CAUSE.SHARED_RENDER,
            "Retry-After": "1",
          },
          body: "Busy, retry shortly.\n",
        }),
      );
      return;
    }
    await respond(
      route,
      staticBody({
        contentType: "text/html",
        body: "<main>Reader ready</main>",
      }),
    );
  });

  await gotoWithBusyRetry(page, BOOT_URL, NAVIGATION_BUDGET_MS);
  await expect(page.getByRole("main")).toHaveText("Reader ready");
  expect(requests).toBe(2);
});

test("navigation fails immediately on an untyped 503 with Retry-After", async ({
  page,
  browserErrors,
}) => {
  let requests = 0;
  browserErrors.expectCaptured(
    /Failed to load resource:.*503.*busy-navigation\.test\/boot/u,
  );
  await page.route(BOOT_URL, async (route) => {
    requests += 1;
    await respond(
      route,
      staticBody({
        status: 503,
        contentType: "text/plain",
        headers: { "Retry-After": "0" },
        body: "Service unavailable",
      }),
    );
  });

  await expect(
    gotoWithBusyRetry(page, BOOT_URL, NAVIGATION_BUDGET_MS),
  ).rejects.toThrow("returned 503");
  expect(requests).toBe(1);
});
