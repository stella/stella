/**
 * A reference chip never makes the chat composer scroll sideways.
 *
 * The bench at `/dev?visual=chat-composer-reference` mounts the product's
 * composer at 300px, the width of a docked chat panel, with a document
 * mention whose name is wider than the editor. Every project runs this, so
 * it is measured under `ar` (RTL) as well.
 */

import type { Locator, Page } from "@playwright/test";

import { TOUCH_TARGET_REACH_PX } from "@stll/ui/touch-target";

import { composerReferenceStates } from "../../src/routes/dev/-visual-metadata";
import { findControlsOverText } from "../helpers/control-over-text";
import {
  expect,
  ROW_VIEWPORTS,
  stableBoundingBox,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";
import { newWatchedContext } from "../helpers/storm-watch-fixture";

const CHIP = '[data-chip-kind="reference"]';
// Subpixel layout can put an edge a fraction past its container.
const EPSILON_PX = 0.5;

for (const state of composerReferenceStates) {
  test(`the ${state} composer keeps its reference chip inside the editor`, async ({
    page,
  }) => {
    await page.goto("/dev?visual=chat-composer-reference", {
      waitUntil: "domcontentloaded",
    });
    const section = page.locator(
      `[data-playground-section="chat-composer-reference:${state}"]`,
    );
    const editor = section.getByRole("textbox");
    const chip = section.locator(CHIP);
    await expect(chip).toBeVisible();
    await waitForStableGeometry(page, section);

    const geometry = await editor.evaluate((element, selector) => {
      const pill = element.querySelector(selector);
      if (!(pill instanceof HTMLElement)) {
        throw new TypeError("The composer rendered no reference chip.");
      }
      const box = element.getBoundingClientRect();
      const chipBox = pill.getBoundingClientRect();
      return {
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        editor: { left: box.left, right: box.right },
        chip: { left: chipBox.left, right: chipBox.right },
      };
    }, CHIP);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
    expect(geometry.chip.left).toBeGreaterThanOrEqual(
      geometry.editor.left - EPSILON_PX,
    );
    expect(geometry.chip.right).toBeLessThanOrEqual(
      geometry.editor.right + EPSILON_PX,
    );

    // Static editor chips retain the full name without adding a control.
    const label = await chip.locator("bdi").textContent();
    await expect(chip).not.toHaveAttribute("title");
    await expect(chip).toHaveAccessibleName(label ?? "");
    await expect(chip).not.toHaveRole("button");
    // However the draft lays the composer out, no control covers its text.
    expect(await findControlsOverText(section)).toEqual([]);
  });
}

// A draft taller than the text region scrolls inside it, the text across the
// box over the control row: the controls never sit beside or over a line.
test("the long draft scrolls above the composer's control row", async ({
  page,
}) => {
  await page.goto("/dev?visual=chat-composer-reference", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator(
    '[data-playground-section="chat-composer-reference:compact-draft"]',
  );
  const frame = section.locator('[data-slot="composer-frame"]');
  await expect(frame).toHaveAttribute("data-composer-layout", "stacked");
  await waitForStableGeometry(page, section);

  const geometry = await frame.evaluate((box) => {
    const rect = (selector: string) => {
      const element = box.querySelector(selector);
      if (element === null) {
        throw new Error(`The composer has no ${selector}.`);
      }
      const { top, bottom, left, right } = element.getBoundingClientRect();
      return { top, bottom, left, right };
    };
    const viewport = box.querySelector('[data-slot="scroll-area-viewport"]');
    const { left, right } = box.getBoundingClientRect();
    return {
      box: { left, right },
      region: rect('[data-slot="composer-text-region"]'),
      trailing: rect('[data-slot="composer-trailing"]'),
      leading: rect('[data-slot="composer-leading"]'),
      overflows:
        viewport !== null && viewport.scrollHeight > viewport.clientHeight,
    };
  });
  expect(Math.round(geometry.region.bottom - geometry.region.top)).toBe(320);
  expect(geometry.overflows).toBe(true);
  expect(geometry.trailing.top).toBeGreaterThanOrEqual(
    geometry.region.bottom - EPSILON_PX,
  );
  expect(geometry.leading.top).toBeGreaterThanOrEqual(
    geometry.region.bottom - EPSILON_PX,
  );
  // The region spans the box, so its scrollbar sits at the box's edge.
  expect(geometry.region.right - geometry.region.left).toBeGreaterThan(
    geometry.box.right - geometry.box.left - 20,
  );
  expect(await findControlsOverText(section)).toEqual([]);
});

const [PHONE_VIEWPORT, DESKTOP_VIEWPORT] = ROW_VIEWPORTS;

// A skill's name says what the message asks for: it is cut only when it is
// longer than its line, never at a fixed share of it.
const UNCUT_SKILL_NAMES = [
  {
    where: "a docked chat's field",
    section: "chat-composer-reference:short-skill",
    name: "pravni-vyklad",
    viewport: DESKTOP_VIEWPORT,
  },
  {
    where: "a phone's field",
    section: "chat-composer-reference:reply-skill",
    name: "Navrhnout odpověď",
    viewport: PHONE_VIEWPORT,
  },
  {
    where: "a wide field",
    section: "chat-composer-reference:long-skill",
    name: "Posouzení nabídek ve veřejné zakázce 2026",
    viewport: DESKTOP_VIEWPORT,
  },
  {
    where: "a sent message",
    section: "sent-skill",
    name: "Posouzení nabídek ve veřejné zakázce 2026",
    viewport: DESKTOP_VIEWPORT,
  },
];

for (const { where, section, name, viewport } of UNCUT_SKILL_NAMES) {
  test.describe(`a skill's name in ${where}`, () => {
    test.use({ viewport });

    test("is not cut", async ({ page }) => {
      await page.goto("/dev?visual=chat-composer-reference", {
        waitUntil: "domcontentloaded",
      });
      const bench = page.locator(`[data-playground-section="${section}"]`);
      const label = bench.locator(`${CHIP} [data-slot="truncated-text"]`);
      await expect(label).toHaveText(name);
      await waitForStableGeometry(page, bench);
      const widths = await label.evaluate((element) => ({
        client: element.clientWidth,
        scroll: element.scrollWidth,
      }));
      expect(widths.scroll).toBeLessThanOrEqual(widths.client);
    });
  });
}

test("an empty composer has nothing to scroll", async ({ page }) => {
  await page.goto("/dev?visual=chat-composer-reference", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator(
    '[data-playground-section="chat-composer-reference:empty"]',
  );
  const viewport = section.locator('[data-slot="scroll-area-viewport"]');
  await expect(
    section.locator('[data-slot="composer-text"] [data-slot="truncated-text"]'),
  ).toBeVisible();
  await waitForStableGeometry(page, section);
  const heights = await viewport.evaluate((element) => ({
    client: element.clientHeight,
    scroll: element.scrollHeight,
  }));
  expect(heights.scroll).toBe(heights.client);
});

// A chip clamped to the line still leaves room for the space and caret after
// it, so typing continues beside the chip rather than on a line of its own.
for (const state of ["compact-long", "compact-short"] as const) {
  test(`the caret stays on the ${state} reference chip's line`, async ({
    page,
  }) => {
    await page.goto("/dev?visual=chat-composer-reference", {
      waitUntil: "domcontentloaded",
    });
    const section = page.locator(
      `[data-playground-section="chat-composer-reference:${state}"]`,
    );
    const editor = section.getByRole("textbox");
    await expect(section.locator(CHIP)).toBeVisible();
    await waitForStableGeometry(page, section);

    const lines = await editor.evaluate((element, selector) => {
      const pill = element.querySelector(selector);
      // A collapsed range at a line end reports an empty box, so measure the
      // space the caret follows: the last character of the draft.
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let last: Text | null = null;
      for (
        let node = walker.nextNode();
        node !== null;
        node = walker.nextNode()
      ) {
        if (node instanceof Text) {
          last = node;
        }
      }
      if (
        !(pill instanceof HTMLElement) ||
        last === null ||
        pill.contains(last)
      ) {
        throw new Error("The composer has no chip or no text after it.");
      }
      const range = document.createRange();
      range.setStart(last, last.length - 1);
      range.setEnd(last, last.length);
      const space = range.getBoundingClientRect();
      const chipBox = pill.getBoundingClientRect();
      return {
        spaceMiddle: space.top + space.height / 2,
        chipTop: chipBox.top,
        chipBottom: chipBox.bottom,
      };
    }, CHIP);
    expect(lines.spaceMiddle).toBeGreaterThan(lines.chipTop);
    expect(lines.spaceMiddle).toBeLessThan(lines.chipBottom);
  });
}

test("inline pill hints follow keyboard focus without changing activation", async ({
  page,
}) => {
  await page.goto("/dev?visual=chat-composer-reference", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator('[data-playground-section="inline-pill-hints"]');
  await expect(section).toBeVisible();
  await section.getByTestId("hint-start").focus();
  await page.keyboard.press("Tab");
  const title = section.getByRole("button", {
    name: "Title fallback",
    exact: true,
  });
  await expect(title).toBeFocused();
  const popup = page.locator('[data-slot="tooltip-popup"][data-open]');
  await expect(popup).toHaveCount(1);
  await expect(popup).toBeVisible();
  await expect(popup).toHaveText("Full matter name from title");
  await page.keyboard.press("Tab");
  const rich = section.getByRole("button", { name: "Rich hint", exact: true });
  await expect(rich).toBeFocused();
  await expect(popup).toHaveCount(1);
  await expect(popup).toBeVisible();
  await expect(popup.locator("strong")).toHaveText("Rich matter context");
  await expect(section.locator("[title]")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(section.getByTestId("hint-activations")).toHaveText("1");
  await page.keyboard.press("Tab");
  await expect(section.getByTestId("hint-end")).toBeFocused();
});

for (const source of ["skill", "prompt"] as const) {
  test(`the ${source} editor chip owns one focusable hint and opens its editor`, async ({
    page,
  }) => {
    await page.goto("/dev?visual=chat-composer-reference", {
      waitUntil: "domcontentloaded",
    });
    const section = page.locator(
      '[data-playground-section="pasted-reference-hints"]',
    );
    const node = section.locator(`[data-source="${source}"]`);
    const trigger = node.getByRole("button");
    await expect(trigger).toHaveCount(1);
    await expect(trigger).toBeVisible();
    await expect(trigger.locator("button, [tabindex='0']")).toHaveCount(0);
    const label = await node.locator("bdi").textContent();
    await trigger.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await expect(
      page.locator('[data-slot="tooltip-popup"][data-open]'),
    ).toHaveText(label ?? "");
    await page.keyboard.press("Enter");
    const popup = page.locator('[data-slot="popover-popup"]');
    await expect(popup.locator("textarea")).toBeVisible();
    await expect(popup.getByRole("button").first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(popup.locator("textarea")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  });
}

/** The chip scale's height; a finger's target never grows the drawing. */
const CHIP_HEIGHT_PX = 20;
/** Inside a 20px chip's touch reach but outside its drawing. */
const NEAR_EDGE_PX = CHIP_HEIGHT_PX / 2 + TOUCH_TARGET_REACH_PX - 1;
/** Inside a control's touch reach but outside its drawing, from its centre. */
const nearEdge = (size: number) => size / 2 + TOUCH_TARGET_REACH_PX - 1;

const newPhoneContext = async (
  browser: Parameters<typeof newWatchedContext>[0],
  baseURL: string | undefined,
) =>
  await newWatchedContext(browser, {
    ...(baseURL === undefined ? {} : { baseURL }),
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });

type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };

/**
 * Which of the named controls the browser hits at each point: the name of
 * the control the topmost element at that point belongs to, or `null`.
 */
const ownersAt = async (
  page: Page,
  controls: Record<string, Locator>,
  points: Point[],
): Promise<(string | null)[]> => {
  const handles = await Promise.all(
    Object.entries(controls).map(
      async ([name, locator]) => [name, await locator.elementHandle()] as const,
    ),
  );
  return await page.evaluate(
    ({ named, at }) =>
      at.map(({ x, y }) => {
        const hit = document.elementFromPoint(x, y);
        const owner = named.find(
          ([, element]) => hit !== null && element.contains(hit),
        );
        return owner === undefined ? null : owner[0];
      }),
    { named: handles, at: points },
  );
};

const centreOf = async (
  page: Page,
  locator: Locator,
): Promise<Point & { box: Box }> => {
  const box = await stableBoundingBox(page, locator);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};

test("stacked hint-bearing chips each own their target and the gap between them", async ({
  browser,
  baseURL,
}) => {
  const context = await newPhoneContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.goto("/dev?visual=chat-composer-reference", {
      waitUntil: "domcontentloaded",
    });
    const section = page.locator(
      '[data-playground-section="inline-pill-hints"]',
    );
    const title = section.getByRole("button", {
      name: "Title fallback",
      exact: true,
    });
    const rich = section.getByRole("button", {
      name: "Rich hint",
      exact: true,
    });
    await expect(rich).toBeVisible();
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(true);
    // Hit testing and taps read the viewport, so the bench must be in it.
    await section.scrollIntoViewIfNeeded();
    await waitForStableGeometry(page, section);
    const paintedReference = await stableBoundingBox(
      page,
      section.getByRole("group"),
    );
    const upper = await centreOf(page, title);
    const lower = await centreOf(page, rich);
    // Drawn at the chip scale, as the static pill beside them is.
    expect(upper.box.height).toBe(paintedReference.height);
    expect(upper.box.height).toBe(CHIP_HEIGHT_PX);
    expect(lower.box.height).toBe(CHIP_HEIGHT_PX);

    const gapMiddle = (upper.box.y + upper.box.height + lower.box.y) / 2;
    expect(
      await ownersAt(page, { title, rich }, [
        { x: upper.x, y: upper.y },
        { x: upper.x, y: upper.y - NEAR_EDGE_PX },
        { x: upper.x, y: upper.y + NEAR_EDGE_PX },
        { x: lower.x, y: lower.y - NEAR_EDGE_PX },
        { x: lower.x, y: lower.y },
        { x: lower.x, y: lower.y + NEAR_EDGE_PX },
        { x: lower.x, y: gapMiddle },
      ]),
    ).toEqual(["title", "title", "title", "rich", "rich", "rich", null]);

    // A tap just below the upper pill's drawing stays with it; one just above
    // the lower pill's drawing activates the lower pill.
    const activations = page.getByTestId("hint-activations");
    await expect(activations).toHaveText("0");
    await page.touchscreen.tap(upper.x, upper.y + NEAR_EDGE_PX);
    await expect(activations).toHaveText("0");
    await page.touchscreen.tap(lower.x, lower.y - NEAR_EDGE_PX);
    await expect(activations).toHaveText("1");
  } finally {
    await context.close();
  }
});

test("a wrapped attachment tray gives every title, Expand and Remove its own target", async ({
  browser,
  baseURL,
}) => {
  const context = await newPhoneContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.goto("/dev?visual=chat-composer-reference", {
      waitUntil: "domcontentloaded",
    });
    const section = page.locator(
      '[data-playground-section="attachment-chip-targets"]',
    );
    const chips = section.locator('[data-chip-kind="pasted_text"]');
    await expect(chips).toHaveCount(3);
    await expect(chips.nth(0).getByRole("button")).toHaveCount(3);
    await section.scrollIntoViewIfNeeded();
    await waitForStableGeometry(page, section);

    // By position, as the chip lays them out (the names are translated under
    // `ar`): the title, then Expand, then Remove.
    const controlsOf = (index: number) => {
      const controls = chips.nth(index).getByRole("button");
      return {
        title: controls.nth(0),
        expand: controls.nth(1),
        remove: controls.nth(2),
      };
    };
    const first = controlsOf(0);
    const second = controlsOf(1);
    const firstChip = await centreOf(page, chips.nth(0));
    const secondChip = await centreOf(page, chips.nth(1));
    // The tray is narrower than two chips: the second starts a new row.
    expect(secondChip.box.y).toBeGreaterThan(
      firstChip.box.y + firstChip.box.height,
    );
    for (const chip of [firstChip, secondChip]) {
      expect(chip.box.height).toBe(CHIP_HEIGHT_PX);
    }

    const expand = await centreOf(page, first.expand);
    const remove = await centreOf(page, first.remove);
    const title = await centreOf(page, first.title);
    // Just past each action's drawing toward the other, inside its own
    // touch reach, in reading order (RTL too).
    const towardRemove = Math.sign(remove.x - expand.x);
    const towardExpand = expand.x + towardRemove * nearEdge(expand.box.width);
    const towardRemoveEdge =
      remove.x - towardRemove * nearEdge(remove.box.width);
    // The title's last pixel before the actions, at whichever side they sit.
    const titleEnd =
      expand.x > title.x ? title.box.x + title.box.width - 1 : title.box.x + 1;
    const rowsMiddle =
      (firstChip.box.y + firstChip.box.height + secondChip.box.y) / 2;
    expect(
      await ownersAt(
        page,
        {
          "first title": first.title,
          "first expand": first.expand,
          "first remove": first.remove,
          "second title": second.title,
          "second expand": second.expand,
          "second remove": second.remove,
        },
        [
          { x: expand.x, y: expand.y },
          { x: remove.x, y: remove.y },
          // Each action's reach toward the other stays its own.
          { x: towardExpand, y: expand.y },
          { x: towardRemoveEdge, y: expand.y },
          // Inside each target's top and bottom edges, outside the drawing.
          { x: expand.x, y: expand.y - nearEdge(expand.box.height) },
          { x: remove.x, y: remove.y + nearEdge(remove.box.height) },
          // The title's last pixel stays the title's.
          { x: titleEnd, y: title.y },
          // Between the wrapped rows, no control answers.
          { x: expand.x, y: rowsMiddle },
        ],
      ),
    ).toEqual([
      "first expand",
      "first remove",
      "first expand",
      "first remove",
      "first expand",
      "first remove",
      "first title",
      null,
    ]);

    const lastAction = page.getByTestId("chip-action");
    await page.touchscreen.tap(towardExpand, expand.y);
    await expect(lastAction).toHaveText("expand:first");
    await page.touchscreen.tap(towardRemoveEdge, expand.y);
    await expect(lastAction).toHaveText("remove:first");
    await page.touchscreen.tap(
      expand.x,
      expand.y - nearEdge(expand.box.height),
    );
    await expect(lastAction).toHaveText("expand:first");
    const secondExpand = await centreOf(page, second.expand);
    await page.touchscreen.tap(
      secondExpand.x,
      secondExpand.y - nearEdge(secondExpand.box.height),
    );
    await expect(lastAction).toHaveText("expand:second");
  } finally {
    await context.close();
  }
});

test("a history row's context chips keep their height and never overlap on a phone", async ({
  browser,
  baseURL,
}) => {
  const context = await newPhoneContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.goto("/dev?visual=chat-composer-reference", {
      waitUntil: "domcontentloaded",
    });
    const section = page.locator(
      '[data-playground-section="history-context-line"]',
    );
    await expect(section.locator(CHIP)).toHaveCount(3);
    await waitForStableGeometry(page, section);
    const geometry = await section.evaluate((line, chipSelector) => {
      const lineBox = line.getBoundingClientRect();
      return {
        line: { left: lineBox.left, right: lineBox.right },
        chips: [...line.querySelectorAll(chipSelector)].map((chip) => {
          const box = chip.getBoundingClientRect();
          return {
            text: chip.textContent,
            left: box.left,
            right: box.right,
            height: box.height,
          };
        }),
      };
    }, CHIP);

    const chips = geometry.chips.toSorted((a, b) => a.left - b.left);
    for (const chip of chips) {
      expect(chip.height, `${chip.text} grew past the chip scale`).toBe(
        CHIP_HEIGHT_PX,
      );
      expect(chip.right).toBeLessThanOrEqual(geometry.line.right + EPSILON_PX);
      expect(chip.left).toBeGreaterThanOrEqual(geometry.line.left - EPSILON_PX);
    }
    // Each chip ends before the next one starts.
    let before: (typeof chips)[number] | undefined;
    for (const chip of chips) {
      if (before !== undefined) {
        expect(
          before.right,
          `${before.text} runs into ${chip.text}`,
        ).toBeLessThanOrEqual(chip.left + EPSILON_PX);
      }
      before = chip;
    }
  } finally {
    await context.close();
  }
});

const INLINE_SCALE_DIRECTIONS = ["ltr", "rtl"] as const;
const INLINE_SCALE_ROWS = ["question", "bubble", "body"] as const;
const INLINE_SCALE_SAMPLES = [
  "skill",
  "plain-pill",
  "interactive-pill",
  "linked-pill",
  "pasted",
] as const;
const BASELINE_TOLERANCE_PX = 1;

test("in-text chips match surrounding font, baseline, line height and diacritic clearance in LTR and RTL", async ({
  page,
}) => {
  await page.goto("/dev?visual=chat-composer-reference", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator('[data-playground-section="inline-chip-scale"]');
  await expect(section).toBeVisible();
  await waitForStableGeometry(page, section);

  const measurements = await section.evaluate(
    (root, { directions, rows, samples }) => {
      const makeProbe = () => {
        const probe = document.createElement("span");
        probe.style.display = "inline-block";
        probe.style.width = "0";
        probe.style.height = "0";
        probe.style.overflow = "hidden";
        probe.style.verticalAlign = "baseline";
        return probe;
      };

      const results: {
        dir: string;
        row: string;
        sample: string;
        sentenceFontSize: string;
        sentenceFontWeight: string;
        labelFontSize: string;
        labelFontWeight: string;
        plainLineHeight: number;
        chipLineHeight: number;
        baselineDiff: number;
        labelScrollHeight: number;
        labelClientHeight: number;
        chipHeight: number;
      }[] = [];

      for (const dir of directions) {
        const dirBox = root.querySelector(`[data-scale-dir="${dir}"]`);
        if (!(dirBox instanceof HTMLElement)) {
          throw new Error(`Missing scale direction ${dir}`);
        }
        for (const row of rows) {
          const rowBox = dirBox.querySelector(`[data-scale-row="${row}"]`);
          if (!(rowBox instanceof HTMLElement)) {
            throw new Error(`Missing scale row ${dir}/${row}`);
          }
          const plain = rowBox.querySelector('[data-scale-sample="plain"]');
          if (!(plain instanceof HTMLElement)) {
            throw new Error(`Missing plain sample ${dir}/${row}`);
          }
          const plainLineHeight = plain.getBoundingClientRect().height;

          for (const sample of samples) {
            const sentence = rowBox.querySelector(
              `[data-scale-sample="${sample}"]`,
            );
            if (!(sentence instanceof HTMLElement)) {
              throw new Error(`Missing sample ${dir}/${row}/${sample}`);
            }
            const chip = sentence.querySelector("[data-chip-kind]");
            const label = sentence.querySelector(
              '[data-slot="truncated-text"]',
            );
            if (
              !(chip instanceof HTMLElement) ||
              !(label instanceof HTMLElement)
            ) {
              throw new Error(
                `Missing chip or label in ${dir}/${row}/${sample}`,
              );
            }
            const sentenceStyle = getComputedStyle(sentence);
            const labelStyle = getComputedStyle(label);
            const chipLineHeight = sentence.getBoundingClientRect().height;
            const chipHeight = chip.getBoundingClientRect().height;
            const labelScrollHeight = label.scrollHeight;
            const labelClientHeight = label.clientHeight;

            const sentenceProbe = makeProbe();
            const labelProbe = makeProbe();
            sentence.append(sentenceProbe);
            label.append(labelProbe);
            try {
              const sentenceBaseline =
                sentenceProbe.getBoundingClientRect().bottom;
              const labelBaseline = labelProbe.getBoundingClientRect().bottom;
              results.push({
                dir,
                row,
                sample,
                sentenceFontSize: sentenceStyle.fontSize,
                sentenceFontWeight: sentenceStyle.fontWeight,
                labelFontSize: labelStyle.fontSize,
                labelFontWeight: labelStyle.fontWeight,
                plainLineHeight,
                chipLineHeight,
                baselineDiff: Math.abs(labelBaseline - sentenceBaseline),
                labelScrollHeight,
                labelClientHeight,
                chipHeight,
              });
            } finally {
              sentenceProbe.remove();
              labelProbe.remove();
            }
          }
        }
      }
      return results;
    },
    {
      directions: INLINE_SCALE_DIRECTIONS,
      rows: INLINE_SCALE_ROWS,
      samples: INLINE_SCALE_SAMPLES,
    },
  );

  for (const item of measurements) {
    const tag = `${item.dir}/${item.row}/${item.sample}`;
    expect(item.labelFontSize, `${tag} font-size`).toBe(item.sentenceFontSize);
    expect(item.labelFontWeight, `${tag} font-weight`).toBe(
      item.sentenceFontWeight,
    );
    expect(
      item.chipLineHeight,
      `${tag} made its line taller than a plain sentence`,
    ).toBeLessThanOrEqual(item.plainLineHeight + EPSILON_PX);
    expect(
      item.baselineDiff,
      `${tag} baseline drifted from sentence`,
    ).toBeLessThanOrEqual(BASELINE_TOLERANCE_PX);
    expect(
      item.labelScrollHeight,
      `${tag} clipped descenders or diacritics`,
    ).toBeLessThanOrEqual(item.labelClientHeight);
  }

  // Every chip kind in the same sentence scale shares one height.
  for (const dir of INLINE_SCALE_DIRECTIONS) {
    for (const row of INLINE_SCALE_ROWS) {
      const group = measurements.filter(
        (item) => item.dir === dir && item.row === row,
      );
      const first = group.at(0);
      expect(first).toBeDefined();
      if (first === undefined) {
        continue;
      }
      for (const item of group) {
        expect(
          Math.abs(item.chipHeight - first.chipHeight),
          `${dir}/${row} ${item.sample} height differs from ${first.sample}`,
        ).toBeLessThanOrEqual(EPSILON_PX);
      }
    }
  }
});
