import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { DEFAULT_CLIPBOARD_GROUP_COLOR } from "../../src/clipboard/clipboard-style";
import type { ClipboardSnapshot } from "../../src/clipboard/clipboard-types";
import arMessages from "../../src/i18n/langs/ar.json" with { type: "json" };
import enMessages from "../../src/i18n/langs/en.json" with { type: "json" };
import { emitTauriEvent, installTauriIpc, tauriInvocations } from "./tauri-ipc";

const snapshot = {
  revision: 0,
  captureStatus: "active",
  groupLimit: 24,
  groups: [
    { color: DEFAULT_CLIPBOARD_GROUP_COLOR, id: "work", name: "Work" },
    { color: DEFAULT_CLIPBOARD_GROUP_COLOR, id: "notes", name: "Notes" },
  ],
  items: [],
  persistence: { imageCleanup: "idle", status: "encrypted" },
  retention: "month",
  screenCapture: "hidden",
  sourceAppExclusionLimit: 128,
  sourceAppExclusions: [],
  sourceAppVisuals: [],
  welcomeStatus: "completed",
} satisfies ClipboardSnapshot;

const target = {
  expectedIdentity: { userId: "person", organizationId: "firm" },
  expectedServer: "https://example.test",
};

const installSync = async (
  page: Page,
  language: string,
  scenario: "save" | "limits" | "reject" | "subscription",
) => {
  await installTauriIpc(page, {
    windowLabel: "clipboard",
    unhandled: "resolveUndefined",
    arg: { snapshot, language, target, scenario },
    handlers: (fixture, ipc) => {
      const startsSynced = fixture.scenario !== "save";
      let selection: Record<string, unknown> = {
        enabled: startsSynced,
        groupIds: startsSynced ? ["work"] : [],
      };
      let status = "synced";
      let firstRead = true;

      let failSave = fixture.scenario === "reject";
      if (fixture.scenario === "subscription") {
        // The IPC harness handles all plugin events before command handlers.
        queueMicrotask(() => {
          const bridge: unknown = Reflect.get(window, "__TAURI_INTERNALS__");
          if (typeof bridge !== "object" || bridge === null) {
            throw new TypeError("The native bridge is missing");
          }
          const invoke: unknown = Reflect.get(bridge, "invoke");
          if (typeof invoke !== "function") {
            throw new TypeError("The native bridge cannot invoke");
          }
          // Strict Mode can mount twice. Keep listening unavailable until the
          // first user interaction opens the menu for the retry.
          window.addEventListener(
            "pointerdown",
            () => {
              Reflect.set(bridge, "invoke", invoke);
            },
            { once: true },
          );
          Reflect.set(
            bridge,
            "invoke",
            async (name: string, args: Record<string, unknown> = {}) => {
              if (
                name === "plugin:event|listen" &&
                args["event"] === "desktop-account-changed"
              ) {
                throw new TypeError("Account listener unavailable");
              }
              const value: unknown = await Reflect.apply(invoke, bridge, [
                name,
                args,
              ]);
              return value;
            },
          );
        });
      }
      return {
        account_get_state: () => {
          if (
            fixture.scenario === "subscription" &&
            ipc.invocations.some(
              ({ command }) => command === "clipboard_pin_sync_status",
            )
          ) {
            return { status: "disconnected" };
          }
          return {
            status: "connected",
            account: { email: "sam@example.test" },
            identity: fixture.target.expectedIdentity,
            server: fixture.target.expectedServer,
          };
        },
        clipboard_get_snapshot: () => fixture.snapshot,
        clipboard_pin_sync_status: () => {
          if (fixture.scenario === "limits") {
            const response = {
              ...selection,
              status: firstRead ? "tooLarge" : "groupLimit",
            };
            firstRead = false;
            return response;
          }
          if (startsSynced) {
            return { ...selection, status };
          }

          if (firstRead) {
            firstRead = false;
            // A newer event overtakes the initial status response.
            ipc.emit("clipboard-pin-sync-changed", null);
            return { enabled: true, groupIds: ["notes"], status };
          }
          const response = { ...selection, status };
          status = "synced";
          return response;
        },
        clipboard_set_pin_sync: (args) => {
          if (failSave) {
            failSave = false;
            throw new TypeError("Could not save settings");
          }

          selection = {
            enabled: args["enabled"],
            groupIds: args["groupIds"],
          };
          if (Array.isArray(args["groupIds"]) && args["groupIds"].length > 0) {
            status = "failed";
            ipc.emit("clipboard-pin-sync-changed", null);
          }
          return { ...selection, status: "pending" };
        },
        get_desktop_appearance: () => "system",
        get_desktop_language: () => fixture.language,
        registry_get_state: () => ({ status: "disconnected" }),
      };
    },
  });
};

const openCloudSync = async (
  page: Page,
  clipboard: typeof enMessages.clipboard,
) => {
  await page.getByRole("button", { name: clipboard.moreOptions }).click();
  await page.getByRole("menuitem", { name: clipboard.pinSync.title }).click();
  return page.getByRole("dialog", { name: clipboard.pinSync.title });
};

for (const [language, messages] of Object.entries({
  en: enMessages,
  ar: arMessages,
})) {
  test(`cloud sync saves group choices and follows native retries (${language})`, async ({
    page,
  }) => {
    await installSync(page, language, "save");
    await page.goto("/");
    const { clipboard } = messages;
    const workChip = page.locator('[data-clipboard-group-id="work"]');
    const notesChip = page.locator('[data-clipboard-group-id="notes"]');
    await expect(workChip.locator(".clipboard-group-chip-dot")).toHaveCount(1);
    const dialog = await openCloudSync(page, clipboard);
    await expect(dialog.getByText("sam@example.test")).toBeVisible();
    await expect(dialog).not.toContainText(target.expectedServer);
    await expect(dialog).not.toContainText(
      target.expectedIdentity.organizationId,
    );
    const toggle = dialog.getByRole("switch");
    const work = dialog.getByRole("checkbox", { name: "Work" });
    await expect(work).toBeDisabled();
    await toggle.click();
    await expect(work).toBeEnabled();
    await work.check();
    await expect(dialog.getByRole("alert")).toHaveText(
      clipboard.pinSync.retrying,
    );
    await expect(workChip).toHaveAttribute("title", clipboard.pinSync.retrying);
    await emitTauriEvent(page, "clipboard-pin-sync-changed", null);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(workChip).toHaveAttribute("title", clipboard.pinSync.title);
    await expect(workChip.locator(".clipboard-group-chip-dot")).toHaveCount(0);
    await expect(workChip.locator("svg.lucide-cloud")).toHaveCount(1);
    await expect(notesChip.locator(".clipboard-group-chip-dot")).toHaveCount(1);
    await expect(work).toBeChecked();
    await toggle.click();
    await expect(work).toBeDisabled();
    await expect(workChip.locator(".clipboard-group-chip-dot")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await openCloudSync(page, clipboard);
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(work).toBeChecked();
    await work.uncheck();
    await expect(work).not.toBeChecked();
    await expect(
      dialog.getByRole("checkbox", { name: "Notes" }),
    ).not.toBeChecked();
    await emitTauriEvent(page, "desktop-account-changed", null);
    await expect(dialog).toHaveCount(0);
    const calls = await tauriInvocations(page);
    expect(
      calls
        .filter(({ command }) => command === "clipboard_set_pin_sync")
        .map(({ args }) => args),
    ).toEqual([
      { ...target, previousGroupIds: [], enabled: true, groupIds: [] },
      { ...target, previousGroupIds: [], enabled: true, groupIds: ["work"] },
      {
        ...target,
        previousGroupIds: ["work"],
        enabled: false,
        groupIds: ["work"],
      },
      {
        ...target,
        previousGroupIds: ["work"],
        enabled: true,
        groupIds: ["work"],
      },
      { ...target, previousGroupIds: ["work"], enabled: true, groupIds: [] },
    ]);
  });
}

test("a failed save warns on the last confirmed group until settings reload", async ({
  page,
}) => {
  const { clipboard } = enMessages;
  await installSync(page, "en", "reject");
  await page.goto("/");
  const chip = page.locator('[data-clipboard-group-id="work"]');
  await expect(chip.locator("svg.lucide-cloud")).toHaveCount(1);
  const dialog = await openCloudSync(page, clipboard);
  await dialog.getByRole("switch").click();
  await expect(dialog.getByRole("alert")).toHaveText(
    clipboard.pinSync.settingsFailed,
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(chip).toHaveAttribute("title", clipboard.pinSync.settingsFailed);
  await expect(chip.locator("svg.lucide-triangle-alert")).toHaveCount(1);
  await expect(
    page.locator('[data-clipboard-group-id="notes"] .clipboard-group-chip-dot'),
  ).toHaveCount(1);
  await openCloudSync(page, clipboard);
  await expect(dialog.getByRole("switch")).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Work" })).toBeChecked();
  await expect(chip.locator("svg.lucide-cloud")).toHaveCount(1);
  await dialog.getByRole("switch").click();
  await expect(chip.locator(".clipboard-group-chip-dot")).toHaveCount(1);
});

test("reopening restores the failed account subscription and clears the old selection on account change", async ({
  page,
}) => {
  const { clipboard } = enMessages;
  await installSync(page, "en", "subscription");
  await page.goto("/");
  const chip = page.locator('[data-clipboard-group-id="work"]');
  await expect(chip).toBeVisible();
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "clipboard_pin_sync_status",
    ),
  ).toHaveLength(0);
  const dialog = await openCloudSync(page, clipboard);
  await expect(dialog.getByRole("switch")).toBeChecked();
  await expect(chip.locator("svg.lucide-cloud")).toHaveCount(1);
  await emitTauriEvent(page, "desktop-account-changed", null);
  await expect(dialog).toHaveCount(0);
  await expect(chip.locator(".clipboard-group-chip-dot")).toHaveCount(1);
});

test("cloud size and local capacity warnings explain which action to take", async ({
  page,
}) => {
  const { clipboard } = enMessages;
  await installSync(page, "en", "limits");
  await page.goto("/");
  const chip = page.locator('[data-clipboard-group-id="work"]');
  const dialog = await openCloudSync(page, clipboard);
  for (const warning of [
    clipboard.pinSync.tooLarge,
    clipboard.pinSync.groupLimit,
  ]) {
    await expect(dialog.getByRole("alert")).toHaveText(warning);
    await expect(chip).toHaveAttribute("title", warning);
    await expect(chip.locator("svg.lucide-triangle-alert")).toHaveCount(1);
    if (warning === clipboard.pinSync.tooLarge) {
      await emitTauriEvent(page, "clipboard-pin-sync-changed", null);
    }
  }
});
