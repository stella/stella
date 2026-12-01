import type { BrowserContext, Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { respond, staticBody } from "./route-mock";
import { expect } from "./stable-geometry";

/** Bundles a fixture entry for the browser, as production builds it. */
export const bundleFixture = (entry: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), "app-styled-fixture-"));
  const output = path.join(directory, "fixture.js");
  try {
    execFileSync(
      "bun",
      [
        "build",
        entry,
        "--target=browser",
        "--minify",
        '--define=process.env.NODE_ENV="production"',
        "--outfile",
        output,
      ],
      { maxBuffer: 2 ** 30, stdio: "pipe" },
    );
    return readFileSync(output, "utf-8");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

type OpenAppStyledFixtureOptions = {
  page: Page;
  context: BrowserContext;
  /** Path the fixture page is served at, under `/e2e/`. */
  name: string;
  bundle: string;
};

/**
 * Serves a bare page carrying the app's own stylesheets and runs a fixture
 * bundle in it, so a component renders with the real Tailwind and global
 * rules but without the app shell around it.
 */
export const openAppStyledFixture = async ({
  page,
  context,
  name,
  bundle,
}: OpenAppStyledFixtureOptions) => {
  // Vite injects styles in development; production emits hashed asset links.
  const stylesheetPage = await context.newPage();
  await stylesheetPage.goto("/auth", { waitUntil: "domcontentloaded" });
  await expect
    .poll(
      async () =>
        await stylesheetPage.evaluate(() => {
          const probe = window.document.createElement("div");
          probe.className = "fixed -translate-x-1/2";
          window.document.body.append(probe);
          const position = window.getComputedStyle(probe).position;
          probe.remove();
          return position;
        }),
    )
    .toBe("fixed");
  const styles = await stylesheetPage.evaluate(() =>
    Array.from(
      window.document.querySelectorAll("style, link[rel='stylesheet']"),
    )
      .map((node) => {
        if (node instanceof HTMLLinkElement) {
          const link = node.cloneNode();
          if (!(link instanceof HTMLLinkElement)) {
            throw new TypeError("Stylesheet link clone changed element type");
          }
          link.href = node.href;
          return link.outerHTML;
        }
        return node.outerHTML;
      })
      .join("\n"),
  );
  const fixtureUrl = new URL(`/e2e/${name}`, stylesheetPage.url()).href;
  await stylesheetPage.close();
  await page.route(fixtureUrl, async (route) => {
    await respond(
      route,
      staticBody({
        contentType: "text/html",
        body: `<!doctype html><head>${styles}</head><body><div id="fixture"></div></body>`,
      }),
    );
  });
  await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });
  await expect
    .poll(
      async () =>
        await page.evaluate(() =>
          Array.from(document.querySelectorAll("link[rel='stylesheet']")).every(
            (link) => link instanceof HTMLLinkElement && link.sheet !== null,
          ),
        ),
    )
    .toBe(true);
  await page.addScriptTag({ content: bundle });
};
