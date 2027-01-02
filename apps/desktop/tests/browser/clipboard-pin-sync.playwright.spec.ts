import { expect, test } from "@playwright/test";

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

for (const [language, messages] of Object.entries({
  en: enMessages,
  ar: arMessages,
})) {
  test(`cloud sync saves group choices and follows native retries (${language})`, async ({
    page,
  }) => {
    await installTauriIpc(page, {
      windowLabel: "clipboard",
      unhandled: "resolveUndefined",
      arg: { snapshot, language, target },
      handlers: (fixture, ipc) => {
        let selection: Record<string, unknown> = {
          enabled: false,
          groupIds: [],
        };
        let status = "synced";
        let firstRead = true;
        return {
          account_get_state: () => ({
            status: "connected",
            account: { email: "sam@example.test" },
            identity: fixture.target.expectedIdentity,
            server: fixture.target.expectedServer,
          }),
          clipboard_get_snapshot: () => fixture.snapshot,
          clipboard_pin_sync_status: () => {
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
            selection = {
              enabled: args["enabled"],
              groupIds: args["groupIds"],
            };
            if (
              Array.isArray(args["groupIds"]) &&
              args["groupIds"].length > 0
            ) {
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
    await page.goto("/");
    const { clipboard } = messages;
    const open = async () => {
      await page.getByRole("button", { name: clipboard.moreOptions }).click();
      await page
        .getByRole("menuitem", { name: clipboard.pinSync.title })
        .click();
    };
    const workChip = page.locator('[data-clipboard-group-id="work"]');
    const notesChip = page.locator('[data-clipboard-group-id="notes"]');
    await expect(workChip.locator(".clipboard-group-chip-dot")).toHaveCount(1);
    await open();
    const dialog = page.getByRole("dialog", { name: clipboard.pinSync.title });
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
    await open();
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
