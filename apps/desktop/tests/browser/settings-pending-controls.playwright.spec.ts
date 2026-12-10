import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import enMessages from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  openSettingsWindow,
  unexpectedNativeCalls,
  WINDOW_VARIANTS,
} from "./desktop-window-harness";
import { CLIPBOARD_SETTINGS } from "./fixtures/desktop-window-snapshots";

/**
 * Holds every call of `command` until the spec answers it, so the page can be
 * looked at while the change is in flight.
 */
const holdCommand = async (page: Page, command: string) => {
  await page.evaluate((held) => {
    const internals: unknown = Reflect.get(window, "__TAURI_INTERNALS__");
    if (typeof internals !== "object" || internals === null) {
      throw new TypeError("The native bridge is not installed");
    }
    const invoke: unknown = Reflect.get(internals, "invoke");
    if (typeof invoke !== "function") {
      throw new TypeError("The native bridge cannot invoke");
    }
    const pending: PromiseWithResolvers<unknown>[] = [];
    Reflect.set(window, "__heldCommand", pending);
    Reflect.set(
      internals,
      "invoke",
      async (name: string, args: Record<string, unknown> = {}) => {
        if (name !== held) {
          const answer: unknown = await Reflect.apply(invoke, internals, [
            name,
            args,
          ]);
          return answer;
        }
        const call = Promise.withResolvers<unknown>();
        pending.push(call);
        return await call.promise;
      },
    );
  }, command);
};

/** Answers the oldest held call with `answer`, or fails it. */
const answerHeld = async (page: Page, answer: unknown) => {
  await page.evaluate((value) => {
    const pending: unknown = Reflect.get(window, "__heldCommand");
    if (!Array.isArray(pending) || pending.length === 0) {
      throw new TypeError("No held call to answer");
    }
    const call: unknown = pending.shift();
    if (typeof call !== "object" || call === null) {
      throw new TypeError("A held call is malformed");
    }
    const settle: unknown =
      value === null
        ? Reflect.get(call, "reject")
        : Reflect.get(call, "resolve");
    if (typeof settle !== "function") {
      throw new TypeError("A held call cannot be answered");
    }
    Reflect.apply(settle, undefined, [
      value === null ? new TypeError("The change was refused") : value,
    ]);
  }, answer);
};

const heldCalls = async (page: Page) =>
  await page.evaluate(() => {
    const pending: unknown = Reflect.get(window, "__heldCommand");
    return Array.isArray(pending) ? pending.length : 0;
  });

/** The opacity a control is drawn with, its ancestors' included. */
const drawnOpacity = async (control: Locator) =>
  await control.evaluate((element) => {
    let opacity = 1;
    for (
      let node: Element | null = element;
      node !== null;
      node = node.parentElement
    ) {
      opacity *= Number(getComputedStyle(node).opacity);
    }
    return opacity;
  });

test("a clipboard setting changes in place while its change is in flight", async ({
  page,
}) => {
  await openSettingsWindow(page, "clipboard", WINDOW_VARIANTS[0]);
  const capture = page.getByRole("switch", {
    name: enMessages.clipboardSettings.capture,
  });
  const recordings = page.getByRole("switch", {
    name: enMessages.clipboard.showInRecordings,
  });
  const retention = page.getByRole("combobox", {
    name: enMessages.clipboard.retention,
  });
  await expect(capture).toBeChecked();
  const recordingsOpacity = await drawnOpacity(recordings);
  await holdCommand(page, "clipboard_set_capture_status");

  await capture.click();
  await expect.poll(async () => await heldCalls(page)).toBe(1);
  // The switch shows the new value at once; nothing else on the page dims.
  await expect(capture).not.toBeChecked();
  await expect(recordings).toBeEnabled();
  await expect(retention).toBeEnabled();
  expect(await drawnOpacity(recordings)).toBe(recordingsOpacity);

  await answerHeld(page, {
    ...CLIPBOARD_SETTINGS,
    captureStatus: "paused",
    revision: CLIPBOARD_SETTINGS.revision + 1,
  });
  await expect(capture).not.toBeChecked();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

test("a refused clipboard setting goes back and says so", async ({ page }) => {
  await openSettingsWindow(page, "clipboard", WINDOW_VARIANTS[0]);
  const capture = page.getByRole("switch", {
    name: enMessages.clipboardSettings.capture,
  });
  await holdCommand(page, "clipboard_set_capture_status");

  await capture.click();
  await expect(capture).not.toBeChecked();
  await answerHeld(page, null);
  await expect(capture).toBeChecked();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: enMessages.clipboardSettings.errorSave }),
  ).toBeVisible();
  // The refusal is reported with fixed codes only, and nothing else is.
  expect(await unexpectedNativeCalls(page)).toEqual([
    `desktop_report_error ${JSON.stringify({
      report: {
        code: "invokeFailed",
        operation: "clipboardHistoryUpdate",
        window: "main",
      },
    })}`,
  ]);
});

test("a second change to a setting waits for the first, and only the newest is saved", async ({
  page,
}) => {
  await openSettingsWindow(page, "clipboard", WINDOW_VARIANTS[0]);
  const capture = page.getByRole("switch", {
    name: enMessages.clipboardSettings.capture,
  });
  await holdCommand(page, "clipboard_set_capture_status");

  await capture.click();
  await expect(capture).not.toBeChecked();
  await capture.click();
  await expect(capture).toBeChecked();
  // The second change waits behind the first instead of racing it.
  expect(await heldCalls(page)).toBe(1);

  await answerHeld(page, {
    ...CLIPBOARD_SETTINGS,
    captureStatus: "paused",
    revision: CLIPBOARD_SETTINGS.revision + 1,
  });
  await expect.poll(async () => await heldCalls(page)).toBe(1);
  // The answer to the first change never shows over the newer one.
  await expect(capture).toBeChecked();
  await answerHeld(page, {
    ...CLIPBOARD_SETTINGS,
    captureStatus: "active",
    revision: CLIPBOARD_SETTINGS.revision + 2,
  });
  await expect(capture).toBeChecked();
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});
