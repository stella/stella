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

test("a cut value keeps its start in a page that reads the other way", async ({
  page,
}) => {
  await page.goto("/dev?visual=sortable-head", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator('[data-playground-section="truncated-text"]');
  await expect(section).toBeVisible();
  await waitForStableGeometry(page, section);
  const lines = await page.evaluate(() => {
    const values = [
      "Emissions allowance purchase: review of terms",
      "Fund IV",
      "مراجعة شروط شراء حصص الانبعاثات الكربونية",
      "عقد",
    ];
    return (["ltr", "rtl"] as const).flatMap((direction) =>
      values.map((value) => {
        const surroundings = document.createElement("div");
        surroundings.dir = direction;
        const line = document.createElement("p");
        line.className = "truncate";
        line.dataset["loneValue"] = "";
        line.style.width = "120px";
        const name = document.createElement("bdi");
        name.dir = "auto";
        const text = document.createTextNode(value);
        name.append(text);
        line.append(name);
        surroundings.append(line);
        document.body.append(surroundings);
        const first = document.createRange();
        first.setStart(text, 0);
        first.setEnd(text, 1);
        const letter = first.getBoundingClientRect();
        const box = line.getBoundingClientRect();
        const ink = name.getBoundingClientRect();
        const isCut = line.scrollWidth > line.clientWidth;
        const gap =
          direction === "ltr" ? ink.left - box.left : box.right - ink.right;
        surroundings.style.textAlign = "center";
        const centred = name.getBoundingClientRect();
        const offCentre = centred.left - box.left - (box.right - centred.right);
        const result = {
          isCut,
          startShows:
            letter.left >= box.left - 1 && letter.right <= box.right + 1,
          // A value that fits stands on the side its surroundings start from.
          isAligned: isCut || Math.abs(gap) <= 1,
          isCentred: isCut || Math.abs(offCentre) <= 1,
          keepsDirection: getComputedStyle(line).direction === direction,
        };
        surroundings.remove();
        return result;
      }),
    );
  });
  expect(lines).toEqual(
    [true, false, true, false, true, false, true, false].map((isCut) => ({
      isCut,
      startShows: true,
      isAligned: true,
      isCentred: true,
      keepsDirection: true,
    })),
  );
});

test("a clipped name inside a sentence stays isolated", async ({ page }) => {
  await page.goto("/dev?visual=sortable-head", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator('[data-playground-section="truncated-text"]');
  await expect(section).toBeVisible();
  await waitForStableGeometry(page, section);
  const name = await page.evaluate(() => {
    const line = document.createElement("p");
    line.dir = "ltr";
    line.className = "truncate";
    const value = document.createElement("bdi");
    value.dir = "auto";
    value.append("مراجعة شروط شراء حصص الانبعاثات");
    line.append("Close ", value);
    document.body.append(line);
    const { direction, unicodeBidi } = getComputedStyle(value);
    line.remove();
    return { direction, unicodeBidi };
  });
  expect(name).toEqual({ direction: "rtl", unicodeBidi: "isolate" });
});
