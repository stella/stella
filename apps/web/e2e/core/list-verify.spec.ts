import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { answered } from "../helpers/answered";
import { apiGet, apiPost, apiPut } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { signInToFeatureOrganization } from "../helpers/feature-organization";
import { apiAnswer } from "../helpers/people";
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
const DOCUMENT_NAME = "Whitfield witness statement (sample).docx";
/** A claim the record proves, and the fact it rests on. */
const SIGNED = "I signed the engagement letter on 14 June 2021.";
const SIGNED_FACT = "Engagement letter bearing";
/** A claim no fact covers until a reviewer points it at one. */
const NO_BENEFIT =
  "I did not receive any personal benefit from the arrangement.";
const BENEFIT_FACT = "Credit of £40,000 to";
const COMMENT = "The bank statement speaks against this sentence.";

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
  "a statement checked against the facts keeps each repeated check, the reviewer's note and the claims a changed fact reopened",
  { tag: CORE_WORKFLOW.listVerify },
  async ({ page }, testInfo) => {
    // timeout: a background run checks the document before the review begins
    test.setTimeout(120_000);
    const api = await signInToFeatureOrganization(
      new URL(e2eEnv.webOrigin).origin,
    );
    try {
      const matter = await createTestWorkspace(api, "list-verify");
      try {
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
            listId: null,
          },
        });
        const { cookies } = await api.storageState();
        await page.context().clearCookies();
        await page.context().addCookies(cookies);
        // Set before the page opens: a page that is already loading may keep
        // sending its requests past an interception that starts later.
        await loseFirstReply(page, `/v1/lists/${matter.id}/sample-case`);
        await page.goto(`/workspaces/${matter.id}/${viewId}`, {
          waitUntil: "commit",
        });

        const loadSample = page.getByRole("button", {
          name: "Load sample case",
          exact: true,
        });
        await loadSample.click(ready);
        await expect(
          page.getByRole("heading", {
            name: "Couldn't load the sample case",
            exact: true,
          }),
        ).toBeVisible(ready);
        // After any answer the page reads the lists again itself. It finds the
        // stored case and asks which list to use.
        await expect(
          page.getByText(
            "Choose the list whose facts this matter's documents are checked against.",
            { exact: true },
          ),
        ).toBeVisible(ready);
        await loadSample.click(ready);
        const documentRow = page
          .getByRole("main")
          .getByRole("listitem")
          .filter({ hasText: DOCUMENT_NAME });
        await expect(documentRow, "the sample is loaded once").toHaveCount(
          1,
          ready,
        );
        const { items: lists } = await apiGet<
          ApiOk<"v1/lists/:workspaceId", "get">
        >(api, `/lists/${matter.id}`);
        expect(lists, "the repeated load is the same list").toHaveLength(1);
        const listId = lists.at(0)?.id ?? panic("The sample has no list");

        const testimony = documentRow.getByRole("switch", {
          name: "Testimony",
          exact: true,
        });
        await testimony.click(ready);
        await expect(testimony).toBeChecked(ready);
        await expect(testimony).toBeEnabled(ready);

        await documentRow
          .getByRole("button", { name: "Verify", exact: true })
          .click(ready);
        await expect(page).toHaveURL(/[?&]run=/u, ready);
        const runId =
          new URL(page.url()).searchParams.get("run") ??
          panic("The address does not name the run");
        // The page is left while the document is still being checked.
        await page.reload({ waitUntil: "commit" });
        const claim = (text: string, state: string) =>
          page.getByRole("button", {
            name: new RegExp(`${text.slice(0, -1)}.*\\(${state}`, "u"),
          });
        await expect(claim(SIGNED, "Supported")).toBeVisible(jobReady);
        const readRun = async () => {
          const run = await apiGet<
            ApiOk<"v1/lists/:workspaceId/verifications/:runId", "get">
          >(api, `/lists/${matter.id}/verifications/${runId}`);
          expect(run.status).toBe("completed");
          const find = (text: string) =>
            run.claims.find((entry) => entry.text === text) ??
            panic("The run does not hold the claim");
          return {
            documentId: run.entityId,
            signed: find(SIGNED),
            noBenefit: find(NO_BENEFIT),
          };
        };
        const { documentId, noBenefit, signed } = await readRun();
        expect(noBenefit.verdict.state).toBe("nocover");
        const signedFactIds = signed.refs.map(
          ({ factEntityId }) => factEntityId,
        );
        expect(signedFactIds).toHaveLength(1);

        // The claim is a run of the text: a key press reaches it anywhere.
        await claim(NO_BENEFIT, "No coverage").press("Enter", ready);
        await page
          .getByRole("button", { name: "Link a fact", exact: true })
          .click(ready);
        await page
          .getByRole("combobox", {
            name: "Search the list's facts",
            exact: true,
          })
          .fill("personal account", ready);
        await page
          .getByRole("option", { name: new RegExp(`^${BENEFIT_FACT}`, "u") })
          .click(ready);
        await expect(
          page.getByText("Links changed since the last check.", {
            exact: true,
          }),
        ).toBeVisible(ready);
        const panelSection = (name: string) =>
          page
            .locator("section")
            .filter({ has: page.getByRole("heading", { name, exact: true }) })
            .last();
        const linkedFacts = panelSection("Linked facts");
        const recheck = linkedFacts.getByRole("button", {
          name: "Re-check",
          exact: true,
        });
        await loseFirstReply(page, `/v1/lists/${matter.id}/claim-rechecks`);
        await recheck.click(ready);
        await expect(
          page.getByRole("heading", {
            name: "The claim could not be checked again",
            exact: true,
          }),
        ).toBeVisible(ready);
        await answered(
          page,
          {
            ...ready,
            method: "POST",
            path: `/v1/lists/${matter.id}/claim-rechecks`,
          },
          async () => await recheck.click(ready),
        );
        await expect(claim(NO_BENEFIT, "Contradicted")).toBeVisible(ready);
        const readHistory = async (claimId: string) => {
          const { items } = await apiGet<
            ApiOk<"v1/lists/:workspaceId/claim-reviews", "get">
          >(
            api,
            `/lists/${matter.id}/claim-reviews?runId=${runId}&claimId=${claimId}`,
          );
          return items.map(({ action }) => action);
        };
        expect(
          (await readHistory(noBenefit.id)).filter(
            ({ kind }) => kind === "recheck",
          ),
          "the repeated request checked the claim once",
        ).toHaveLength(1);

        const comments = panelSection("Comments");
        await comments
          .getByRole("button", { name: "Comment", exact: true })
          .click(ready);
        const composer = comments.getByRole("textbox", {
          name: "Comment",
          exact: true,
        });
        await composer.fill(COMMENT);
        await comments
          .getByRole("button", { name: "Save", exact: true })
          .click(ready);
        await expect(composer).toHaveCount(0, ready);
        await expect(comments).toContainText(COMMENT);

        const refused = await apiAnswer(api, {
          method: "POST",
          path: `/lists/${matter.id}/claim-reviews/bulk`,
          data: { runId, claimIds: [noBenefit.id] },
        });
        expect(
          refused.status,
          `a contradicted claim is no routine claim: ${refused.body}`,
        ).toBe(409);
        await answered(
          page,
          {
            ...ready,
            method: "POST",
            path: `/v1/lists/${matter.id}/claim-reviews/bulk`,
          },
          async () =>
            await page
              .getByRole("button", { name: /^Accept \d+ routine claims?$/u })
              .click(ready),
        );
        await expect(
          claim(SIGNED, "Supported, reviewed"),
          "the routine claims are accepted together",
        ).toBeVisible(ready);
        const accepted = await readRun();
        expect(
          accepted.signed.review?.status,
          "the routine claim is saved as reviewed",
        ).toBe("reviewed");
        expect(
          accepted.noBenefit.review?.status ?? null,
          "the contradicted claim still waits for a decision",
        ).toBeNull();

        // The evidence behind an accepted claim turns out to be in doubt.
        await page
          .getByRole("button", { name: "All documents", exact: true })
          .click(ready);
        await page
          .getByRole("tab", { name: "Anchor facts", exact: true })
          .click(ready);
        const fact = page
          .getByRole("main")
          .getByRole("listitem")
          .filter({
            has: page.getByRole("button", { name: "Actions", exact: true }),
          })
          .filter({ hasText: SIGNED_FACT });
        await fact
          .getByRole("button", { name: "Actions", exact: true })
          .click(ready);
        await answered(
          page,
          {
            ...ready,
            method: "PUT",
            path: `/v1/lists/${matter.id}/item-fact-details`,
          },
          async () =>
            await page
              .getByRole("menuitem", {
                name: "Hold out of scoring",
                exact: true,
              })
              .click(ready),
        );
        await expect(fact).toContainText("Held for review", ready);

        await page
          .getByRole("tab", { name: "Documents", exact: true })
          .click(ready);
        await documentRow
          .getByRole("button", { name: "Open", exact: true })
          .click(ready);
        const outOfDate = page.getByRole("button", {
          name: /claims? may be out of date$/u,
        });
        await expect(
          outOfDate,
          "the claims that rest on the fact ask for a new check",
        ).toBeVisible(ready);
        await page
          .getByRole("button", { name: "Re-check all", exact: true })
          .click(ready);
        await expect(
          page.getByRole("status").filter({ hasText: /claims? re-checked/u }),
        ).toBeVisible(ready);
        await expect(outOfDate).toHaveCount(0, ready);

        await page.reload({ waitUntil: "commit" });
        await claim(NO_BENEFIT, "Contradicted").press("Enter", jobReady);
        await expect(comments).toContainText(COMMENT, ready);
        await expect(outOfDate).toHaveCount(0);
        await page
          .getByRole("main")
          .getByRole("button", { name: /^History/u })
          .click(ready);
        await expect(
          page.getByText("Re-checked the claim", { exact: true }),
          "the history tells of one check",
        ).toHaveCount(1, ready);

        const last = await readRun();
        expect(last.noBenefit.verdict.state).toBe("contradicted");
        expect(last.noBenefit.review?.linkedFactIds).toHaveLength(1);
        expect(
          last.signed.refs.map(({ factEntityId }) => factEntityId),
          "the claim no longer rests on the held fact",
        ).not.toContain(signedFactIds.at(0));
        expect(last.signed.staleness ?? []).toEqual([]);
        expect(
          (await readHistory(signed.id)).filter(
            ({ kind }) => kind === "status",
          ),
          "the history keeps that the claim was accepted with the others",
        ).toEqual([{ kind: "status", status: "reviewed", origin: "bulk" }]);
        const saved = await apiGet<
          ApiOk<"v1/lists/:workspaceId/claim-comments", "get">
        >(
          api,
          `/lists/${matter.id}/claim-comments?runId=${runId}&claimId=${noBenefit.id}`,
        );
        expect(
          saved.items.map(({ body, visibility }) => ({ body, visibility })),
          "the comment is saved once and stays private",
        ).toEqual([{ body: COMMENT, visibility: "private" }]);
        const kinds = await apiPost<
          ApiOk<"v1/lists/:workspaceId/source-documents/kinds", "post">
        >(api, `/lists/${matter.id}/source-documents/kinds`, {
          listId,
          documentEntityIds: [documentId],
        });
        expect(kinds.documents.map(({ sourceKind }) => sourceKind)).toEqual([
          "testimony",
        ]);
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
