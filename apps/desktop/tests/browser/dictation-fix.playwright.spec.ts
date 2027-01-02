import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { isInitialCapitalOf } from "../../src/dictation/dictation-fix";
import type { FixDiff, FixRequest } from "../../src/dictation/dictation-fix";
import {
  emitTauriEvent,
  installTauriIpc,
  tauriInvocations,
  unexpectedTauriCalls,
} from "./tauri-ipc";

/** Mirrors `WIDTH` and `HEIGHT` in `dictation_fix.rs`. */
const INITIAL_SIZE = { width: 440, height: 300 } as const;
const SAMPLE =
  "Dobrý den, pane doktore, posílám návrh smlouvy o dílo. Díky, ahoj čus.";
const LONG_TEXT = Array.from({ length: 10 }, () => SAMPLE).join(" ");

test.use({ deviceScaleFactor: 2 });

const pushMockPair = (
  pairs: { from: string; to: string }[],
  pair: { from: string; to: string },
) => {
  if (
    pairs.some(
      (p) =>
        (p.from === pair.from && p.to === pair.to) ||
        (isInitialCapitalOf(pair.from, p.from) &&
          isInitialCapitalOf(pair.to, p.to)),
    )
  ) {
    return;
  }
  const existingIndex = pairs.findIndex(
    (p) =>
      isInitialCapitalOf(p.from, pair.from) &&
      isInitialCapitalOf(p.to, pair.to),
  );
  if (existingIndex !== -1) {
    pairs[existingIndex] = pair;
    return;
  }
  pairs.push(pair);
};

/** Small mock for `dictation_fix_diff` matching the native word-run contract. */
const mockDiff = (original: string, edited: string): FixDiff => {
  const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const a = words(original);
  const b = words(edited);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  if (start === endA && start === endB) {
    return {
      pairs: [],
      tooLarge: false,
      tooLongRun: false,
      unrememberable: false,
    };
  }
  if (a.length === b.length) {
    const pairs: { from: string; to: string }[] = [];
    let tooLongRun = false;
    let i = start;
    while (i < endA) {
      if (a[i] === b[i]) {
        i += 1;
        continue;
      }
      const runStart = i;
      while (i < endA && a[i] !== b[i]) {
        i += 1;
      }
      if (i - runStart > 3) {
        tooLongRun = true;
      } else {
        pushMockPair(pairs, {
          from: a.slice(runStart, i).join(" "),
          to: b.slice(runStart, i).join(" "),
        });
      }
    }
    return { pairs, tooLarge: false, tooLongRun, unrememberable: false };
  }
  const lenA = endA - start;
  const lenB = endB - start;
  if (lenA === 0 || lenB === 0) {
    return {
      pairs: [],
      tooLarge: false,
      tooLongRun: false,
      unrememberable: false,
    };
  }
  if (lenA > 3 || lenB > 3) {
    return {
      pairs: [],
      tooLarge: false,
      tooLongRun: true,
      unrememberable: false,
    };
  }
  return {
    pairs: [
      {
        from: a.slice(start, endA).join(" "),
        to: b.slice(start, endB).join(" "),
      },
    ],
    tooLarge: false,
    tooLongRun: false,
    unrememberable: false,
  };
};

type OpenOptions = {
  closeHandler?: () => unknown;
  diffHandler?: (args: {
    original: string;
    edited: string;
  }) => FixDiff | Promise<FixDiff>;
  getStateHandler?: () => FixRequest | Promise<FixRequest>;
  language?: string;
  maxHeight?: number;
  maxWidth?: number;
  saveManyHandler?: (args: {
    pairs: { from: string; to: string }[];
  }) => unknown;
  saveSingleHandler?: (args: { from: string; to: string }) => unknown;
  scheme?: "dark" | "light";
};

const openFixPanel = async (
  page: Page,
  request: FixRequest,
  options: OpenOptions = {},
) => {
  const {
    closeHandler = () => true,
    diffHandler = ({ original, edited }) => mockDiff(original, edited),
    getStateHandler = () => request,
    language = "en",
    maxHeight = 900,
    maxWidth = 720,
    saveManyHandler = () => ({ status: "saved" }),
    saveSingleHandler = () => ({ status: "saved" }),
    scheme = "dark",
  } = options;
  await page.setViewportSize(INITIAL_SIZE);
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  const sizes: { width: number; height: number }[] = [];
  await page.exposeFunction(
    "__fitFixDialog",
    async (size: { width: number; height: number }) => {
      const clampedHeight = Math.min(Math.ceil(size.height), maxHeight);
      const clampedWidth = Math.min(Math.ceil(size.width), maxWidth);
      sizes.push({ height: clampedHeight, width: clampedWidth });
      await page.setViewportSize({
        height: clampedHeight,
        width: clampedWidth,
      });
      return { maxHeight, maxWidth };
    },
  );
  await page.exposeFunction(
    "__getFixState",
    async () => await getStateHandler(),
  );
  await page.exposeFunction(
    "__diffFix",
    async (args: { original: string; edited: string }) =>
      await diffHandler(args),
  );
  await page.exposeFunction(
    "__saveManyFix",
    (args: { pairs: { from: string; to: string }[] }) => saveManyHandler(args),
  );
  await page.exposeFunction(
    "__saveSingleFix",
    (args: { from: string; to: string }) => saveSingleHandler(args),
  );
  await page.exposeFunction("__closeFix", () => closeHandler());
  await installTauriIpc(page, {
    windowLabel: "dictation-fix",
    unhandled: "rejectAsUnexpected",
    arg: { language },
    handlers: (data) => {
      const ask = (name: string, argument?: unknown) => {
        const answer: (argument?: unknown) => unknown = Reflect.get(
          window,
          name,
        );
        return answer(argument);
      };
      return {
        account_record_use: () => null,
        desktop_report_error: () => null,
        get_desktop_appearance: () => "system",
        get_desktop_language: () => data.language,
        set_desktop_language: () => null,
        dictation_fix_get_state: () => ask("__getFixState"),
        dictation_fix_diff: (args) => ask("__diffFix", args),
        dictation_fix_save: (args) => ask("__saveSingleFix", args),
        dictation_fix_save_many: (args) => ask("__saveManyFix", args),
        dictation_fix_close: () => ask("__closeFix"),
        fit_static_dialog: (size) => ask("__fitFixDialog", size),
      };
    },
  });
  await page.goto("/");
  return { sizes };
};

test("edits the last dictation, updates status & focus on dismiss, saves on Enter, and closes on Esc", async ({
  page,
}) => {
  const { sizes } = await openFixPanel(page, {
    selection: null,
    lastText: SAMPLE,
    lastTextTruncated: false,
  });

  await expect(page.getByText("Fix your last dictation")).toBeVisible();
  const textarea = page.locator("textarea");
  await expect(textarea).toBeVisible();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveCSS("resize", "none");
  await expect(textarea).toHaveValue(SAMPLE);
  expect(
    await textarea.evaluate(
      (el) =>
        el instanceof HTMLTextAreaElement &&
        el.selectionStart === el.value.length &&
        el.selectionEnd === el.value.length,
    ),
  ).toBe(true);

  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save fix" })).toBeDisabled();
  await expect.poll(() => sizes.length).toBeGreaterThan(0);
  const startHeight = sizes.at(-1)!.height;

  // Edit one word -> row appears at full height, status announces 1 change, window grows.
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await expect
    .poll(
      async () =>
        (await page.locator('[data-slot="fix-row"]').boundingBox())?.height ??
        0,
    )
    .toBeGreaterThanOrEqual(28);
  await expect(page.getByRole("status")).toContainText("1 change found");
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "stella will write it this way on all your devices. Your document stays as it is.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Save fix" })).toBeEnabled();
  await expect.poll(() => sizes.at(-1)!.height).toBeGreaterThan(startHeight);

  // Edit a second word -> two rows and plural "Save fixes".
  await textarea.fill(
    SAMPLE.replace("doktore", "magistře").replace("čus", "čau"),
  );
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(2);
  await expect(page.getByRole("status")).toContainText("2 changes found");
  await expect(page.getByRole("button", { name: "Save fixes" })).toBeEnabled();

  // Removing the first row moves focus to the next row's dismiss button.
  await page
    .getByRole("button", {
      name: "Do not remember: doktore → magistře",
      exact: true,
    })
    .click();
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    }),
  ).toBeFocused();

  // Re-opening shortcut while edited preserves edits.
  await emitTauriEvent(page, "dictation-fix-changed");
  await expect(textarea).toHaveValue(
    SAMPLE.replace("doktore", "magistře").replace("čus", "čau"),
  );

  // Enter saves without inserting a line break.
  await textarea.press("Enter");
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čau" }] }]);

  // Removing the last remaining row returns focus to the textarea.
  await page
    .getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    })
    .click();
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(0);
  await expect(textarea).toBeFocused();

  // Esc closes the panel.
  await page.keyboard.press("Escape");
  await expect
    .poll(
      async () =>
        (await tauriInvocations(page)).filter(
          ({ command }) => command === "dictation_fix_close",
        ).length,
    )
    .toBe(1);
  expect(await unexpectedTauriCalls(page)).toEqual([]);
});

test("save waits for a delayed diff answer before saving on Enter", async ({
  page,
}) => {
  const gate = Promise.withResolvers<boolean>();
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async ({ original, edited }) => {
        await gate.promise;
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  // Press Enter before the diff has answered.
  await textarea.press("Enter");
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);

  gate.resolve(true);
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čau" }] }]);
});

test("putting a word back then pressing Enter saves nothing", async ({
  page,
}) => {
  await openFixPanel(page, {
    selection: null,
    lastText: SAMPLE,
    lastTextTruncated: false,
  });
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await textarea.fill(SAMPLE);
  await textarea.press("Enter");
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(0);
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);
});

test("failed diff clears rows, shows an error, and Enter saves nothing", async ({
  page,
}) => {
  let failDiff = false;
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: ({ original, edited }) => {
        if (failDiff) {
          throw new Error("diff unavailable");
        }
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);

  failDiff = true;
  await textarea.fill(SAMPLE.replace("čus", "čauky"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveText(
    "Changes could not be checked.",
  );
  await textarea.press("Enter");
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);
});

test("refused row shows conflict message and returns focus to the textarea", async ({
  page,
}) => {
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      saveManyHandler: () => ({
        index: 0,
        reason: "conflict",
        status: "refused",
      }),
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await page.getByRole("button", { name: "Save fix" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Conflicts with another change.",
  );
  await expect(textarea).toBeFocused();
});

test("Enter and Escape do nothing during IME composition", async ({ page }) => {
  await openFixPanel(page, {
    selection: null,
    lastText: SAMPLE,
    lastTextTruncated: false,
  });
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);

  await textarea.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        isComposing: true,
        key: "Enter",
      }),
    );
    const escapeEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    Object.defineProperty(escapeEvent, "keyCode", { value: 229 });
    window.dispatchEvent(escapeEvent);
  });

  const calls = await tauriInvocations(page);
  expect(
    calls.filter(({ command }) => command === "dictation_fix_save_many"),
  ).toEqual([]);
  expect(
    calls.filter(({ command }) => command === "dictation_fix_close"),
  ).toEqual([]);
});

test("20 rows at 760x600 scroll inside the panel while keeping textarea and buttons visible", async ({
  page,
}) => {
  const manyPairs = Array.from({ length: 20 }, (_, i) => ({
    from: `word${i}`,
    to: `fixed${i}`,
  }));
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: () => ({
        pairs: manyPairs,
        tooLarge: false,
        tooLongRun: false,
        unrememberable: false,
      }),
      maxHeight: 536,
      maxWidth: 696,
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(`${SAMPLE} edited`);
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(20);
  await expect
    .poll(async () => await page.evaluate(() => window.innerHeight))
    .toBeLessThanOrEqual(536);

  const layout = await page.evaluate(() => {
    const main = document.querySelector("main")?.getBoundingClientRect();
    const area = document.querySelector("textarea")?.getBoundingClientRect();
    const save = [...document.querySelectorAll("button")]
      .at(-1)
      ?.getBoundingClientRect();
    const scrollViewport = document.querySelector(
      '[data-slot="scroll-area-viewport"]',
    );
    if (!main || !area || !save || !(scrollViewport instanceof HTMLElement)) {
      return null;
    }
    return {
      buttonsVisible: save.bottom <= window.innerHeight + 1,
      panelFits: main.height <= window.innerHeight + 1,
      rowsScroll: scrollViewport.scrollHeight > scrollViewport.clientHeight,
      textareaVisible: area.top >= 0 && area.bottom <= window.innerHeight,
    };
  });
  expect(layout).toEqual({
    buttonsVisible: true,
    panelFits: true,
    rowsScroll: true,
    textareaVisible: true,
  });
});

test("shows truncated notice and too-large notice distinctly", async ({
  page,
}) => {
  await openFixPanel(
    page,
    { selection: null, lastText: LONG_TEXT, lastTextTruncated: true },
    {
      diffHandler: () => ({
        pairs: [],
        tooLarge: true,
        tooLongRun: false,
        unrememberable: false,
      }),
    },
  );
  await expect(page.locator('[data-slot="fix-truncated"]')).toHaveText(
    "Showing the first 400 words.",
  );
  await page.locator("textarea").fill(`${LONG_TEXT} x`);
  await expect(page.locator('[data-slot="fix-too-large"]')).toHaveText(
    "Too many changes to compare.",
  );
  await expect(page.locator('[data-slot="fix-too-long"]')).toHaveCount(0);
});

test("selection mode goes straight to the single edit row", async ({
  page,
}) => {
  await openFixPanel(page, {
    selection: "čus",
    lastText: null,
    lastTextTruncated: false,
  });
  await expect(page.getByText("Fix a dictated word")).toBeVisible();
  await expect(page.locator("textarea")).toHaveCount(0);
  await expect(page.locator('[data-slot="fix-picked-words"]')).toHaveText(
    "čus",
  );
  const input = page.locator('[data-slot="fix-edit-row"] input');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("čus");
});

test("empty mode shows the two labelled fields", async ({ page }) => {
  await openFixPanel(page, {
    selection: null,
    lastText: null,
    lastTextTruncated: false,
  });
  await expect(page.getByText("Fix a dictated word")).toBeVisible();
  await expect(
    page.getByText("Your last dictation is no longer here."),
  ).toBeVisible();
  await expect(page.getByLabel("Dictated as")).toBeVisible();
  await expect(page.getByLabel("Written as")).toBeVisible();
});

for (const language of ["de", "ar"] as const) {
  test(`fits content cleanly without clipping (${language})`, async ({
    page,
  }) => {
    await openFixPanel(
      page,
      { selection: null, lastText: SAMPLE, lastTextTruncated: false },
      { language },
    );
    await page.locator("textarea").fill(SAMPLE.replace("čus", "čau"));
    await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
    const fit = await page.evaluate(() => {
      const main = document.querySelector("main");
      if (!main) {
        return null;
      }
      const rect = main.getBoundingClientRect();
      return {
        fitsWidth: main.scrollWidth <= rect.width + 1,
        fitsHeight: rect.bottom <= window.innerHeight + 1,
      };
    });
    expect(fit).toEqual({ fitsWidth: true, fitsHeight: true });
  });
}

test("dictation-fix-changed refreshes unedited panel for newer dictation and new selection, and keeps edits in selection and empty modes", async ({
  page,
}) => {
  let currentRequest: FixRequest = {
    selection: null,
    lastText: SAMPLE,
    lastTextTruncated: false,
  };
  await openFixPanel(page, currentRequest, {
    getStateHandler: () => currentRequest,
  });
  const textarea = page.locator("textarea");
  await expect(textarea).toHaveValue(SAMPLE);

  // Unedited with a newer dictation -> updates.
  currentRequest = {
    selection: null,
    lastText: "Nový diktát bez chyb.",
    lastTextTruncated: false,
  };
  await emitTauriEvent(page, "dictation-fix-changed");
  await expect(textarea).toHaveValue("Nový diktát bez chyb.");

  // Unedited with a new selection -> switches to selection mode.
  currentRequest = {
    selection: "čus",
    lastText: null,
    lastTextTruncated: false,
  };
  await emitTauriEvent(page, "dictation-fix-changed");
  const selectionInput = page.locator('[data-slot="fix-edit-row"] input');
  await expect(selectionInput).toHaveValue("čus");

  // Edited in selection mode -> keeps edits on refresh.
  await selectionInput.fill("čau");
  currentRequest = {
    selection: "jiný",
    lastText: null,
    lastTextTruncated: false,
  };
  await emitTauriEvent(page, "dictation-fix-changed");
  await expect(selectionInput).toHaveValue("čau");
});

test("dictation-fix-changed keeps typed edits in empty mode", async ({
  page,
}) => {
  let currentRequest: FixRequest = {
    selection: null,
    lastText: null,
    lastTextTruncated: false,
  };
  await openFixPanel(page, currentRequest, {
    getStateHandler: () => currentRequest,
  });
  const fromInput = page.getByLabel("Dictated as");
  await fromInput.fill("čus");
  currentRequest = {
    selection: null,
    lastText: SAMPLE,
    lastTextTruncated: false,
  };
  await emitTauriEvent(page, "dictation-fix-changed");
  await expect(fromInput).toHaveValue("čus");
  await expect(page.locator("textarea")).toHaveCount(0);
});

test("typing 10 letters with delayed diff never drops rows or shrinks height and disables dismiss buttons while pending", async ({
  page,
}) => {
  let holdDiff = false;
  const gates: PromiseWithResolvers<boolean>[] = [];
  const { sizes } = await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async ({ original, edited }) => {
        if (holdDiff) {
          const gate = Promise.withResolvers<boolean>();
          gates.push(gate);
          await gate.promise;
        }
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await expect.poll(() => sizes.length).toBeGreaterThan(0);
  const baselineHeight = sizes.at(-1)!.height;
  const sizesStart = sizes.length;

  holdDiff = true;
  await textarea.click();
  await textarea.press("End");
  for (const letter of "abcdefghij") {
    await textarea.press(letter);
    await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
    await expect(page.locator("[data-dismiss-row]")).toBeDisabled();
  }
  const recordedDuringTyping = sizes.slice(sizesStart);
  for (const entry of recordedDuringTyping) {
    expect(entry.height).toBeGreaterThanOrEqual(baselineHeight);
  }
  for (const gate of gates) {
    gate.resolve(true);
  }
  await expect(page.locator("[data-dismiss-row]")).toBeEnabled();
});

test("shows unrememberable notice when diff reports unrememberable changes", async ({
  page,
}) => {
  await openFixPanel(
    page,
    {
      selection: null,
      lastText: "pane doktore, posílám",
      lastTextTruncated: false,
    },
    {
      diffHandler: () => ({
        pairs: [],
        tooLarge: false,
        tooLongRun: false,
        unrememberable: true,
      }),
    },
  );
  await page.locator("textarea").fill("paní odesílám");
  await expect(page.locator('[data-slot="fix-unrememberable"]')).toHaveText(
    "Some changes cannot be remembered.",
  );
});

test("scrolls a refused row into view and shows tooManyFixes in the general message line", async ({
  page,
}) => {
  const manyPairs = Array.from({ length: 20 }, (_, i) => ({
    from: `word${i}`,
    to: `fixed${i}`,
  }));
  let refusalReason: "conflict" | "tooManyFixes" = "conflict";
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: () => ({
        pairs: manyPairs,
        tooLarge: false,
        tooLongRun: false,
        unrememberable: false,
      }),
      maxHeight: 536,
      maxWidth: 696,
      saveManyHandler: () => ({
        index: 19,
        reason: refusalReason,
        status: "refused",
      }),
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(`${SAMPLE} edited`);
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(20);

  await page.getByRole("button", { name: "Save fixes" }).click();
  await expect(
    page.locator('[data-slot="fix-row"][data-refused="true"] [role="alert"]'),
  ).toHaveText("Conflicts with another change.");
  await expect
    .poll(
      async () =>
        await page.evaluate(() => {
          const viewport = document.querySelector(
            '[data-slot="scroll-area-viewport"]',
          );
          const row = document.querySelector(
            '[data-slot="fix-row"][data-refused="true"]',
          );
          if (!viewport || !row) {
            return false;
          }
          const v = viewport.getBoundingClientRect();
          const r = row.getBoundingClientRect();
          return r.top >= v.top - 2 && r.bottom <= v.bottom + 2;
        }),
    )
    .toBe(true);

  refusalReason = "tooManyFixes";
  await page.getByRole("button", { name: "Save fixes" }).click();
  await expect(
    page.locator('[data-slot="fix-row"] [role="alert"]'),
  ).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveText("Too many fixes at once.");
});

test("typing after Enter cancels the waiting save until a second Enter sets a new target", async ({
  page,
}) => {
  const gates = new Map<string, PromiseWithResolvers<boolean>>();
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async ({ original, edited }) => {
        const gate = Promise.withResolvers<boolean>();
        gates.set(edited, gate);
        await gate.promise;
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  const firstEdit = SAMPLE.replace("čus", "čau");
  const secondEdit = SAMPLE.replace("čus", "čauky");
  await textarea.fill(firstEdit);
  await textarea.press("Enter");
  await textarea.fill(secondEdit);
  await expect.poll(() => gates.has(secondEdit)).toBe(true);

  gates.get(firstEdit)?.resolve(true);
  gates.get(secondEdit)?.resolve(true);
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čauky",
      exact: true,
    }),
  ).toBeVisible();
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);

  // A second Enter now saves the new target.
  await textarea.press("Enter");
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čauky" }] }]);
});

test("answer arriving between two keystrokes after Enter saves nothing", async ({
  page,
}) => {
  const gates: PromiseWithResolvers<boolean>[] = [];
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async ({ original, edited }) => {
        const gate = Promise.withResolvers<boolean>();
        gates.push(gate);
        await gate.promise;
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  const atEnter = SAMPLE.replace("čus", "čau");
  const afterKey1 = SAMPLE.replace("čus", "čauk");
  await textarea.fill(atEnter);
  await expect.poll(() => gates.length).toBe(1);
  await textarea.press("Enter");

  // First keystroke changes the text; then the Enter-time diff arrives.
  await textarea.fill(afterKey1);
  await expect.poll(() => gates.length).toBe(2);
  gates[0]?.resolve(true);
  gates[1]?.resolve(true);
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čauk",
      exact: true,
    }),
  ).toBeVisible();

  // Second keystroke deletes the letter back to the Enter-time text.
  await textarea.fill(atEnter);
  await expect.poll(() => gates.length).toBe(3);
  gates[2]?.resolve(true);
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    }),
  ).toBeVisible();

  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);
});

test("typing a letter and deleting it back before diff resolves still saves the Enter target", async ({
  page,
}) => {
  const gates: PromiseWithResolvers<boolean>[] = [];
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async ({ original, edited }) => {
        const gate = Promise.withResolvers<boolean>();
        gates.push(gate);
        await gate.promise;
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  const atEnter = SAMPLE.replace("čus", "čau");
  const withExtra = SAMPLE.replace("čus", "čauk");
  await textarea.fill(atEnter);
  await expect.poll(() => gates.length).toBe(1);
  await textarea.press("Enter");

  await textarea.fill(withExtra);
  await textarea.fill(atEnter);
  await expect.poll(() => gates.length).toBe(3);

  for (const gate of gates) {
    gate.resolve(true);
  }
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čau" }] }]);
});

test("after a failed check, the Save button can retry and clears the error whether pairs return or not", async ({
  page,
}) => {
  let mode: "fail" | "empty" | "ok" = "fail";
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: ({ original, edited }) => {
        if (mode === "fail") {
          throw new Error("temporary failure");
        }
        if (mode === "empty") {
          return {
            pairs: [],
            tooLarge: false,
            tooLongRun: false,
            unrememberable: false,
          };
        }
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.getByRole("alert")).toHaveText(
    "Changes could not be checked.",
  );
  const saveButton = page.getByRole("button", { name: "Save fix" });
  await expect(saveButton).toBeEnabled();

  // Retry returns no pairs -> error clears, nothing saved.
  mode = "empty";
  await saveButton.click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);

  // Fail again, then retry with pairs -> error clears and saves.
  mode = "fail";
  await textarea.fill(SAMPLE.replace("čus", "čauky"));
  await expect(page.getByRole("alert")).toHaveText(
    "Changes could not be checked.",
  );
  mode = "ok";
  await saveButton.click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čauky" }] }]);
});

test("Escape after Enter during delayed diff cancels saving", async ({
  page,
}) => {
  const gate = Promise.withResolvers<boolean>();
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async ({ original, edited }) => {
        await gate.promise;
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await textarea.press("Enter");
  await page.keyboard.press("Escape");
  gate.resolve(true);

  await expect
    .poll(
      async () =>
        (await tauriInvocations(page)).filter(
          ({ command }) => command === "dictation_fix_close",
        ).length,
    )
    .toBe(1);
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);
});

test("timed-out diff shows the failed-check message and saves nothing", async ({
  page,
}) => {
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async () =>
        await new Promise<FixDiff>(() => {
          // Intentionally unsettled to exercise the diff timeout.
        }),
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await textarea.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(
    "Changes could not be checked.",
  );
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);
});

test("notSaved returns focus to the textarea", async ({ page }) => {
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      saveManyHandler: () => ({ status: "notSaved" }),
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await page.getByRole("button", { name: "Save fix" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "The fix could not be saved.",
  );
  await expect(textarea).toBeFocused();
});

test("empty mode returns focus to the field after a refused or failed save", async ({
  page,
}) => {
  let answer:
    { status: "notSaved" } | { reason: "tooManyWords"; status: "refused" } = {
    reason: "tooManyWords",
    status: "refused",
  };
  await openFixPanel(
    page,
    { selection: null, lastText: null, lastTextTruncated: false },
    {
      saveSingleHandler: () => answer,
    },
  );
  const fromInput = page.getByLabel("Dictated as");
  const toInput = page.getByLabel("Written as");
  await fromInput.fill("one two three four");
  await toInput.fill("fixed");
  await page.getByRole("button", { name: "Save fix" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "A fix takes at most three words.",
  );
  await expect(fromInput).toBeFocused();

  answer = { status: "notSaved" };
  await page.getByRole("button", { name: "Save fix" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "The fix could not be saved.",
  );
  await expect(fromInput).toBeFocused();
});

test("status line clears stored text when empty so the next edit does not flash stale text", async ({
  page,
}) => {
  await openFixPanel(page, {
    selection: null,
    lastText: SAMPLE,
    lastTextTruncated: false,
  });
  const textarea = page.locator("textarea");
  const status = page.getByRole("status");

  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(status).toHaveText("1 change found");

  await textarea.fill(SAMPLE);
  await expect(status).toHaveText("");

  // Edit two words; right after the edit (before debounce fires), stale "1 change found" must not reappear.
  await textarea.fill(
    SAMPLE.replace("doktore", "magistře").replace("čus", "čau"),
  );
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(2);
  expect(await status.textContent()).not.toBe("1 change found");
  await expect(status).toHaveText("2 changes found");
});

test("failed close cancels a waiting Enter and resets closing state so a later Enter still saves", async ({
  page,
}) => {
  const gate = Promise.withResolvers<boolean>();
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      closeHandler: () => {
        throw new Error("window could not close");
      },
      diffHandler: async ({ original, edited }) => {
        await gate.promise;
        return mockDiff(original, edited);
      },
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await textarea.press("Enter");
  await page.keyboard.press("Escape");
  await expect
    .poll(
      async () =>
        (await tauriInvocations(page)).filter(
          ({ command }) => command === "dictation_fix_close",
        ).length,
    )
    .toBe(1);

  // Even though close failed and closingRef reset, the earlier Enter was cancelled.
  gate.resolve(true);
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);

  // A fresh Enter now saves.
  await textarea.press("Enter");
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čau" }] }]);
});

test("capital and lowercase occurrences of the same fix show one row and save once on Enter", async ({
  page,
}) => {
  await openFixPanel(page, {
    selection: null,
    lastText: "Čus, ahoj čus.",
    lastTextTruncated: false,
  });
  const textarea = page.locator("textarea");
  await textarea.fill("Čau, ahoj čau.");
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    }),
  ).toBeVisible();

  await textarea.press("Enter");
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čau" }] }]);

  await page
    .getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    })
    .click();
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(0);
});

test("dictation-fix-changed does not overwrite a letter typed while get_state is in flight", async ({
  page,
}) => {
  let refreshGate: PromiseWithResolvers<boolean> | null = null;
  let calls = 0;
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      getStateHandler: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            selection: null,
            lastText: SAMPLE,
            lastTextTruncated: false,
          };
        }
        refreshGate = Promise.withResolvers<boolean>();
        await refreshGate.promise;
        return {
          selection: null,
          lastText: "Nový diktát, který nesmí přepsat rozpracovanou úpravu.",
          lastTextTruncated: false,
        };
      },
    },
  );
  const textarea = page.locator("textarea");
  await expect(textarea).toHaveValue(SAMPLE);

  await emitTauriEvent(page, "dictation-fix-changed");
  await expect.poll(() => refreshGate !== null).toBe(true);

  const typed = SAMPLE.replace("čus", "čau");
  await textarea.fill(typed);
  refreshGate!.resolve(true);

  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(1);
  await expect(textarea).toHaveValue(typed);
});

test("dismissing a capitalised fix keeps its lowercase equivalent excluded on display and save", async ({
  page,
}) => {
  await openFixPanel(page, {
    selection: null,
    lastText: "Ahoj, Čus a čus.",
    lastTextTruncated: false,
  });
  const textarea = page.locator("textarea");
  await textarea.fill("Ahoj, Čau a čus.");
  await expect(
    page.getByRole("button", {
      name: "Do not remember: Čus → Čau",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: "Do not remember: Čus → Čau",
      exact: true,
    })
    .click();
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(0);

  // Now edit the lowercase occurrence too: native diff collapses to čus -> čau,
  // which must stay dismissed both in the list and on Enter.
  await textarea.fill("Ahoj, Čau a čau.");
  await expect(page.locator('[data-slot="fix-row"]')).toHaveCount(0);
  await textarea.press("Enter");
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_fix_save_many",
    ),
  ).toEqual([]);

  // A different change on the same source word is NOT hidden by the earlier dismissal.
  await textarea.fill("Ahoj, Čau a nazdar.");
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → nazdar",
      exact: true,
    }),
  ).toBeVisible();
});

test("a failed repeat comparison does not unlock an active save", async ({
  page,
}) => {
  const saveGate = Promise.withResolvers<boolean>();
  const heldDiffs: PromiseWithResolvers<boolean>[] = [];
  let holdDiffs = false;
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      diffHandler: async ({ original, edited }) => {
        if (holdDiffs) {
          const gate = Promise.withResolvers<boolean>();
          heldDiffs.push(gate);
          await gate.promise;
          throw new Error("late diff failure");
        }
        return mockDiff(original, edited);
      },
      saveManyHandler: async () => {
        await saveGate.promise;
        return { status: "saved" };
      },
    },
  );
  const textarea = page.locator("textarea");
  const editA = SAMPLE.replace("čus", "čau");
  const editB = SAMPLE.replace("čus", "čauk");

  await textarea.fill(editA);
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    }),
  ).toBeVisible();

  // Hold both B and repeat A so diffState stays cached on A while repeat A is in flight.
  holdDiffs = true;
  await textarea.fill(editB);
  await textarea.fill(editA);
  await expect.poll(() => heldDiffs.length).toBe(2);

  // Press Enter -> starts saving from cached A; then fail the pending comparisons.
  await textarea.press("Enter");
  await expect(textarea).toBeDisabled();
  for (const gate of heldDiffs) {
    gate.resolve(true);
  }

  // Textarea stays locked and no diffFailed alert replaces the active save.
  await expect(textarea).toBeDisabled();
  await expect(page.getByRole("alert")).toHaveCount(0);

  saveGate.resolve(true);
  await expect(textarea).toBeEnabled();
});

test("close answer returning false resets closing state so saving still works", async ({
  page,
}) => {
  await openFixPanel(
    page,
    { selection: null, lastText: SAMPLE, lastTextTruncated: false },
    {
      closeHandler: () => false,
    },
  );
  const textarea = page.locator("textarea");
  await textarea.fill(SAMPLE.replace("čus", "čau"));
  await expect(
    page.getByRole("button", {
      name: "Do not remember: čus → čau",
      exact: true,
    }),
  ).toBeVisible();

  await page.keyboard.press("Escape");
  await expect
    .poll(
      async () =>
        (await tauriInvocations(page)).filter(
          ({ command }) => command === "dictation_fix_close",
        ).length,
    )
    .toBe(1);

  await textarea.press("Enter");
  await expect
    .poll(async () =>
      (await tauriInvocations(page))
        .filter(({ command }) => command === "dictation_fix_save_many")
        .map(({ args }) => args),
    )
    .toEqual([{ pairs: [{ from: "čus", to: "čau" }] }]);
});
