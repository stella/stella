// The steps of a candidate in Chrome, with made-up matters.
import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiPut,
  apiUploadDocx,
} from "../../apps/web/e2e/helpers/api";
import { readDocumentHistory } from "../../apps/web/e2e/helpers/docx";
import { searchTitles } from "../../apps/web/e2e/helpers/global-search";
import { openMatterInfo } from "../../apps/web/e2e/helpers/matter-page";
import { readPdfPages, textPdf } from "../../apps/web/e2e/helpers/pdf";
import { openSavedView } from "../../apps/web/e2e/helpers/saved-views";
import { expect, test } from "../../apps/web/e2e/helpers/test";
import { createTestWorkspace } from "../../apps/web/e2e/helpers/workspace";
import messages from "../../apps/web/src/i18n/langs/en.json" with { type: "json" };

const ready = { timeout: 45_000 };
const SHOTS = process.env["OUT_DIR"] ?? panic("OUT_DIR");
const say = (w: string) => appendFileSync(`${SHOTS}/chrome-log.txt`, `${w}\n`);
test.afterEach(async ({ page }, info) => {
  say(`${info.title} (${info.testId}): ${info.status}`);
  if (info.status !== "passed") {
    await page.screenshot({
      path: `${SHOTS}/stopped-${info.testId}.png`,
    });
  }
});
const panelOf = (page: Page) => page.locator('[data-slot="inspector-dock"]');
const pdfState = async (
  request: APIRequestContext,
  matter: string,
  entity: string,
) => {
  const { versions } = await readDocumentHistory(
    request,
    `/entities/${matter}/entity/${entity}`,
  );
  const pages = await readPdfPages(
    await apiDownloadFileField(
      request,
      matter,
      versions.at(0)?.file?.fieldId ?? panic("no file"),
    ),
  );
  return {
    versions: versions.length,
    text: pages.map(({ text }) => text.trim()),
  };
};
const edit = async (page: Page, from: string, to: string, enter: boolean) => {
  await page
    .locator("[data-text-layer] span", { hasText: from })
    .first()
    .click(ready);
  const box = page.locator("[data-pdf-edit] textarea").first();
  await expect(box).toBeVisible(ready);
  await box.fill(to);
  if (enter) {
    await box.press("Enter");
  }
};
const layer = async (page: Page, words: string) =>
  await page.locator("[data-text-layer] span", { hasText: words }).count();

test("row1 pdf: edit, save, version 2, search, text", async ({
  page,
  request,
}) => {
  const matter = await createTestWorkspace(request, "rc3-pdf");
  const f = await apiUploadDocx(request, matter.id, matter.filePropertyId, {
    name: "Schedule.pdf",
    mimeType: PDF_MIME_TYPE,
    buffer: textPdf([["Payment schedule"], ["Rent 120"]]),
  });
  await page.goto(
    `/workspaces/${matter.id}/${matter.viewId}/document?entity=${f.entityId}&field=${f.fieldId}&pdfPage=2`,
    { waitUntil: "domcontentloaded" },
  );
  await edit(page, "Rent 120", "Rent 210", true);
  await page
    .getByRole("button", {
      name: messages.workspaces.pdf.pageEditor.saveVersion,
      exact: true,
    })
    .click(ready);
  await expect
    .poll(async () => await pdfState(request, matter.id, f.entityId), ready)
    .toEqual({ versions: 2, text: ["Payment schedule", "Rent 210"] });
  await expect(page).not.toHaveURL(new RegExp(f.fieldId, "u"), ready);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(
    page.locator("[data-text-layer] span", { hasText: "Rent 210" }).first(),
  ).toBeVisible(ready);
  await expect
    .poll(async () => await searchTitles(request, '"Rent 210"'), ready)
    .toEqual(["Schedule.pdf"]);
  await page.screenshot({ path: `${SHOTS}/row1.png` });
  say("1: version 2, file and page hold the edit, the search finds it once");
});

const SAVED_ONCE = { edited: 1, old: 0, versions: 2, text: ["Rent 210"] };

for (const kind of [
  "panel, applied",
  "panel, box still open",
  "main view, applied",
] as const) {
  test(`row2 pdf swapped: ${kind}`, async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "rc3-move");
    const s = kind.replaceAll(/[^a-z]+/gu, "-");
    const inPanel = kind.startsWith("panel");
    const f = await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: "Rent.pdf",
      mimeType: PDF_MIME_TYPE,
      buffer: textPdf([["Rent 120"]]),
    });
    const look = async (where: string, shot: string) => {
      const held = async () => ({
        edited: await layer(page, "Rent 210"),
        old: await layer(page, "Rent 120"),
        ...(await pdfState(request, matter.id, f.entityId)),
      });
      try {
        await expect.poll(held, ready).toEqual(SAVED_ONCE);
        say(
          `2 ${kind}: ${where} as expected, then ${JSON.stringify(await held())}`,
        );
        await expect.poll(held, ready).toEqual(SAVED_ONCE);
      } finally {
        say(`2 ${kind}: ${where} ${JSON.stringify(await held())}`);
        await page.screenshot({ path: `${SHOTS}/row2-${s}-${shot}.png` });
      }
    };
    const swap = page.getByRole("button", {
      name: messages.inspector.swapViews,
      exact: true,
    });
    const openChat = async () => {
      await page
        .locator('[data-slot="inspector-rail"]')
        .getByRole("button", { name: /^(?:New chat|Open chat)$/u })
        .first()
        .click(ready);
      await expect(swap.first()).toBeVisible(ready);
    };
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Table", ready);
    await page
      .getByRole("grid")
      .getByRole("button", { exact: true, name: "Rent.pdf" })
      .click(ready);
    if (inPanel) {
      await edit(page, "Rent 120", "Rent 210", kind === "panel, applied");
    }
    await panelOf(page)
      .getByRole("button", { name: messages.inspector.moveToMain })
      .first()
      .click(ready);
    await expect(page).toHaveURL(/\/document\?/u, ready);
    if (inPanel) {
      await look("moved to the main view", "1-main");
    }
    await openChat();
    if (!inPanel) {
      await edit(page, "Rent 120", "Rent 210", true);
    }
    await swap.first().click(ready);
    await expect(page).toHaveURL(/\/chat\//u, ready);
    await look("beside the chat", "2-side");
    await swap.first().click(ready);
    await expect(page).toHaveURL(/\/document\?/u, ready);
    await look("back in the main view", "3-main");
    await page.reload({ waitUntil: "domcontentloaded" });
    await look("loaded again", "4-again");
  });
}

test("row6 a matter copied with its content", async ({ page, request }) => {
  const matter = await createTestWorkspace(request, "rc3-copy");
  const docx = await readFile(
    path.resolve(
      import.meta.dirname,
      "../../apps/web/e2e/fixtures/simple.docx",
    ),
  );
  const a = await apiUploadDocx(request, matter.id, matter.filePropertyId, {
    name: "Lease.docx",
    mimeType: DOCX_MIME_TYPE,
    buffer: docx,
  });
  const b = await apiUploadDocx(request, matter.id, matter.filePropertyId, {
    name: "Plan.pdf",
    mimeType: PDF_MIME_TYPE,
    buffer: textPdf([["Plan 7"]]),
  });
  await apiPut(request, `/properties/${matter.id}`, {
    name: "Kind",
    contentType: "single-select",
    toolType: "manual-input",
    options: [
      { value: "Lease", color: "blue" },
      { value: "Will", color: "green" },
    ],
  });
  await apiPut(request, `/properties/${matter.id}`, {
    name: "Remark",
    contentType: "text",
    toolType: "manual-input",
  });
  type Property = { id: string; name: string; content: unknown };
  const properties = async (id: string) =>
    await apiGet<Property[]>(request, `/properties/${id}`);
  const own = await properties(matter.id);
  const idOf = (name: string) =>
    own.find((p) => p.name === name)?.id ?? panic(name);
  const set = async (entityId: string, propertyId: string, content: unknown) =>
    await apiPost(request, `/fields/${matter.id}`, {
      expectedFieldId: "empty",
      entityId,
      propertyId,
      content,
    });
  await set(a.entityId, idOf("Kind"), {
    version: 1,
    type: "single-select",
    value: "Lease",
  });
  await set(b.entityId, idOf("Kind"), {
    version: 1,
    type: "single-select",
    value: "Will",
  });
  await set(b.entityId, idOf("Remark"), {
    version: 1,
    type: "text",
    value: "Seventh plot",
  });
  type Entity = {
    name?: string;
    fields: {
      id: string;
      propertyId: string;
      content: { type: string; value?: unknown; fileName?: string };
    }[];
  };
  const facts = async (id: string) => {
    const props = await properties(id);
    const nameOf = new Map(props.map((p) => [p.id, p.name]));
    const tree = await apiPost<{ items: { entityId: string }[] }>(
      request,
      `/entities/${id}/filesystem-tree`,
      {},
    );
    const files: Record<string, unknown>[] = [];
    for (const { entityId } of tree.items) {
      const entity = await apiGet<Entity>(
        request,
        `/entities/${id}/entity/${entityId}`,
      );
      const cells: Record<string, unknown> = {};
      for (const field of entity.fields) {
        if (field.content.type === "file") {
          const bytes = await apiDownloadFileField(request, id, field.id);
          cells[nameOf.get(field.propertyId) ?? "?"] =
            `${field.content.fileName} ${bytes.toString("base64")}`;
        } else {
          cells[nameOf.get(field.propertyId) ?? "?"] = field.content.value;
        }
      }
      files.push(cells);
    }
    return {
      columns: props
        .map(({ name, content }) => JSON.stringify({ name, content }))
        .toSorted(),
      files: files
        .map((cells) => JSON.stringify(Object.entries(cells).toSorted()))
        .toSorted(),
    };
  };
  const before = await facts(matter.id);
  await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
    waitUntil: "domcontentloaded",
  });
  await openMatterInfo(page, ready);
  await page
    .getByRole("button", {
      name: messages.workspaces.duplicateWithContent,
      exact: true,
    })
    .click(ready);
  await page
    .getByRole("dialog")
    .getByRole("button", { name: messages.common.duplicate, exact: true })
    .click(ready);
  await page.waitForURL(
    (u) =>
      u.pathname.startsWith("/workspaces/") && !u.pathname.includes(matter.id),
    { timeout: 60_000 },
  );
  const copy = new URL(page.url()).pathname.split("/")[2] ?? panic("no copy");
  await expect(
    page
      .getByRole("navigation")
      .getByText(/^rc3-copy-\w+ \(1\)$/u)
      .first(),
  ).toBeVisible(ready);
  await openSavedView(page, "Table", ready);
  for (const words of ["Lease.docx", "Plan.pdf", "Will", "Seventh plot"]) {
    await expect(page.getByRole("grid").getByText(words).first()).toBeVisible(
      ready,
    );
  }
  await page.screenshot({ path: `${SHOTS}/row6.png` });
  const after = await facts(copy);
  const short = (held: unknown) =>
    JSON.stringify(held).replaceAll(
      /[A-Za-z0-9+/=]{200,}/gu,
      (bytes) => `(${bytes.length} characters of the file)`,
    );
  say(`6: original ${short(before)}`);
  say(`6: copy     ${short(after)}`);
  expect(before.files).toHaveLength(2);
  expect(after).toEqual(before);
  expect(await facts(matter.id)).toEqual(before);
});

test("row7 the choice Ask stays", async ({ page }) => {
  const chip = page.getByRole("button", {
    name: /^(?:Permissions$|Runs on: )/u,
  });
  const item = (name: string) =>
    page.getByRole("menuitemradio", {
      name: new RegExp(`^(?:Selected\\s*)?${name}\\b`, "u"),
    });
  const chosen = async () => {
    await chip.click(ready);
    await expect(item("Ask")).toBeVisible(ready);
    const all = await page
      .getByRole("menuitemradio")
      .evaluateAll((rows) =>
        rows.map(
          (r) =>
            `${r.getAttribute("aria-checked") === "true" ? "[x]" : "[ ]"} ${(r as HTMLElement).innerText.replace(/\s+/gu, " ")}`,
        ),
      );
    const ask = await item("Ask").getAttribute("aria-checked");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0, ready);
    return { ask, all };
  };
  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  await expect(chip).toBeVisible(ready);
  say(`7: new chat ${JSON.stringify((await chosen()).all)}`);
  await chip.click(ready);
  await item("Ask").click(ready);
  await page.screenshot({ path: `${SHOTS}/row7-ask.png` });
  await page.keyboard.press("Escape");
  const box = page.getByRole("textbox", { name: /type your question/iu });
  await box.focus();
  await box.pressSequentially("Which notice periods differ?");
  await page.getByRole("button", { name: "Send message" }).click(ready);
  await page.waitForURL(
    (u) => /\/chat\/[0-9a-f-]{20,}/u.test(u.pathname) || /thread/u.test(u.href),
    ready,
  );
  await expect(page.getByRole("log")).toContainText(
    "notice periods, governing",
    ready,
  );
  const sent = await chosen();
  say(`7: after the send Ask ${sent.ask}`);
  const at = page.url();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(chip).toBeVisible(ready);
  await expect.poll(async () => (await chosen()).ask, ready).toBe("true");
  const reloaded = await chosen();
  say(`7: after a reload Ask ${reloaded.ask}`);
  await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("button", { name: "New matter", exact: true }),
  ).toBeVisible(ready);
  await page.goto(at, { waitUntil: "domcontentloaded" });
  await expect(chip).toBeVisible(ready);
  await expect.poll(async () => (await chosen()).ask, ready).toBe("true");
  const later = await chosen();
  await page.screenshot({ path: `${SHOTS}/row7-later.png` });
  say(`7: in the same chat later ${JSON.stringify(later.all)}`);
  expect([sent.ask, reloaded.ask, later.ask]).toEqual(["true", "true", "true"]);
});
