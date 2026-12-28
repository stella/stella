import {
  expect,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

test("single-line text keeps descenders, Arabic marks and accents inside the clip", async ({
  page,
}) => {
  await page.goto("/dev?visual=sortable-head", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator('[data-playground-section="truncated-text"]');
  await expect(section).toBeVisible();
  await waitForStableGeometry(page, section);
  const narrow = await section.locator("[data-narrow]").evaluate((line) => ({
    overflows: line.scrollWidth > line.clientWidth,
    whiteSpace: getComputedStyle(line).whiteSpace,
    textOverflow: getComputedStyle(line).textOverflow,
  }));
  expect(narrow).toEqual({
    overflows: true,
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  });
  const measurements = await section
    .locator("[data-baseline]")
    .evaluateAll((markers) =>
      markers.map((marker) => {
        const line = marker.parentElement;
        const ctx = document.createElement("canvas").getContext("2d");
        if (!line || !ctx) {
          throw new Error("Missing text line or canvas context");
        }
        const style = getComputedStyle(line);
        ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const ink = ctx.measureText(line.textContent);
        const baseline = marker.getBoundingClientRect().bottom;
        const box = line.getBoundingClientRect();
        return {
          owner: line.closest("th,td,li,button")?.tagName,
          above: baseline - ink.actualBoundingBoxAscent - box.top,
          below: box.bottom - baseline - ink.actualBoundingBoxDescent,
          overflow: style.overflowY,
        };
      }),
    );
  expect(measurements.map(({ owner }) => owner)).toEqual([
    "TH",
    "TD",
    "TD",
    "LI",
    "BUTTON",
  ]);
  for (const line of measurements) {
    expect(line.overflow).toBe("hidden");
    expect(line.above, line.owner).toBeGreaterThanOrEqual(0);
    expect(line.below, line.owner).toBeGreaterThanOrEqual(0);
  }
});
