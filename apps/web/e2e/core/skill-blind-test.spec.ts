import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiStatus, apiUploadDocx, apiWrite } from "../helpers/api";
import { runApiScript } from "../helpers/api-script";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { loseFirstReply } from "../helpers/lost-reply";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const LEASE = "Lease agreement.docx";
const LETTER = "Letter to the landlord.docx";
const DRAFT = "Draft of the judgment.docx";
const JUDGMENT = "Judgment.docx";
const REPAIRS_FILE = "references/repairs.md";

const RENT_POINT =
  "The tenant rented the office on the second floor for five years.";
const LEAK_POINT =
  "The roof leaked for ninety days before the tenant wrote to the landlord.";
/** The same point as its author words it. */
const CORRECTED_LEAK_POINT =
  "The roof leaked for ninety days before the tenant wrote.";
const REPAIR_POINT =
  "An urgent repair must never wait for the consent of the lender.";
/** No document has this date, so no answer can. */
const HEARING_POINT = "The court heard both parties on 12 March 2024.";
const PUBLISH_POINT = "The court orders the landlord to publish this decision.";
const OWN_POINT = "The landlord sent nobody to repair the damage.";
const JUDGMENT_TEXT = [
  RENT_POINT,
  LEAK_POINT,
  REPAIR_POINT,
  HEARING_POINT,
  PUBLISH_POINT,
];

/** The test model answers without a skill from the first three sentences. */
const LEASE_TEXT = [
  "The tenant rents the office on the second floor for five years.",
  "The monthly rent covers heating and cleaning of the shared corridor.",
  "The tenant pays a deposit equal to three months of rent.",
  "Either party may end the lease early when the roof leaks for sixty days.",
];
const LETTER_LEAK =
  "The roof above the office leaked for ninety days before the tenant wrote.";
const LETTER_TEXT = [
  LETTER_LEAK,
  "The landlord received the letter and sent nobody to repair the damage.",
];

const READ_TEXT_JOB = "documentProcessing.dispatchNativeExtraction.twoMinute";
const JOB_SCRIPT_TIMEOUT_MS = 30_000;
const textRead = { timeout: 210_000 };
/** A worker asks the model several times before it hands the test back. */
const worked = { timeout: 60_000 };
const TEST_TIMEOUT_MS = 480_000;

test(
  "a skill is tried on a finished matter, held to the points its author settled, and judged by the author",
  { tag: CORE_WORKFLOW.skillBlindTest },
  async ({ colleague, page, request }) => {
    // timeout: the documents' text is read on a schedule, and the test itself
    // runs in the background twice.
    test.setTimeout(TEST_TIMEOUT_MS);
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

    // A published skill with one file, and a matter with its documents. The
    // judgment comes last, as it does in a matter.
    const { id: skillId } = await apiWrite(request, {
      method: "post",
      path: "v1/skills",
      body: {
        name: "Lease Dispute Review",
        description: "Says what follows from a lease dispute.",
        scope: "team",
        body: "Read the repair rules, then say what follows for the parties.",
      },
    });
    const copyVersion = async () =>
      (
        await apiGet<ApiOk<"v1/skills/:skillId", "get">>(
          request,
          `/skills/${skillId}?state=draft`,
        )
      ).copyVersion;
    await apiWrite(request, {
      method: "post",
      path: "v1/skills/:skillId/resources",
      params: { skillId },
      body: {
        expectedCopyVersion: await copyVersion(),
        path: REPAIRS_FILE,
        content:
          "An urgent repair does not wait for the consent of the lender.",
      },
    });
    await apiWrite(request, {
      method: "post",
      path: "v1/skills/:skillId/publish",
      params: { skillId },
      body: { expectedCopyVersion: await copyVersion() },
    });
    const matter = await createTestWorkspace(request, "northwind-roof");
    const upload = async (name: string, paragraphs: readonly string[]) => {
      const { entityId } = await apiUploadDocx(
        request,
        matter.id,
        matter.filePropertyId,
        {
          name,
          mimeType: DOCX_MIME_TYPE,
          buffer: await docxWithParagraphs(paragraphs),
        },
      );
      return entityId;
    };
    const uploaded = [
      await upload(LEASE, LEASE_TEXT),
      await upload(LETTER, LETTER_TEXT),
      // The judgment's own words in one paragraph.
      await upload(DRAFT, [JUDGMENT_TEXT.join(" ")]),
      await upload(JUDGMENT, JUDGMENT_TEXT),
    ];
    await runApiScript("bring-job-forward.ts", [READ_TEXT_JOB], {
      timeoutMs: JOB_SCRIPT_TIMEOUT_MS,
    });
    await expect
      .poll(
        async () =>
          await Promise.all(
            uploaded.map(async (entityId) => {
              const { citationsStatus } = await apiGet<
                ApiOk<"v1/entities/:workspaceId/entity/:entityId", "get">
              >(request, `/entities/${matter.id}/entity/${entityId}`);
              return citationsStatus;
            }),
          ),
        { ...textRead, message: "the text of every document is read" },
      )
      .toEqual(uploaded.map(() => "none_found"));

    const readTests = async (api = request) =>
      (
        await apiGet<ApiOk<"v1/skill-blind-tests/skills/:skillId", "get">>(
          api,
          `/skill-blind-tests/skills/${skillId}`,
        )
      ).tests;
    const skillPath = `/knowledge/tools/skills/${skillId}`;
    const openTests = async () => {
      await page.goto(skillPath, { waitUntil: "commit" });
      const views = page
        .locator('[data-slot="skill-header-controls"]')
        .getByRole("combobox");
      await views.click(ready);
      await page
        .getByRole("option", { name: "Tests", exact: true })
        .click(ready);
      await expect(views).toHaveText("Tests", ready);
    };
    const pick = async (field: string, name: string) => {
      const box = page.getByRole("combobox", { name: field, exact: true });
      await box.fill(name, ready);
      await page.getByRole("option", { name, exact: true }).click(ready);
      await expect(box).toHaveValue(name, ready);
    };

    // 1. The author picks the matter, how it ended and what the skill gets. A
    // draft with the judgment's own words is refused, and nothing is started.
    await openTests();
    await pick("Matter", matter.name);
    await pick("How the matter ended", JUDGMENT);
    const documents = page.getByRole("group", {
      name: "What the skill gets",
      exact: true,
    });
    const choice = (name: string) =>
      documents.getByRole("checkbox", { name, exact: true });
    await expect(
      choice(JUDGMENT),
      "the outcome is not offered as a document",
    ).toHaveCount(0);
    await choice(LEASE).click(ready);
    await choice(LETTER).click(ready);
    await choice(DRAFT).click(ready);
    const start = page.getByRole("button", { name: "Start test", exact: true });
    await start.click(ready);
    const refusal = page.getByRole("alert").filter({ hasText: DRAFT });
    await expect(
      refusal,
      "a document that gives the outcome away is refused",
    ).toContainText(
      "Nearly the same text as the outcome, so the skill would know it.",
      ready,
    );
    expect(await readTests()).toEqual([]);
    await choice(DRAFT).click(ready);
    await start.click(ready);

    // 2. stella lists what the judgment says. The author corrects one point,
    // drops one and adds one. The server takes them, but its answer is lost.
    await expect(
      page.getByRole("heading", { name: "What should the answer contain?" }),
    ).toBeVisible(worked);
    const point = (number: number) =>
      page.getByRole("textbox", { name: `Point ${number}`, exact: true });
    for (const [index, text] of JUDGMENT_TEXT.entries()) {
      await expect(point(index + 1)).toHaveValue(text, ready);
    }
    await point(2).fill(CORRECTED_LEAK_POINT, ready);
    await page
      .getByRole("listitem")
      .filter({ has: point(5) })
      .getByRole("button", { name: "Remove", exact: true })
      .click(ready);
    await expect(point(5)).toHaveCount(0);
    await page
      .getByRole("button", { name: "Add a point", exact: true })
      .click(ready);
    await point(5).fill(OWN_POINT, ready);

    const [
      { id: testId } = panic("The started test is not listed"),
      ...others
    ] = await readTests();
    expect(others).toEqual([]);
    const testPath = `/skill-blind-tests/${testId}`;
    const readTest = async () =>
      await apiGet<ApiOk<"v1/skill-blind-tests/:testId", "get">>(
        request,
        testPath,
      );
    const readOpen = async () => {
      const { access } = await readTest();
      return access.type === "open"
        ? access
        : panic(`The test is closed to its author: ${access.reason}`);
    };
    const confirmed = await loseFirstReply(page, {
      method: "PUT",
      path: `/v1${testPath}/points`,
    });
    await page
      .getByRole("button", { name: "Confirm and run", exact: true })
      .click(ready);
    await expect
      .poll(async () => (await readTest()).pointsConfirmedAt, ready)
      .not.toBeNull();
    // The page goes on by itself: it reads the test again and leaves nothing
    // to confirm. Its text does not depend on how far the test is by now.
    await expect(
      page.getByRole("heading", { name: "What should the answer contain?" }),
      "the page moves on although the answer was lost",
    ).toBeHidden(ready);
    await expect(
      page.getByRole("heading", { name: matter.name, exact: true }),
    ).toBeVisible();
    expect(confirmed).toHaveLength(1);
    // Confirmed once more, from a page that never heard back, with less.
    const repeated = await apiAnswer(request, {
      method: "PUT",
      path: `${testPath}/points`,
      data: { points: (await readOpen()).points?.slice(0, 1) },
    });
    expect(repeated.status, repeated.body).toBe(409);
    expect(
      (await readOpen()).points?.map(({ text }) => text),
      "the points are kept as their author settled them",
    ).toEqual([
      RENT_POINT,
      CORRECTED_LEAK_POINT,
      REPAIR_POINT,
      HEARING_POINT,
      OWN_POINT,
    ]);

    // 3. The author leaves and comes back to the result. The skill's answer
    // has two points more than the one without it, and misses one its own file
    // speaks of. The date no document holds is set apart.
    const listed = page
      .getByRole("button")
      .filter({ hasText: matter.name })
      .filter({ hasText: "2 documents" });
    await openTests();
    await listed.click(ready);
    const score = (found: number) =>
      page.getByRole("heading", {
        name: `With the skill: ${found} of 4 points`,
        exact: true,
      });
    await expect(
      score(3),
      "the score counts the points the documents can answer",
    ).toBeVisible(worked);
    await expect(
      page.getByText("Without the skill: 1 of 4", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", {
        name: "1 more point cannot be found in the documents",
      }),
    ).toBeVisible();
    const row = (text: string) =>
      page.getByRole("listitem").filter({ hasText: text });
    await expect(row(REPAIR_POINT)).toContainText("Missed");
    await expect(
      row(REPAIR_POINT),
      "a miss says where the skill had it",
    ).toContainText(
      `The skill read this in ${REPAIRS_FILE}, but did not apply it.`,
    );
    await expect(row(OWN_POINT)).toContainText("Found");
    await row(OWN_POINT)
      .getByRole("button", { name: "Compare wording", exact: true })
      .click(ready);
    await expect(row(OWN_POINT)).toContainText("You added this point.");
    await expect(page.getByText(PUBLISH_POINT)).toHaveCount(0);

    const { results } = await readOpen();
    const finished = results ?? panic("A finished test has its results");
    expect(
      finished.results
        .map(({ cause, point: { text }, withoutSkill, withSkill }) => ({
          cause: cause?.type ?? null,
          text,
          withoutSkill: withoutSkill?.verdict,
          withSkill: withSkill.verdict,
        }))
        .toSorted((left, right) => (left.text < right.text ? -1 : 1)),
    ).toEqual(
      [
        {
          cause: null,
          text: RENT_POINT,
          withoutSkill: "found",
          withSkill: "found",
        },
        {
          cause: null,
          text: CORRECTED_LEAK_POINT,
          withoutSkill: "missed",
          withSkill: "found",
        },
        {
          cause: "opened_not_applied",
          text: REPAIR_POINT,
          withoutSkill: "missed",
          withSkill: "missed",
        },
        {
          cause: "fact_not_in_documents",
          text: HEARING_POINT,
          withoutSkill: "missed",
          withSkill: "missed",
        },
        {
          cause: null,
          text: OWN_POINT,
          withoutSkill: "missed",
          withSkill: "found",
        },
      ].toSorted((left, right) => (left.text < right.text ? -1 : 1)),
    );
    expect(finished.skillAnswer.filesOpened).toContain(REPAIRS_FILE);
    expect(finished.skillAnswer.text).toContain(LETTER_LEAK);
    expect(finished.plainAnswer?.text).not.toContain(LETTER_LEAK);

    // The test is its author's alone, also inside the organization.
    expect(
      await apiStatus(colleague.api, testPath),
      "a colleague cannot open the test",
    ).toBe(404);
    expect(await readTests(colleague.api)).toEqual([]);

    // 4. The author disagrees with one verdict. Their view counts, stella's
    // stays beside it, and both are there after a reload.
    await row(REPAIR_POINT)
      .getByRole("button", { name: /^I disagree/u })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "The answer contains it", exact: true })
      .click(ready);
    await expect(score(4)).toBeVisible(ready);
    await openTests();
    await expect(listed, "the list counts the author's view").toContainText(
      "With the skill: 4 of 4 points",
      ready,
    );
    await expect(listed).toContainText("Finished");
    await listed.click(ready);
    await expect(score(4)).toBeVisible(ready);
    await expect(row(REPAIR_POINT)).toContainText("Counts as found");
    await expect(row(REPAIR_POINT)).toContainText("stella: Missed");
    await expect(
      row(REPAIR_POINT).getByRole("button", {
        name: /^Your view: The answer contains it/u,
      }),
    ).toBeVisible(ready);

    const { access, decisions } = await readTest();
    const stored =
      access.type === "open"
        ? access.results?.results.find((it) => it.point.text === REPAIR_POINT)
        : undefined;
    expect(stored?.withSkill.verdict, "stella's verdict stays").toBe("missed");
    expect(decisions, "the author's view is stored on that point").toEqual({
      [stored?.point.id ?? panic("The point has no result")]: "found",
    });

    // 5. The author deletes the test by the matter's name.
    await page
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);
    const question = page.getByRole("alertdialog", {
      name: "Delete this test?",
    });
    const confirm = question.getByRole("button", {
      name: "Delete",
      exact: true,
    });
    await expect(confirm).toBeDisabled(ready);
    await question
      .getByRole("textbox", { name: "Type the matter’s name to confirm" })
      .fill(matter.name, ready);
    await confirm.click(ready);
    await expect(question).toBeHidden(ready);
    expect(await apiStatus(request, testPath), "the test is gone").toBe(404);
    expect(await readTests()).toEqual([]);
    await openTests();
    await expect(start).toBeVisible(ready);
  },
);
