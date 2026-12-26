import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiPut, apiUploadDocx } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { e2eEnv } from "../helpers/env";
import { signInToFeatureOrganization } from "../helpers/feature-organization";
import { closeNotice } from "../helpers/notice";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const jobReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const DOCUMENT_NAME = "Sale of the north building.docx";
const APPROVAL = "The board approved the sale of the north building in spring.";
const ACCOUNT = "The caretaker recalls that the keys were handed over early.";
const PAYMENT = "Every invoice is paid within thirty days of its arrival.";
// The scripted model states one fact for each of these sentences.
const APPROVED_FACT = "The board approved the decision.";
const WITNESS_FACT = "A witness describes the decision as settled.";
const PAYMENT_FACT = "The agreement sets when and how payment falls due.";
const WITNESS_NOTE =
  "An account of what was said, not a record of the decision.";

/** The API answers the first POST to this address, and the reply gets lost. */
const loseFirstReply = async (page: Page, address: string) => {
  let replyLost = false;
  await page.route(
    ({ pathname }) => pathname.replace(/\/$/u, "") === address,
    async (route) => {
      if (replyLost || route.request().method() !== "POST") {
        await route.fallback();
        return;
      }
      replyLost = true;
      const saved = await route.fetch(ready);
      expect(saved.ok()).toBe(true);
      await route.abort("connectionreset");
    },
  );
};

test(
  "facts proposed from a document join the list once accepted, and a doubtful one counts only after a reviewer says so",
  { tag: CORE_WORKFLOW.factList },
  async ({ page }, testInfo) => {
    // timeout: a background run reads the document before the review begins
    test.setTimeout(90_000);
    const api = await signInToFeatureOrganization(
      new URL(e2eEnv.webOrigin).origin,
    );
    try {
      const matter = await createTestWorkspace(api, "fact-list");
      try {
        const list = await apiPut<ApiOk<"v1/lists/:workspaceId", "put">>(
          api,
          `/lists/${matter.id}`,
          { name: "Facts of the sale" },
        );
        const { entityId: documentId } = await apiUploadDocx(
          api,
          matter.id,
          matter.filePropertyId,
          {
            name: DOCUMENT_NAME,
            mimeType: DOCX_MIME_TYPE,
            buffer: await docxWithParagraphs([APPROVAL, ACCOUNT, PAYMENT]),
          },
        );
        const viewId = randomUUID();
        await apiPut(api, `/views/${matter.id}`, {
          id: viewId,
          name: "Verification",
          layout: {
            version: 1,
            type: "avt",
            filters: [],
            sorts: [],
            hiddenProperties: [],
            calculations: [],
            listId: list.id,
          },
        });
        const readFacts = async () => {
          const { items } = await apiGet<
            ApiOk<"v1/lists/:workspaceId/:listId/items", "get">
          >(api, `/lists/${matter.id}/${list.id}/items`);
          return items
            .map(({ name, factDetails, firstSource }) => ({
              name,
              scoring: factDetails?.scoring,
              source: firstSource?.documentId,
            }))
            .toSorted((a, b) => a.name.localeCompare(b.name, "en"));
        };

        const { cookies } = await api.storageState();
        await page.context().clearCookies();
        await page.context().addCookies(cookies);
        const openFacts = async () =>
          await page
            .getByRole("tab", { name: "Anchor facts", exact: true })
            .click(ready);
        await page.goto(`/workspaces/${matter.id}/${viewId}`, {
          waitUntil: "commit",
        });
        await openFacts();
        await page
          .getByRole("button", { name: "Fill in from documents", exact: true })
          .click(ready);
        const dialog = page.getByRole("dialog", {
          name: "Fill in from documents",
        });
        await dialog
          .getByRole("checkbox", { name: DOCUMENT_NAME })
          .click(ready);
        const start = dialog.getByRole("button", {
          name: "Find facts in 1 document",
          exact: true,
        });
        await loseFirstReply(page, `/v1/lists/${matter.id}/fact-extractions`);
        await start.click(ready);
        const startFailed = page.getByRole("heading", {
          name: "Could not start the fact extraction",
          exact: true,
        });
        await expect(startFailed).toBeVisible(ready);
        // The notice can lie over the button that starts the run again.
        await closeNotice(page, startFailed, ready);
        await start.click(ready);
        await expect(dialog).toBeHidden(ready);

        // The page is left while the document is still being read.
        await page.reload({ waitUntil: "commit" });
        await openFacts();
        const rowWith = (button: string, fact: string) =>
          page
            .getByRole("main")
            .getByRole("listitem")
            .filter({
              has: page.getByRole("button", { name: button, exact: true }),
            })
            .filter({ hasText: fact });
        const proposal = (fact: string) => rowWith("Accept", fact);
        const recorded = (fact: string) => rowWith("Actions", fact);
        await expect(proposal(APPROVED_FACT)).toContainText(APPROVAL, jobReady);
        await expect(proposal(WITNESS_FACT)).toContainText(ACCOUNT);
        await expect(proposal(PAYMENT_FACT)).toContainText(PAYMENT);
        expect(await readFacts(), "nothing joins without a reviewer").toEqual(
          [],
        );
        const runs = await apiGet<
          ApiOk<"v1/lists/:workspaceId/:listId/generations", "get">
        >(api, `/lists/${matter.id}/${list.id}/generations`);
        expect(runs.items, "the repeated start is the same run").toHaveLength(
          1,
        );
        const [run] = runs.items;
        const proposed = await apiGet<
          ApiOk<
            "v1/lists/:workspaceId/:listId/generations/:runId/candidates",
            "get"
          >
        >(
          api,
          `/lists/${matter.id}/${list.id}/generations/${run?.id ?? panic("The run is not listed")}/candidates`,
        );
        expect(
          proposed.items.map(({ name }) => name).toSorted(),
          "each sentence is proposed once",
        ).toEqual([WITNESS_FACT, APPROVED_FACT, PAYMENT_FACT].toSorted());

        await loseFirstReply(
          page,
          `/v1/lists/${matter.id}/generation-candidates/accept`,
        );
        const decide = async (fact: string, decision: "Accept" | "Decline") => {
          await proposal(fact)
            .getByRole("button", { name: decision, exact: true })
            .click(ready);
          await expect(proposal(fact)).toHaveCount(0, ready);
        };
        await decide(APPROVED_FACT, "Accept");
        const replyMissing = page.getByRole("heading", {
          name: /^Network error\./u,
        });
        await expect(replyMissing).toBeVisible(ready);
        // The notice leaves by itself, so it is closed before the list is read.
        await closeNotice(page, replyMissing, ready);
        await expect(
          recorded(APPROVED_FACT),
          "the accepted fact is in the list although its reply was lost",
        ).toHaveCount(1, ready);
        await decide(WITNESS_FACT, "Accept");
        await decide(PAYMENT_FACT, "Decline");

        await page.reload({ waitUntil: "commit" });
        await openFacts();
        await expect(recorded(APPROVED_FACT)).toContainText(
          "In scoring",
          ready,
        );
        const witness = recorded(WITNESS_FACT);
        await expect(
          witness,
          "the witness account waits for a reviewer",
        ).toContainText("Held for review");
        await expect(witness).toContainText(WITNESS_NOTE);
        await expect(recorded(PAYMENT_FACT)).toHaveCount(0);
        expect(await readFacts(), "the witness account does not count").toEqual(
          [
            { name: WITNESS_FACT, scoring: "held", source: documentId },
            { name: APPROVED_FACT, scoring: "included", source: documentId },
          ],
        );
        await witness
          .getByRole("button", { name: "Actions", exact: true })
          .click(ready);
        await page
          .getByRole("menuitem", { name: "Include in scoring", exact: true })
          .click(ready);
        const bothCount = [
          { name: WITNESS_FACT, scoring: "included", source: documentId },
          { name: APPROVED_FACT, scoring: "included", source: documentId },
        ];
        await expect
          .poll(readFacts, {
            ...ready,
            message: "both facts count and name their document",
          })
          .toEqual(bothCount);

        await page.reload({ waitUntil: "commit" });
        await openFacts();
        await expect(witness).toContainText("In scoring", ready);
        await expect(recorded(APPROVED_FACT)).toHaveCount(1);
        expect(await readFacts()).toEqual(bothCount);
      } finally {
        await deleteTestWorkspace(api, matter.id, {
          leave: { page, testInfo },
        });
      }
    } finally {
      await api.dispose();
    }
  },
);
