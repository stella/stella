import { apiGet } from "../helpers/api";
import { loseFirstReply } from "../helpers/lost-reply";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

type Catalogue = ApiOk<"v1/catalogue", "get">;
type Skill = ApiOk<"v1/skills/:skillId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const INSTALL = "/v1/catalogue/install-skill";
const SKILL = { name: "Contract Review", slug: "contract-review-anthropic" };
const SECOND = {
  name: "JurisRank — Argentine Supreme Court Analysis",
  slug: "jurisrank",
};
// What the test stack answers in GitHub's place.
const CHECKLIST = "references/checklist.md";
const descriptionOf = (slug: string) =>
  `Invented instructions of ${slug} for the test stack.`;

test(
  "a skill added from the catalogue brings its files and serves the whole organization",
  { tag: CORE_WORKFLOW.catalogueSkill },
  async ({ browser, browserErrors, colleague, page, request }) => {
    const skillIdFor = async (api: typeof request, slug: string) => {
      const { entries } = await apiGet<Catalogue>(api, "/catalogue");
      const listed = entries.find((entry) => entry.slug === slug);
      return listed?.kind === "skill" ? listed.chatSkillId : null;
    };
    const installedSkills = async () => {
      const { entries } = await apiGet<Catalogue>(request, "/catalogue");
      return entries
        .filter(
          (entry) =>
            entry.kind === "skill" && entry.installState === "installed",
        )
        .map(({ displayName }) => displayName)
        .toSorted();
    };
    const addButton = page.getByRole("button", {
      name: "Add to stella",
      exact: true,
    });
    const installed = page.getByRole("button", {
      name: "Installed",
      exact: true,
    });

    // stella brings skills of its own; only what is added here counts.
    const installedBefore = await installedSkills();

    // The owner adds the skill for everybody; its files come with it.
    await page.goto(`/knowledge/tools/${SKILL.slug}`, { waitUntil: "commit" });
    await addButton.click(ready);
    await expect(installed, "the organization has the skill").toBeVisible(
      ready,
    );
    await page.reload({ waitUntil: "commit" });
    await expect(installed, "the skill is still added").toBeVisible(ready);
    const skillId = await skillIdFor(colleague.api, SKILL.slug);
    expect(skillId, "a colleague has the added skill").not.toBeNull();
    const skill = await apiGet<Skill>(colleague.api, `/skills/${skillId}`);
    expect(skill).toMatchObject({
      description: descriptionOf(SKILL.slug),
      scope: "team",
      slug: SKILL.slug,
    });
    expect(
      skill.resources.map(({ content, path }) => ({ content, path })),
      "the skill keeps the files beside its instructions",
    ).toEqual([
      { content: `Invented checklist of ${SKILL.slug}.`, path: CHECKLIST },
    ]);

    // A colleague may use it in a chat, not add skills for everybody.
    const theirs = await openBrowserOf({
      api: colleague.api,
      browser,
      browserErrors,
    });
    try {
      await theirs.page.goto("/knowledge/tools?kind=skill", {
        waitUntil: "commit",
      });
      await expect(
        theirs.page
          .getByRole("group", { name: SKILL.name, exact: true })
          .getByRole("button", { name: "Use in chat", exact: true }),
        "a colleague can use the added skill",
      ).toBeVisible(ready);
      await theirs.page.goto(`/knowledge/tools/${SECOND.slug}`, {
        waitUntil: "commit",
      });
      await expect(
        theirs.page.getByRole("button", {
          name: "You do not have permission to do this.",
          exact: true,
        }),
        "a colleague cannot add skills for everybody",
      ).toBeVisible(ready);
    } finally {
      await theirs.close();
    }

    // The text of a catalogue skill is the publisher's: it can be read only.
    await page.goto(`/knowledge/tools/skills/${skillId}`, {
      waitUntil: "commit",
    });
    const description = page.getByRole("textbox", {
      name: "Description",
      exact: true,
    });
    await expect(description).toHaveValue(descriptionOf(SKILL.slug), ready);
    await expect(
      description,
      "the text of a catalogue skill cannot be changed",
    ).not.toBeEditable();

    // The answer to the second skill is lost, but the skill is added once.
    const sent = await loseFirstReply(page, { method: "POST", path: INSTALL });
    await page.goto(`/knowledge/tools/${SECOND.slug}`, { waitUntil: "commit" });
    await addButton.click(ready);
    const failure = page.getByRole("dialog", {
      name: "Install failed",
      exact: true,
    });
    await expect(
      failure.getByText(
        "Network error. Please check your internet connection and try again.",
      ),
      "the person learns that no answer came",
    ).toBeVisible(ready);
    // The page asks the server what is there, so nobody has to add it again.
    await expect(
      installed,
      "the page finds the skill although the answer was lost",
    ).toBeVisible(ready);
    await expect(addButton).toHaveCount(0);
    expect(sent, "the skill is asked for once").toHaveLength(1);
    await page.reload({ waitUntil: "commit" });
    await expect(
      installed,
      "the skill with the lost answer is there",
    ).toBeVisible(ready);
    const added = (await installedSkills()).filter(
      (name) => !installedBefore.includes(name),
    );
    expect(added, "each skill is added once, and nothing else").toEqual([
      SKILL.name,
      SECOND.name,
    ]);
  },
);
