import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

import { messagesIn } from "./messages";
import { answerJson, openTaskPane } from "./task-pane";

const LETTER = {
  body: "Can we accept a cap of 100% of annual fees?",
  id: "message-1",
  kind: "received",
  subject: "The liability cap",
} as const;
const EN = messagesIn("en").outlook;
const CLOUD = { target: "cloud" } as const;

const skill = (slug: string, name: string, needs: string | null = null) => ({
  chat: {
    id:
      slug === "liability-review"
        ? "a".repeat(64)
        : Array.from(slug, (c) => (c.codePointAt(0) ?? 0).toString(16))
            .join("")
            .padEnd(64, "0"),
    workspaceId: null,
  },
  icon: slug === "liability-review" ? "contract" : "court",
  installedId: null,
  description: `What ${name} does with an email, told in more words than fit`,
  name,
  needs,
  slug,
});
const SKILLS = [
  skill("liability-review", "Liability review"),
  skill("plain-language", "Plain language"),
  skill("playbook-builder", "Playbook builder", "tools"),
];

const eight = [
  ...SKILLS,
  ...Array.from({ length: 6 }, (_, i) =>
    skill(`other-${String(i)}`, `Other ${String(i)}`),
  ),
];
type OpenOptions = {
  answer?: (route: Route, pathname: string) => Promise<boolean>;
  language?: string;
  skills?: unknown[];
  width?: number;
};

/** Opens the pane on one email and keeps every request to the assistant.
 *  `answer` says whether it took a call over. */
const openPane = async (
  page: Page,
  {
    answer,
    language = "en-US",
    skills = SKILLS,
    width = 360,
  }: OpenOptions = {},
) => {
  const asked: { body: unknown; pathname: string }[] = [];
  await openTaskPane(page, {
    dialogs: "supported",
    language,
    session: {
      answer: async (route, pathname) => {
        const request = route.request();
        if (request.method() === "POST") {
          asked.push({ body: request.postDataJSON(), pathname });
        }
        if (await answer?.(route, pathname)) {
          return;
        }
        if (pathname.endsWith("/ai/email-skills")) {
          await answerJson(route, { skills });
          return;
        }
        if (pathname.endsWith("/ai/ask-email")) {
          await answerJson(route, {
            answer: "The cap is usual.",
            ranOn: CLOUD,
            sources: [],
          });
          return;
        }
        if (pathname.endsWith("/ai/draft-email")) {
          await answerJson(route, { draft: "We accept.", ranOn: CLOUD });
          return;
        }
        await answerJson(route, { workspaces: [] });
      },
      messages: [LETTER],
    },
    start: "later",
    width,
  });
  await expect(
    page.getByRole("region", { name: LETTER.subject }),
  ).toBeVisible();
  return asked;
};

const box = (page: Page) => page.getByRole("textbox", { name: EN.askLabel });
const list = (page: Page) => page.getByRole("region", { name: EN.skills });
const search = (page: Page) =>
  page.getByRole("searchbox", { name: EN.searchSkills });
const chip = (page: Page) =>
  page.getByRole("button", { name: "Remove skill Liability review" });

test("a typed slash finds a skill, and the question goes with it", async ({
  page,
}) => {
  const asked = await openPane(page, { skills: eight });
  await box(page).pressSequentially("Is this usual? /");
  await expect(search(page)).toBeFocused();
  await expect(list(page).getByText("Playbook builder")).toHaveCount(0);
  await page.keyboard.type("liab");
  await expect(list(page).getByText("Plain language")).toHaveCount(0);
  await expect(
    list(page).getByRole("button", { name: /Liability review/u }),
  ).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");

  await expect(chip(page)).toBeVisible();
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue("Is this usual? ");
  await page.keyboard.press("Enter");

  const turn = page.getByRole("article", { name: "Is this usual?" });
  await expect(turn.getByText("Liability review")).toBeVisible();
  await expect(turn.getByText("The cap is usual.")).toBeVisible();
  await expect(
    turn.getByRole("button", { name: EN.copy, exact: true }),
  ).toBeVisible();
  await expect(
    turn.getByRole("link", { name: EN.continueInStella }),
  ).toHaveAttribute("href", /\/chat\/new\?skill=a{64}$/u);
  await expect(chip(page)).toHaveCount(0);
  expect(asked).toEqual([
    {
      body: expect.objectContaining({
        question: "Is this usual?",
        skill: "a".repeat(64),
      }),
      pathname: "/v1/ai/ask-email",
    },
  ]);
});

test("a skill is picked with the mouse and goes without a word typed", async ({
  page,
}) => {
  const asked = await openPane(page);
  await page.getByRole("button", { exact: true, name: EN.useSkill }).click();
  await list(page)
    .getByRole("button", { name: /Liability review/u })
    .click();
  await page.getByRole("button", { exact: true, name: EN.ask }).click();

  await expect(
    page.getByRole("article", { name: "Liability review" }),
  ).toContainText("The cap is usual.");
  expect(asked).toHaveLength(1);
  expect(asked[0]?.body).toMatchObject({ question: "", skill: "a".repeat(64) });

  // From the first answer on, "+" offers a summary and a draft as well.
  await page
    .getByRole("button", { exact: true, name: EN.addToQuestion })
    .click();
  await page.getByRole("menuitem", { name: EN.skills }).click();
  await expect(
    list(page).getByText("Liability review", { exact: true }),
  ).toBeVisible();
  await expect(list(page).getByText("Playbook builder")).toHaveCount(0);
  await expect(search(page)).toHaveCount(0);
});

test("a picked skill can be taken back, and Escape keeps what was typed", async ({
  page,
}) => {
  await openPane(page);
  await box(page).pressSequentially("/");
  await expect(
    list(page).getByRole("button", { name: /Liability review/u }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(list(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("/");

  await box(page).fill("");
  await box(page).pressSequentially("/");
  await list(page)
    .getByRole("button", { name: /Liability review/u })
    .click();
  await chip(page).click();
  await expect(chip(page)).toHaveCount(0);
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue("");
});

test("Backspace past the slash closes the list and takes it along", async ({
  page,
}) => {
  await openPane(page, { skills: eight });
  await box(page).pressSequentially("Look /");
  await expect(search(page)).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(list(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("Look ");
});

test("a slash within a word is only text", async ({ page }) => {
  await openPane(page);
  await box(page).pressSequentially("and/or on 1/2");
  await expect(box(page)).toHaveValue("and/or on 1/2");
  await expect(list(page)).toHaveCount(0);
});

test("seven usable skills need no search and Back restores the card", async ({
  page,
}) => {
  await openPane(page, { skills: eight.slice(0, -1) });
  await expect(
    page.getByRole("button", { name: EN.addToQuestion, exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: EN.useSkill }).click();
  await expect(list(page).getByText("Other 4", { exact: true })).toBeVisible();
  await expect(list(page).getByText("Playbook builder")).toHaveCount(0);
  await expect(search(page)).toHaveCount(0);
  await expect(
    list(page).getByRole("link", { name: EN.moreSkills }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: EN.draftReply })).toHaveCount(
    0,
  );
  await list(page).getByRole("button", { name: EN.back }).click();
  await expect(page.getByRole("button", { name: EN.draftReply })).toBeVisible();
});

test("matching names show both descriptions and the card drafts with the chosen skill", async ({
  page,
}) => {
  const asked = await openPane(page, {
    skills: [
      { ...skill("first", "Review"), description: "First description" },
      { ...skill("second", "Review"), description: "Second description" },
    ],
  });
  await page.getByRole("button", { name: EN.useSkill }).click();
  await expect(list(page).getByText("First description")).toBeVisible();
  await list(page).getByText("Second description").click();
  await box(page).fill("Accept the cap");
  await page.getByRole("button", { name: EN.draftReply }).click();
  await expect(page.getByRole("textbox", { name: EN.draftLabel })).toHaveValue(
    "We accept.",
  );
  expect(asked).toEqual([
    {
      pathname: "/v1/ai/draft-email",
      body: expect.objectContaining({
        skill: skill("second", "Review").chat.id,
      }),
    },
  ]);
});

test("opening and closing the skill list keeps an edited reply", async ({
  page,
}) => {
  await openPane(page);
  await page.getByRole("button", { name: EN.draftReply }).click();
  const reply = page.getByRole("textbox", { name: EN.draftLabel });
  await expect(reply).toHaveValue("We accept.");
  await reply.fill("We accept the revised limit.");
  await page
    .getByRole("button", { name: EN.addToQuestion, exact: true })
    .click();
  await page.getByRole("menuitem", { name: EN.skills }).click();
  await expect(reply).toBeHidden();
  await list(page).getByRole("button", { name: EN.back }).click();
  await expect(reply).toHaveValue("We accept the revised limit.");
});

test("a refused skill says why in the pane's own words", async ({ page }) => {
  await openPane(page, {
    answer: async (route, pathname) => {
      if (!pathname.endsWith("/ai/ask-email")) {
        return false;
      }
      await answerJson(
        route,
        { code: "email_skill_not_found", message: "Skill not found" },
        404,
      );
      return true;
    },
  });
  await box(page).pressSequentially("/");
  await list(page)
    .getByRole("button", { name: /Liability review/u })
    .click();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText(EN.skillNotFound);
  // It would only be refused again.
  await expect(page.getByRole("button", { name: EN.tryAgain })).toHaveCount(0);
});

test("a skill that now needs chat offers the skills page instead of a stale selection", async ({
  page,
}) => {
  await openPane(page, {
    answer: async (route, pathname) => {
      if (!pathname.endsWith("/ai/ask-email")) {
        return false;
      }
      await answerJson(
        route,
        { code: "email_skill_needs_chat", message: "Requires chat" },
        422,
      );
      return true;
    },
  });
  await box(page).pressSequentially("/");
  await list(page)
    .getByRole("button", { name: /Liability review/u })
    .click();
  await page.keyboard.press("Enter");
  const alert = page.getByRole("alert");
  await expect(alert).toContainText(EN.skillNeedsChat);
  await expect(alert).not.toContainText(EN.noAnswer);
  await expect(
    page.getByRole("link", { name: EN.moreSkills, exact: true }),
  ).toHaveAttribute("href", /\/knowledge\/tools\?kind=skill$/u);
  // It would only be refused again.
  await expect(page.getByRole("button", { name: EN.tryAgain })).toHaveCount(0);
});

test("a list that did not load can be loaded again", async ({ page }) => {
  let reads = 0;
  await openPane(page, {
    answer: async (route, pathname) => {
      if (!pathname.endsWith("/ai/email-skills") || ++reads > 1) {
        return false;
      }
      await answerJson(route, {}, 500);
      return true;
    },
  });
  await box(page).pressSequentially("/");
  await expect(list(page)).toContainText(EN.skillsLoadError);
  await list(page).getByRole("button", { name: EN.tryAgain }).click();
  await expect(
    list(page).getByRole("button", { name: /Liability review/u }),
  ).toBeVisible();
});

test("a second failed load leaves Back focused and Escape returns to the box", async ({
  page,
}) => {
  await openPane(page, {
    answer: async (route, pathname) => {
      if (!pathname.endsWith("/ai/email-skills")) {
        return false;
      }
      await answerJson(route, {}, 500);
      return true;
    },
  });
  await box(page).pressSequentially("/");
  const retry = list(page).getByRole("button", { name: EN.tryAgain });
  await retry.click();
  await expect(retry).toBeVisible();
  await expect(list(page).getByRole("button", { name: EN.back })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(box(page)).toBeFocused();
});

test("a skill without a typed question asks for the pane language", async ({
  page,
}) => {
  const words = messagesIn("de").outlook;
  const asked = await openPane(page, { language: "de-DE" });
  await page.getByRole("button", { name: words.useSkill, exact: true }).click();
  await page.getByRole("button", { name: /Liability review/u }).click();
  await page.getByRole("button", { name: words.ask, exact: true }).click();
  await expect(page.getByText("The cap is usual.")).toBeVisible();
  expect(asked[0]?.body).toMatchObject({
    language: "de",
    skill: "a".repeat(64),
  });
});

test("a person without skills is told so", async ({ page }) => {
  await openPane(page, { skills: [] });
  await box(page).pressSequentially("/");
  await expect(list(page)).toContainText(EN.noSkillsHere);
  await expect(
    list(page).getByRole("link", { name: EN.moreSkills }),
  ).toBeVisible();
});

for (const language of ["en-US", "ar-SA"]) {
  test(`a long list stays inside a narrow pane in ${language}`, async ({
    page,
  }) => {
    const words = messagesIn(language === "ar-SA" ? "ar" : "en").outlook;
    await openPane(page, {
      language,
      skills: Array.from({ length: 40 }, (_, index) =>
        skill(`s-${String(index)}`, `Skill with quite a long name ${index}`),
      ),
      width: 320,
    });
    await page
      .getByRole("textbox", { name: words.askLabel })
      .pressSequentially("/");
    const menu = page.getByRole("region", { name: words.skills });
    await expect(
      menu.getByRole("button", { name: /Skill with quite/u }),
    ).toHaveCount(40);
    const first = menu
      .getByRole("button", { name: /Skill with quite/u })
      .first();
    const icon = await first.locator("svg").boundingBox();
    const name = await first
      .getByText("Skill with quite a long name 0", { exact: true })
      .boundingBox();
    const gap =
      language === "ar-SA"
        ? (icon?.x ?? 999) - ((name?.x ?? 0) + (name?.width ?? 0))
        : (name?.x ?? 999) - ((icon?.x ?? 0) + (icon?.width ?? 0));
    // The name stands beside its icon, on the side the language starts from.
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(16);
    const edges = await menu.boundingBox();
    expect(edges?.x).toBeGreaterThanOrEqual(0);
    expect(edges?.y).toBeGreaterThanOrEqual(0);
    expect((edges?.x ?? 0) + (edges?.width ?? 999)).toBeLessThanOrEqual(320);
    await menu
      .getByRole("button", { name: /Skill with quite/u })
      .nth(39)
      .click();
    await expect(
      page.getByRole("button", { name: /Skill with quite a long name 39/u }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
}
