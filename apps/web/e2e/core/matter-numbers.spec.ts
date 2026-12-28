import { apiGet } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const NAME_PATTERN = "{date}_{title}";

test(
  "an owner chooses how matters are numbered, sees the number beside a matter's name and names new uploads",
  { tag: CORE_WORKFLOW.matterNumbers },
  async ({ colleague, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const pattern = page.getByRole("combobox", {
      name: "Pattern",
      exact: true,
    });
    const digits = page.getByRole("combobox", { name: "Digits", exact: true });
    const namePattern = page.getByRole("textbox", {
      name: "Name pattern",
      exact: true,
    });
    // The switch is also named by the sentence that explains it.
    const showNumber = page.getByRole("switch", {
      name: /^Show the number next to the matter name/u,
    });
    const save = page.getByRole("button", {
      name: "Save changes",
      exact: true,
    });
    const nextNumber = (number: RegExp) => page.getByText(number);
    const readSettings = async () =>
      await apiGet<ApiOk<"v1/organization-settings", "get">>(
        colleague.api,
        "/organization-settings",
      );
    const readReference = async (matterId: string) =>
      (
        await apiGet<ApiOk<"v1/workspaces/:workspaceId", "get">>(
          request,
          `/workspaces/${matterId}`,
        )
      ).reference;
    const chooseNumbering = async () => {
      await pattern.click(ready);
      await page
        .getByRole("option", { name: "Year / Sequential (2026/001)" })
        .click(ready);
      await digits.click(ready);
      await page.getByRole("option", { name: "5", exact: true }).click(ready);
      await expect(nextNumber(/^\d{4}\/00001$/u)).toBeVisible(ready);
    };
    const settingsSaved = async (act: () => Promise<void>) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (answer) =>
            answer.request().method() === "POST" &&
            new URL(answer.url()).pathname.replace(/\/$/u, "") ===
              "/v1/organization-settings",
          ready,
        ),
        act(),
      ]);
      expect(response.ok()).toBe(true);
    };

    // 1. An older address opens the page. A choice that was not saved is gone
    // when the owner comes back.
    await page.goto("/admin/matter-numbering", { waitUntil: "commit" });
    await expect(page).toHaveURL(
      /\/settings\/organization\/matter-numbering$/u,
      ready,
    );
    const before = await readSettings();
    await chooseNumbering();
    await page.reload({ waitUntil: "commit" });
    await expect(digits).toHaveText(String(before.matterNumberPadding), ready);
    await expect(nextNumber(/^\d{4}\/00001$/u)).toHaveCount(0);

    // 2. Saved, it counts the next two matters.
    await chooseNumbering();
    await settingsSaved(async () => await save.click(ready));
    await page.reload({ waitUntil: "commit" });
    await expect(
      digits,
      "the page shows the digits that were saved",
    ).toHaveText("5", ready);
    // The page that leads here names the numbering that was saved.
    await page.goto("/settings/organization/matters", { waitUntil: "commit" });
    await page
      .getByRole("link", { name: /^Matter numbering.*Year \/ Sequential/u })
      .click(ready);
    await expect(digits).toHaveText("5", ready);
    // A colleague without the right leaves the firm's numbering alone.
    expectRefused({
      call: "a colleague's change of the numbering",
      answer: await apiAnswer(colleague.api, {
        method: "POST",
        path: "/organization-settings",
        data: { matterNumberPattern: "{SEQ}", matterNumberPadding: 2 },
      }),
      status: 403,
    });
    const announced =
      (await nextNumber(/^\d{4}\/00001$/u).textContent(ready)) ?? "";
    const first = await createTestWorkspace(request, "Sale of the orchard");
    const second = await createTestWorkspace(request, "Lease of the orchard");
    expect(
      await readReference(first.id),
      "a new matter takes the number the page announced",
    ).toBe(announced);
    expect(await readReference(second.id)).toBe(announced.replace(/1$/u, "2"));

    // 3. The number shows beside the name only while the owner wants it.
    const breadcrumb = page.getByRole("navigation", {
      name: "Breadcrumb",
      exact: true,
    });
    const openMatter = async () => {
      await page.goto(`/workspaces/${first.id}`, { waitUntil: "commit" });
      await expect(breadcrumb).toContainText(first.name, ready);
    };
    const switchNumber = async () => {
      await page.goto("/settings/organization/matter-numbering", {
        waitUntil: "commit",
      });
      await settingsSaved(async () => await showNumber.click(ready));
    };
    await openMatter();
    await expect(breadcrumb).not.toContainText(announced);
    await switchNumber();
    await openMatter();
    await expect(
      breadcrumb,
      "the number stands beside the matter's name",
    ).toContainText(announced, ready);

    // 4. A name pattern with a word it does not know cannot be saved.
    await page.goto("/settings/organization/matter-numbering", {
      waitUntil: "commit",
    });
    await expect(showNumber).toBeChecked(ready);
    await namePattern.fill("{client}_{title}", ready);
    await expect(
      page.getByRole("alert").filter({
        hasText: "Use only the listed tokens",
      }),
    ).toBeVisible(ready);
    await expect(save).toBeDisabled(ready);
    await namePattern.fill(NAME_PATTERN, ready);
    await settingsSaved(async () => await save.click(ready));
    await page.reload({ waitUntil: "commit" });
    await expect(
      namePattern,
      "the page shows the name pattern that was saved",
    ).toHaveValue(NAME_PATTERN, ready);
    expect(await readSettings()).toMatchObject({
      documentNamePattern: NAME_PATTERN,
      matterNumberPattern: "{YYYY}/{SEQ}",
      matterNumberPadding: 5,
      matterNumberingEnabled: true,
    });
  },
);
