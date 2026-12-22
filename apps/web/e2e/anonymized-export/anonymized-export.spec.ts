import { expect } from "@playwright/test";

import { test } from "../helpers/storm-watch-fixture";

test("rebuilds rotated pages from masked pixels and removes source data", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });

  const result = await page.evaluate(
    async () => await window.runAnonymizedExportCheck(),
  );

  expect(result.source.pageCount).toBe(2);
  expect(result.source.pageRotations).toEqual([0, 90]);
  expect(result.source.hasAttachments).toBe(true);
  expect(result.source.metadata.author).toBe("Privileged author");
  expect(result.source.metadata.title).toBe("Privileged matter title");
  expect(result.source.text).toContain("Secret Person");
  expect(result.source.text).toContain("secret@example.test");

  expect(result.output.pageCount).toBe(2);
  expect(result.output.hasAttachments).toBe(false);
  expect(result.output.text).toBe("");
  expect(JSON.stringify(result.output.metadata)).not.toContain("Privileged");
  expect(result.output.pageRotations).toEqual([0, 0]);

  expect(result.pixels).toHaveLength(2);
  expect(result.pixels.map(({ width, height }) => [width, height])).toEqual([
    [800, 320],
    [320, 800],
  ]);
  for (const pixels of result.pixels) {
    expect(pixels.blackMaskPixelRatio).toBeGreaterThan(0.99);
    expect(pixels.visualMeanAbsoluteError).toBeLessThan(0.5);
  }
});

test("reports every image or vector page and refuses the entire export", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  expect(
    await page.evaluate(async () => await window.runUnsupportedExportCheck()),
  ).toEqual([2, 3, 5]);
});

test("a confirmed copy replaces only the listed pages without rendering them", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const result = await page.evaluate(
    async () => await window.runBlackoutCheck(),
  );
  expect(result.changed).toBe(true);
  expect(result.allRefused).toBe(true);
  expect(result.paints).toEqual([1, 4]);
  expect(result.text).toBe("");
  expect(
    result.pages.map(({ width, height, allBlack }) => [
      width,
      height,
      allBlack,
    ]),
  ).toEqual([
    [800, 320, false],
    [800, 320, true],
    [320, 800, true],
    [800, 320, false],
    [320, 800, true],
  ]);
  for (const retained of result.pages.filter(({ allBlack }) => !allBlack)) {
    expect(retained.publicInk).toBeGreaterThan(0.01);
    expect(retained.mask).toBeGreaterThan(0.99);
  }
  expect(result.pages.at(0)?.manual).toBe(0);
  expect(result.pages.at(3)?.manual).toBeGreaterThan(0.99);
});

test("rejects oversized pages and cumulative document rasters", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  expect(
    await page.evaluate(
      async () =>
        await window.runExportLimitCheck({ pageCount: 1, pageSize: 2001 }),
    ),
  ).toBe("A page exceeds the anonymized export size limit");
  // Each page fits the individual limit; only their combined size is excessive.
  expect(
    await page.evaluate(
      async () =>
        await window.runExportLimitCheck({ pageCount: 5, pageSize: 2000 }),
    ),
  ).toBe("The document exceeds the anonymized export size limit");
});

test("blacks out text under an area drawn with the mouse", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const secrets = await page.evaluate(
    async () => await window.showManualRedactionPages(),
  );
  expect(secrets).toHaveLength(2);
  // Drag from just outside the secret's corner to just past the opposite one.
  for (const secret of secrets) {
    await page.mouse.move(secret.left - 3, secret.top - 3);
    await page.mouse.down();
    await page.mouse.move(secret.right + 3, secret.bottom + 3, { steps: 5 });
    await page.mouse.up();
  }

  const result = await page.evaluate(
    async () => await window.runManualRedactionExportCheck(),
  );

  expect(result.areaCount).toBe(2);
  expect(result.sourceText).toContain("Undetected 4711");
  expect(result.outputText).toBe("");
  expect(result.secretBlackRatio).toHaveLength(2);
  for (const { source, output } of result.secretBlackRatio) {
    // Glyphs alone leave most of the secret's box unpainted.
    expect(source).toBeLessThan(0.5);
    expect(output).toBeGreaterThan(0.99);
  }
  expect(result.areaBlackRatio).toHaveLength(2);
  for (const ratio of result.areaBlackRatio) {
    expect(ratio).toBeGreaterThan(0.99);
  }
  expect(result.otherDocumentError).toBe(
    "The marked areas were drawn on a different version of the file",
  );
  expect(result.otherPageSizeError).toBe(
    "The marked areas were drawn on a different version of the file",
  );
});

for (const rotation of [0, 90, 180, 270] as const) {
  test(`selects text over a rendered page at ${rotation} degrees`, async ({
    page,
  }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const { left, top, right, bottom } = await page.evaluate(
      async (angle) => await window.showViewerText(angle),
      rotation,
    );
    const vertical = rotation === 90 || rotation === 270;
    await page.mouse.move(
      vertical ? (left + right) / 2 : left + 1,
      vertical ? top + 1 : (top + bottom) / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      vertical ? (left + right) / 2 : right - 1,
      vertical ? bottom - 1 : (top + bottom) / 2,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(
        async () =>
          await page.evaluate(() => getSelection()?.toString().trim()),
      )
      .toBe("Delivery");
  });
}

test("opens only the portfolio PDF in the viewer worker", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  expect(await page.evaluate(async () => await window.openPortfolio())).toEqual(
    ["child.PDF", "Inside portfolio"],
  );
});

test("the Darkline mark reader resolves the second occurrence on the same page", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  expect(await page.evaluate(async () => await window.readRepeatedMark())).toBe(
    115,
  );
});
