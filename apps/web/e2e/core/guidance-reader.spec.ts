import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { apiGet } from "../helpers/api";
import { runApiScript } from "../helpers/api-script";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { test as base } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

type Guidance = ApiOk<"v1/soft-law/:documentId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const SCRIPT_TIMEOUT_MS = 60_000;
const seededGuidance = v.object({
  atPublisher: v.pipe(v.string(), v.uuid()),
  shown: v.pipe(v.string(), v.uuid()),
  sourceId: v.pipe(v.string(), v.uuid()),
});

// The reader comes from a link and has not signed in yet.
const test = base.extend({
  storageState: async ({ ownOrganization: _organization }, runFixture) => {
    await runFixture({ cookies: [], origins: [] });
  },
});

test(
  "a link to a regulator's guidance leads through sign-in to its text, or to the publisher",
  { tag: CORE_WORKFLOW.guidanceReader },
  async ({ ownOrganization: { email }, page }) => {
    const token = randomUUID().slice(0, 8);
    const title = `Guidelines on archive keys ${token}`;
    const sentence = `The archivist notes who holds key ${token}.`;
    const printed = await runApiScript("seed-guidance.ts", [title, sentence], {
      timeoutMs: SCRIPT_TIMEOUT_MS,
    });
    const { atPublisher, shown, sourceId } = v.parse(
      seededGuidance,
      JSON.parse(printed.trim().split("\n").at(-1) ?? ""),
    );
    const heading = page.getByRole("heading", { name: title, exact: true });
    const text = page.getByText(sentence, { exact: true });
    const expectSource = async (
      reader: Page,
      id: string,
      source: string,
      issuer: string,
    ) => {
      await expect(
        reader.getByText("Regulatory guidance, not a court decision", {
          exact: true,
        }),
      ).toBeVisible(ready);
      await expect(
        reader.getByText(`Source: ${source}`, { exact: true }),
        "the page names its source",
      ).toBeVisible(ready);
      await expect(
        reader.getByRole("link", {
          name: `Open at the publisher · ${issuer}`,
          exact: true,
        }),
        "the link leads to the publisher's own page",
      ).toHaveAttribute("href", `https://publisher.example/${id}`);
    };

    try {
      // Left once at the sign-in, the link still leads to the document.
      await page.goto(`/guidance/${shown}`, { waitUntil: "commit" });
      const emailField = page.getByRole("textbox", {
        name: "Email",
        exact: true,
      });
      await expect(emailField).toBeVisible(ready);
      await page.reload({ waitUntil: "commit" });
      await expect(emailField).toBeVisible(ready);
      await expect(heading).toHaveCount(0);
      await requestCode(page, email);
      await enterMailedCode(page, email);
      await expect(
        heading,
        "signing in leads back to the guidance",
      ).toBeVisible(ready);
      await expect(text).toBeVisible(ready);
      await expectSource(
        page,
        shown,
        "European Data Protection Board, edpb.europa.eu",
        "European Data Protection Board",
      );
      await page.reload({ waitUntil: "commit" });
      await expect(text).toBeVisible(ready);
      expect(
        await apiGet<Guidance>(page.request, `/soft-law/${shown}`),
      ).toMatchObject({ documentId: shown, textState: "available", title });

      // An issuer that keeps its text to itself: the page says where to read it.
      await page.goto(`/guidance/${atPublisher}`, { waitUntil: "commit" });
      await expect(heading).toBeVisible(ready);
      await expect(
        page.getByText(
          "The text of this document is not available here. Read it at the publisher.",
          { exact: true },
        ),
        "the page says that the text stays with the publisher",
      ).toBeVisible(ready);
      await expect(text).toHaveCount(0);
      await expectSource(
        page,
        atPublisher,
        "Ministerstvo vnitra, mv.gov.cz",
        "Poradní sbor ministra vnitra ke správnímu řádu a správnímu trestání",
      );
      const withheld = await apiGet<Guidance>(
        page.request,
        `/soft-law/${atPublisher}`,
      );
      expect(withheld).toMatchObject({
        documentId: atPublisher,
        text: null,
        textState: "withheld_by_source_setting",
      });
      expect(JSON.stringify(withheld)).not.toContain(sentence);

      await page.goto(`/guidance/${randomUUID()}`, { waitUntil: "commit" });
      await expect(
        page.getByRole("heading", {
          name: "This page is not available",
          exact: true,
        }),
      ).toBeVisible(ready);
    } finally {
      // Guidance belongs to no organization, so nothing else removes it.
      await runApiScript("seed-guidance.ts", ["--remove", sourceId], {
        timeoutMs: SCRIPT_TIMEOUT_MS,
      });
    }
  },
);
