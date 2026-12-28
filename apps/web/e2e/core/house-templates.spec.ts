import { panic } from "better-result";

import { ZipArchive } from "@stll/docx-core/zip";

import { apiGet } from "../helpers/api";
import { readDocumentXml, readSavedTemplate } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

type StyleSets = ApiOk<"v1/style-sets", "get">;
type StyleSetSettings = ApiOk<"v1/style-sets/:styleSetId/editor", "get">;
type Templates = ApiOk<"v1/templates", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const STYLE = "Chambers letters";
const FONT = "Georgia";
const MARGIN_PT = 100;
const MARGIN_TWIPS = 2000;
const STYLED_TEMPLATE = "Letter before claim";
const CATALOGUE_TEMPLATE = "Mutual Non-Disclosure Agreement";

test(
  "a house style shapes a new template, and a catalogue template joins it in the library once",
  { tag: CORE_WORKFLOW.houseTemplates },
  async ({ page, request }) => {
    await page.goto("/knowledge/styles", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Add style", exact: true })
      .first()
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Create style set", exact: true })
      .click(ready);
    const creator = page.getByRole("dialog", { name: "Create style set" });
    await creator
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(STYLE, ready);
    // The body text comes first, before the title and the three levels.
    await creator
      .getByRole("textbox", { name: "Font family", exact: true })
      .first()
      .fill(FONT, ready);
    await creator
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(creator).toBeHidden(ready);

    const row = page.getByRole("listitem").filter({ hasText: STYLE });
    const openEditor = async () => {
      await row
        .getByRole("button", { name: "Actions", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", { name: "Edit", exact: true })
        .click(ready);
    };
    const editor = page.getByRole("dialog", { name: "Edit style set" });
    const font = editor
      .getByRole("textbox", { name: "Font family", exact: true })
      .first();
    const margin = editor.getByRole("spinbutton", {
      name: "Left margin",
      exact: true,
    });
    await openEditor();
    await expect(font).toHaveValue(FONT, ready);
    await editor.getByRole("tab", { name: "Page", exact: true }).click(ready);
    await margin.fill(String(MARGIN_PT), ready);
    await margin.press("Tab");
    await editor
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(editor).toBeHidden(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(row).toBeVisible(ready);
    const { items: styles } = await apiGet<StyleSets>(request, "/style-sets");
    expect(styles.map(({ name }) => name)).toEqual([STYLE]);
    const styleSetId = styles.at(0)?.id ?? panic("The style set is missing");
    const { settings } = await apiGet<StyleSetSettings>(
      request,
      `/style-sets/${styleSetId}/editor`,
    );
    expect(settings.body.fontFamily).toBe(FONT);
    expect(
      settings.page.marginLeftPt,
      "the style set keeps its changed margin",
    ).toBe(MARGIN_PT);
    await openEditor();
    await expect(font).toHaveValue(FONT, ready);
    await editor.getByRole("tab", { name: "Page", exact: true }).click(ready);
    await expect(margin).toHaveValue(String(MARGIN_PT), ready);
    await editor
      .getByRole("button", { name: "Cancel", exact: true })
      .click(ready);
    await expect(editor).toBeHidden(ready);

    await page.goto("/knowledge/templates", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "New template", exact: true })
      .first()
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "New template" });
    await dialog
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(STYLED_TEMPLATE, ready);
    const choice = dialog.getByRole("button", {
      name: new RegExp(`^${STYLE}`, "u"),
    });
    await choice.click(ready);
    await expect(choice).toHaveAttribute("aria-pressed", "true", ready);
    await dialog
      .getByRole("button", { name: "Create", exact: true })
      .click(ready);
    await page.waitForURL(/\/knowledge\/templates\?template=/u, ready);
    const templateId =
      new URL(page.url()).searchParams.get("template") ??
      panic("The template has no address");
    await expect(page.getByTestId("folio-editor")).toBeVisible(ready);
    const { bytes } = await readSavedTemplate(request, templateId);
    const zip = await ZipArchive.read(bytes);
    expect(
      await zip.entry("word/styles.xml")?.text(),
      "the template is set in the house font",
    ).toContain(FONT);
    expect(
      await readDocumentXml(bytes),
      "the template has the house margin",
    ).toMatch(
      new RegExp(`<w:pgMar [^>]*w:left="${String(MARGIN_TWIPS)}"`, "u"),
    );

    await page.goto("/knowledge/templates", { waitUntil: "commit" });
    await page
      .getByRole("link", { name: "Catalogue", exact: true })
      .click(ready);
    await page
      .getByRole("button", { name: CATALOGUE_TEMPLATE, exact: true })
      .click(ready);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: CATALOGUE_TEMPLATE,
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(
      page
        .getByRole("region", { name: "Preview", exact: true })
        .getByText(/is entered into between/u),
      "the catalogue shows how the template reads",
    ).toBeVisible(ready);

    // The copy is stored, and the reply that says so gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        /^\/v1\/template-packs\/[^/]+\/install$/u.test(pathname),
      async (route) => {
        if (replyLost || route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
        replyLost = true;
      },
    );
    const addToLibrary = async () => {
      await page
        .getByRole("button", { name: "Add to library", exact: true })
        .click(ready);
      await page
        .getByRole("dialog", {
          name: new RegExp(`^Add ${CATALOGUE_TEMPLATE} to `, "u"),
        })
        .getByRole("button", { name: "Confirm", exact: true })
        .click(ready);
    };
    await addToLibrary();
    await expect.poll(() => replyLost, ready).toBe(true);
    await expect(
      page.getByRole("heading", {
        name: "The template could not be added",
        exact: true,
      }),
    ).toBeVisible(ready);
    await addToLibrary();
    await expect(
      page.getByRole("heading", {
        name: `${CATALOGUE_TEMPLATE} is in your library`,
        exact: true,
      }),
    ).toBeVisible(ready);

    await page.goto("/knowledge/templates", { waitUntil: "commit" });
    const copy = page.getByRole("button", {
      name: CATALOGUE_TEMPLATE,
      exact: true,
    });
    await expect(copy).toHaveCount(1, ready);
    const { items: library } = await apiGet<Templates>(request, "/templates");
    expect(
      library.map(({ name }) => name).toSorted(),
      "adding the template twice stores it once",
    ).toEqual([STYLED_TEMPLATE, CATALOGUE_TEMPLATE]);
    const copyId =
      library.find(({ name }) => name === CATALOGUE_TEMPLATE)?.id ??
      panic("The catalogue template is missing");
    const savedCopy = await readSavedTemplate(request, copyId);
    expect(savedCopy.text).toContain("is entered into between");
    expect(
      savedCopy.fieldCount,
      "the copy still asks for what the template needs",
    ).toBeGreaterThan(0);
    await copy.click(ready);
    await expect(
      page.getByRole("textbox", { name: "Document content" }),
    ).toContainText("is entered into between", ready);
  },
);
