import { panic } from "better-result";
import * as v from "valibot";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import {
  expectMemberDecisionReader,
  waitForHydratedPage,
} from "../helpers/decision-reader";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const CASE_NUMBER = "DEMO 24 C 904/2025";
const QUERY = "neprokázala doručení výpovědi";
/** The seed's paragraphs, numbered from one as the reader shows them. */
const PARAGRAPHS = 11;
const LAST_PARAGRAPH =
  "Proti tomuto rozsudku lze podat odvolání do patnácti dnů od jeho doručení.";
const HOLDING = `Mock holding from ${String(PARAGRAPHS)} paragraphs.`;
const ABSTRACT = `Mock abstract from ${String(PARAGRAPHS)} paragraphs.`;
const ANALYSIS_ROUTE =
  /\/v1\/case\/decisions\/(?<decisionId>[^/]+)\/analysis$/u;

const searchResults = v.object({
  hits: v.array(v.object({ caseNumber: v.string() })),
});

test(
  "a decision gets one analysis that names its paragraphs, also when the reader leaves while it is made",
  { tag: CORE_WORKFLOW.decisionAnalysis },
  async ({ page, request }) => {
    await expect
      .poll(async () => {
        const response = await request.post(
          `${E2E_API_ORIGIN}/v1/case/decisions/search`,
          { data: { country: "CZE", query: QUERY } },
        );
        const found = v.safeParse(searchResults, await response.json());
        return found.success
          ? found.output.hits.map(({ caseNumber }) => caseNumber)
          : response.status();
      }, ready)
      .toContain(CASE_NUMBER);

    await page.goto(`/law/cases?country=cze&q=${encodeURIComponent(QUERY)}`, {
      waitUntil: "commit",
    });
    // Until then the link opens the decision's own page, not the side panel.
    await waitForHydratedPage(page);
    // Opening the decision asks for its analysis; nobody presses a button.
    const asked = page.waitForResponse(
      (response) => ANALYSIS_ROUTE.test(new URL(response.url()).pathname),
      ready,
    );
    await page
      .getByRole("main")
      .getByRole("link", { name: CASE_NUMBER, exact: true })
      .click(ready);
    const { decisionId } =
      ANALYSIS_ROUTE.exec(new URL((await asked).url()).pathname)?.groups ??
      panic("The analysis names no decision");
    await page
      .locator('[data-slot="inspector-dock-pane"]')
      .getByRole("link", { name: "Move to main view", exact: true })
      .click(ready);
    await page.waitForURL("**/law/cze/cases/**", ready);
    // The page goes away before the answer; the work goes on without it.
    await page.reload({ waitUntil: "commit" });

    const reader = await expectMemberDecisionReader(page);
    const holding = reader.getByRole("paragraph").filter({ hasText: HOLDING });
    await expect(holding).toBeVisible(ready);
    await expect(
      reader.getByRole("paragraph").filter({ hasText: ABSTRACT }),
    ).toBeVisible(ready);
    const citation = holding.getByRole("button", {
      name: `Paragraph ${String(PARAGRAPHS)}`,
      exact: true,
    });
    await expect(
      citation,
      "the analysis names the paragraph it rests on",
    ).toBeVisible(ready);
    await citation.click(ready);
    await expect(
      reader.locator(`#p${String(PARAGRAPHS)}`).getByText(LAST_PARAGRAPH),
    ).toBeInViewport(ready);

    const readStored = async () => {
      const answer = await apiGet<
        ApiOk<"v1/case/decisions/:decisionId/analysis", "get">
      >(request, `/case/decisions/${decisionId}/analysis`);
      return answer.status === "done"
        ? answer.analysis
        : panic("The analysis is not stored");
    };
    const stored = await readStored();
    expect(stored).toMatchObject({
      holding: {
        spans: [
          {
            text: HOLDING,
            anchors: [{ startAnchorId: "p11", endAnchorId: "p11" }],
          },
        ],
      },
    });

    // The next opening shows the same analysis; none is made again.
    await page.reload({ waitUntil: "commit" });
    await expect(holding).toBeVisible(ready);
    expect((await readStored()).generatedAt).toBe(stored.generatedAt);
  },
);
