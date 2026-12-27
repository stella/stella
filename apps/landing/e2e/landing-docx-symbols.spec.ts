import { expect, test } from "@playwright/test";
import { panic } from "better-result";
import path from "node:path";

import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

test("reopening Insert symbol continues at the current SAFE paragraph caret", async ({
  page,
}) => {
  await page.goto("/docx-editor/");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Open a .docx" }).click();
  await (
    await chooser
  ).setFiles(path.resolve(import.meta.dirname, "../public/samples/safe.docx"));
  const paragraph = page
    .locator(".layout-page-content .layout-paragraph")
    .filter({
      hasText: "THIS INSTRUMENT AND ANY SECURITIES",
    })
    .first();
  await expect(paragraph).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  const read = async () =>
    (
      (await paragraph.textContent()) ?? panic("Missing SAFE paragraph text")
    ).replaceAll(/\s+/gu, "");
  const before = await read();
  const insert = async (name: string, count: number) => {
    await page.getByRole("button", { name: "More formatting" }).click();
    await page.getByRole("button", { name: /^insert symbol$/iu }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill(name);
    await dialog.getByTitle(name, { exact: true }).click();
    for (let i = 0; i < count; i += 1) {
      await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    }
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  };
  await paragraph
    .getByText(/OFFERED/u)
    .first()
    .click();
  await insert("Pilcrow", 3);
  await expect.poll(read).toContain("¶¶¶");
  await paragraph
    .getByText(/UNDER THE SECURITIES LAWS/u)
    .first()
    .click();
  await insert("Greater or equal", 1);
  await expect.poll(read).toContain("≥");
  await insert("Section", 1);
  await expect.poll(read).toContain("≥§");
  const edited = await read();
  expect(edited.indexOf("≥§")).toBeLessThan(edited.indexOf("¶¶¶"));
  expect(edited.replace("≥§", "").replace("¶¶¶", "")).toBe(before);
  await expect(page.getByText(/This change couldn.t be made/u)).toHaveCount(0);
});
