import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import type { MicrophoneLevel } from "../../src/mainview/dictation-microphone";
import {
  openSettingsWindow,
  unexpectedNativeCalls,
  WINDOW_VARIANTS,
} from "./desktop-window-harness";
import { emitTauriEvent, tauriInvocations } from "./tauri-ipc";

test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

const calls = async (page: Page, command: string) =>
  (await tauriInvocations(page))
    .filter((call) => call.command === command)
    .map(({ args }) => args);

const testId = async (page: Page, index = 0) => {
  const starts = async () => calls(page, "dictation_test_microphone_start");
  await expect.poll(starts).toHaveLength(index + 1);
  return (await starts())[index]?.["testId"];
};

const level = async (
  page: Page,
  status: MicrophoneLevel["status"],
  levelDb: number,
) => ({
  testId: await testId(page),
  device: "AirPods Pro 3",
  finished: false,
  levelDb,
  peakDb: levelDb + 6,
  status,
});

const openDictation = async (page: Page) => {
  await openSettingsWindow(page, "dictation", WINDOW_VARIANTS[0]);
  const row = page.locator("[data-slot=settings-row]").filter({
    hasText: "Microphone",
  });
  await expect(row.getByRole("combobox")).toHaveText(
    "System default (AirPods Pro 3)",
  );
  return row;
};

test("the microphone select lists the default first and marks Bluetooth", async ({
  page,
}) => {
  const row = await openDictation(page);

  await row.getByRole("combobox").click();
  const options = page.getByRole("option");
  // The selected option also carries its check mark's label.
  await expect(options).toHaveText([
    /System default \(AirPods Pro 3\)$/u,
    "Built-in Microphone",
    "AirPods Pro 3 · Bluetooth",
  ]);
  await options.filter({ hasText: "Built-in Microphone" }).click();

  await expect
    .poll(async () => calls(page, "dictation_set_microphone"))
    .toEqual([{ id: "coreaudio:BuiltInMicrophoneDevice" }]);
  await expect(row.getByRole("combobox")).toHaveText("Built-in Microphone");
});

test("the microphone test shows the level and says when it hears speech", async ({
  page,
}) => {
  const row = await openDictation(page);

  await row.getByRole("button", { name: "Test microphone" }).click();
  await expect
    .poll(async () => calls(page, "dictation_test_microphone_start"))
    .toEqual([{ id: null, testId: expect.any(String) }]);
  const meter = row.getByRole("meter", { name: "Input level" });
  await expect(meter).toBeVisible();

  await emitTauriEvent(
    page,
    "dictation-microphone-level",
    await level(page, "hearing", -20),
  );
  await expect(meter).toHaveAttribute("aria-valuenow", "-20");
  await expect(row).toContainText("We hear you.");
  await expect(row.locator("[data-slot=microphone-meter]")).toHaveAttribute(
    "data-status",
    "hearing",
  );

  const startedId = await testId(page);
  await row.getByRole("button", { name: "Stop" }).click();
  await expect
    .poll(async () => calls(page, "dictation_test_microphone_stop"))
    .toEqual([{ testId: startedId }]);
  await expect(
    row.getByRole("button", { name: "Test microphone" }),
  ).toBeVisible();
});

test("denied microphone access offers the privacy settings", async ({
  page,
}) => {
  const row = await openDictation(page);
  await row.getByRole("button", { name: "Test microphone" }).click();
  await expect(row.getByRole("meter")).toBeVisible();

  await emitTauriEvent(
    page,
    "dictation-microphone-level",
    await level(page, "accessNeeded", -90),
  );

  await expect(row).toContainText("No sound from AirPods Pro 3.");
  await row.getByRole("button", { name: "Check Microphone access" }).click();
  await expect
    .poll(async () => calls(page, "permissions_request"))
    .toEqual([{ permission: "microphone" }]);
});

for (const status of ["silent", "zeros"] as const) {
  test(`${status} says no sound without the access link`, async ({ page }) => {
    const row = await openDictation(page);
    await row.getByRole("button", { name: "Test microphone" }).click();
    await expect(row.getByRole("meter")).toBeVisible();

    await emitTauriEvent(
      page,
      "dictation-microphone-level",
      await level(page, status, -70),
    );

    await expect(row).toContainText("No sound from AirPods Pro 3.");
    await expect(
      row.getByRole("button", { name: "Check Microphone access" }),
    ).toHaveCount(0);
  });
}

test("a changed motion preference leaves the running test alone", async ({
  page,
}) => {
  const row = await openDictation(page);
  await row.getByRole("button", { name: "Test microphone" }).click();
  await expect
    .poll(async () => calls(page, "dictation_test_microphone_start"))
    .toHaveLength(1);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await emitTauriEvent(
    page,
    "dictation-microphone-level",
    await level(page, "hearing", -20),
  );

  await expect(row).toContainText("We hear you.");
  expect(await calls(page, "dictation_test_microphone_stop")).toEqual([]);
});

test("the test ends when the native side says so", async ({ page }) => {
  const row = await openDictation(page);
  await row.getByRole("button", { name: "Test microphone" }).click();
  await expect(row.getByRole("button", { name: "Stop" })).toBeVisible();

  await emitTauriEvent(
    page,
    "dictation-microphone-test-ended",
    await testId(page),
  );

  await expect(
    row.getByRole("button", { name: "Test microphone" }),
  ).toBeVisible();
  await expect(row).toContainText("The test stopped early. Try again.");
  await expect(row).not.toContainText("No sound");
});

test("leaving Basics stops a running microphone test", async ({ page }) => {
  const row = await openDictation(page);
  await row.getByRole("button", { name: "Test microphone" }).click();
  await expect(row.getByRole("meter")).toBeVisible();
  const previous = await level(page, "hearing", -20);
  await page.getByRole("tab", { name: "Transcription" }).click();
  await expect
    .poll(async () => calls(page, "dictation_test_microphone_stop"))
    .toHaveLength(1);
  await page.getByRole("tab", { name: "Basics" }).click();
  await expect(
    row.getByRole("button", { name: "Test microphone" }),
  ).toBeVisible();
  await row.getByRole("button", { name: "Test microphone" }).click();
  const current = await testId(page, 1);
  expect(current).not.toBe(previous.testId);
  await emitTauriEvent(page, "dictation-microphone-level", previous);
  await emitTauriEvent(
    page,
    "dictation-microphone-test-ended",
    previous.testId,
  );
  await expect(row.getByRole("meter")).toBeVisible();
  await expect(row).not.toContainText("We hear you.");
  await emitTauriEvent(page, "dictation-microphone-level", {
    ...previous,
    testId: current,
  });
  await expect(row).toContainText("We hear you.");
});
