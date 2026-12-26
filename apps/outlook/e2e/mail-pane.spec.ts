import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

import {
  answerJson,
  openTaskPane,
  releaseReads,
  selectMessage,
  setReads,
} from "./task-pane";
import type { SampleMessage } from "./task-pane";

const CONTRACT = {
  body: "Can we accept a cap of 100% of annual fees?",
  id: "message-1",
  kind: "received",
  subject: "Supply agreement: the liability cap",
} as const;
const LUNCH = {
  body: "Are you free at noon?",
  id: "message-2",
  kind: "received",
  subject: "Lunch on Thursday",
} as const;
const DRAFT = {
  body: "",
  id: "draft-1",
  kind: "draft",
  subject: "Supply agreement: our comments",
} as const;
const OTHER_DRAFT = {
  body: "",
  id: "draft-2",
  kind: "draft",
  subject: "Office party",
} as const;
/** Another draft that starts out just like the first. */
const TWIN_DRAFT = { ...DRAFT, body: "Another text.", id: "draft-twin" };
const SILENT = /Outlook did not answer/u;
/** Longer than the pane waits for an answer of Outlook. */
const PAST_THE_LIMIT_MS = 11_000;
const NOTICE = /send this email's text to your organization's AI provider/u;
const MATTER_COUNT = 30;

const matterId = (index: number) =>
  `0190a1b2-0000-7000-8000-${String(index).padStart(12, "0")}`;

const MATTERS = {
  workspaces: Array.from({ length: MATTER_COUNT }, (_, index) => ({
    client: null,
    color: null,
    id: matterId(index),
    lastActivityAt: null,
    // The first one is what the contract's subject points to.
    name:
      index === 0 ? "Supply agreement" : `Matter ${String(index)} of thirty`,
    reference: null,
  })),
};

type OpenOptions = {
  messages?: [SampleMessage, ...SampleMessage[]];
  answer?: (route: Route, pathname: string) => Promise<void>;
};

/** Opens the pane on the first message, the contract by default, and lists every write it sends. */
const openMailPane = async (
  page: Page,
  {
    answer = async (route) => await answerJson(route, MATTERS),
    messages = [CONTRACT, LUNCH],
  }: OpenOptions = {},
) => {
  const writes: string[] = [];
  await openTaskPane(page, {
    dialogs: "supported",
    session: {
      answer: async (route, pathname) => {
        if (route.request().method() !== "GET") {
          writes.push(pathname);
        }
        await answer(route, pathname);
      },
      messages,
    },
    start: "later",
    width: 360,
  });
  await expect(page.getByText(messages[0].subject)).toBeVisible();
  return writes;
};

const OPENINGS = {
  hover: async (page: Page) =>
    await page.getByRole("button", { name: "How answers are made" }).hover(),
  keyboard: async (page: Page) => {
    await page.getByRole("button", { name: "How answers are made" }).focus();
    await page.keyboard.press("Enter");
  },
  press: async (page: Page) =>
    await page.getByRole("button", { name: "How answers are made" }).click(),
} as const;

for (const [way, open] of Object.entries(OPENINGS)) {
  test(`the notice on how answers are made opens by ${way}`, async ({
    page,
  }) => {
    await openMailPane(page);
    await expect(page.getByText(NOTICE)).toHaveCount(0);
    await open(page);
    await expect(page.getByText(NOTICE)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText(NOTICE)).toHaveCount(0);
  });
}

test("the matters load again after a failure, and every one can be reached", async ({
  page,
}) => {
  let fails = true;
  await openMailPane(page, {
    answer: async (route) =>
      fails
        ? await answerJson(route, { message: "Unavailable" }, 400)
        : await answerJson(route, MATTERS),
  });
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(page.getByText("No matters matched")).toHaveCount(0);

  fails = false;
  await retry.click();
  await page.getByRole("button", { name: "Change" }).click();
  const matters = page.getByRole("button", { name: /^Matter \d+ of thirty/u });
  const last = page.getByRole("button", {
    name: `Matter ${String(MATTER_COUNT - 1)} of thirty`,
  });
  await expect(last).toHaveCount(0);

  const search = page.getByRole("searchbox", { name: "Search matters" });
  await search.fill(`matter ${String(MATTER_COUNT - 1)}`);
  await expect(last).toBeVisible();
  await search.fill("zeta");
  await expect(page.getByText("No matters matched")).toBeVisible();

  await search.fill("");
  await page.getByRole("button", { name: /^Show \d+ more$/u }).click();
  await expect(matters).toHaveCount(MATTER_COUNT - 1);
});

test("a press after Outlook moved on acts on neither email", async ({
  page,
}) => {
  const presses = ["File email", "Summarize", "Draft reply"];
  const writes = await openMailPane(page);
  for (const name of presses) {
    await selectMessage(page, CONTRACT.id, "heard");
    const button = page.getByRole("button", { exact: true, name });
    await expect(button).toBeVisible();
    await expect(page.getByText(CONTRACT.subject)).toBeVisible();

    await selectMessage(page, LUNCH.id, "unheard");
    await expect(page.getByText(CONTRACT.subject)).toBeVisible();
    await button.click();
    await expect(page.getByText(LUNCH.subject)).toBeVisible();
    await expect(page.getByText(/so nothing was done/u)).toBeVisible();
    await expect(page.getByText(CONTRACT.subject)).toHaveCount(0);
  }
  expect(writes).toEqual([]);
});

test("a draft for the former email never opens as a reply to the next", async ({
  page,
}) => {
  await openMailPane(page, {
    answer: async (route, pathname) =>
      await answerJson(
        route,
        pathname.endsWith("/ai/draft-email")
          ? { draft: "We accept the cap.", ranOn: { target: "cloud" } }
          : MATTERS,
      ),
  });
  const place = page.getByRole("button", { name: "Insert into reply" });
  await page.getByRole("button", { name: "Draft reply" }).click();
  await expect(place).toBeVisible();

  await selectMessage(page, LUNCH.id, "unheard");
  await place.click();
  await expect(page.getByText(LUNCH.subject)).toBeVisible();
  await expect(page.locator("html[data-replied-to]")).toHaveCount(0);

  await selectMessage(page, CONTRACT.id, "heard");
  await expect(page.getByText(/so nothing was done/u)).toHaveCount(0);
  await page.getByRole("button", { name: "Draft reply" }).click();
  await place.click();
  await expect(
    page.locator(`html[data-replied-to="${CONTRACT.id}"]`),
  ).toHaveCount(1);
});

test("a press with nothing selected in Outlook acts on no email", async ({
  page,
}) => {
  const writes = await openMailPane(page);
  for (const name of ["File email", "Summarize"]) {
    await selectMessage(page, CONTRACT.id, "heard");
    const button = page.getByRole("button", { exact: true, name });
    await expect(button).toBeVisible();
    await selectMessage(page, null, "unheard");
    await button.click();
    await expect(
      page.getByText("No Outlook message is selected"),
    ).toBeVisible();
    await expect(page.getByText(CONTRACT.subject)).toHaveCount(0);
  }
  expect(writes).toEqual([]);
});

const answerWithDraft = async (route: Route, pathname: string) =>
  await answerJson(
    route,
    pathname.endsWith("/ai/draft-email")
      ? { draft: "We accept the cap.", ranOn: { target: "cloud" } }
      : MATTERS,
  );

test("text for one new draft never lands in another", async ({ page }) => {
  await openMailPane(page, {
    answer: answerWithDraft,
    messages: [DRAFT, OTHER_DRAFT],
  });
  await page.getByRole("button", { name: "Draft reply" }).click();
  const place = page.getByRole("button", { name: "Insert into draft" });
  await expect(place).toBeVisible();

  await selectMessage(page, OTHER_DRAFT.id, "unheard");
  await place.click();
  await expect(page.getByText(/draft had changed/u)).toBeVisible();
  await expect(page.getByText(OTHER_DRAFT.subject)).toBeVisible();
  await expect(page.locator("html[data-inserted-into]")).toHaveCount(0);

  // Outlook's report of the switch takes the former draft's text away.
  await selectMessage(page, OTHER_DRAFT.id, "heard");
  await expect(place).toHaveCount(0);
  await expect(page.getByText(/draft had changed/u)).toHaveCount(0);
});

test("a new draft is not filed to the matter of another", async ({ page }) => {
  const writes = await openMailPane(page, { messages: [DRAFT, OTHER_DRAFT] });
  const file = page.getByRole("button", { exact: true, name: "File email" });
  await expect(file).toBeVisible();
  await selectMessage(page, OTHER_DRAFT.id, "unheard");
  await file.click();
  await expect(page.getByText(/draft had changed/u)).toBeVisible();
  await expect(page.getByText(OTHER_DRAFT.subject)).toBeVisible();
  // The suggestion was the former draft's.
  await expect(file).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("an author who edited the draft presses once more", async ({ page }) => {
  const writes = await openMailPane(page, {
    answer: answerWithDraft,
    // The same draft before and after its subject was changed.
    messages: [DRAFT, { ...DRAFT, id: "draft-1-edited", subject: "Our reply" }],
  });
  const box = page.getByRole("textbox", { name: "Ask about this email" });
  const instruction = "Accept the cap";
  await box.fill(instruction);
  await selectMessage(page, "draft-1-edited", "unheard");
  const draft = page.getByRole("button", { name: "Draft reply" });
  await draft.click();
  await expect(page.getByText(/draft had changed/u)).toBeVisible();
  await expect(page.getByText("Our reply")).toBeVisible();
  await expect(box).toHaveValue(instruction);
  expect(writes).toEqual([]);

  await draft.click();
  await expect(
    page.getByRole("button", { name: "Insert into draft" }),
  ).toBeVisible();
  await expect(page.getByText(/draft had changed/u)).toHaveCount(0);
  await expect(box).toHaveValue("");
});

test("Refresh reads the matters again, and a late older answer changes nothing", async ({
  page,
}) => {
  const olderAnswer = Promise.withResolvers<undefined>();
  const newMatter = { ...MATTERS.workspaces[0], name: "Opened just now" };
  let reads = 0;
  await openMailPane(page, {
    answer: async (route) => {
      reads += 1;
      if (reads === 1) {
        await olderAnswer.promise;
        await answerJson(route, { workspaces: [] });
        return;
      }
      await answerJson(route, { workspaces: [newMatter] });
    },
  });
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Refresh" }).click();
  await expect(page.getByText(newMatter.name)).toBeVisible();

  olderAnswer.resolve(undefined);
  // The page itself has both answers, the older one last.
  await page.waitForFunction(
    () =>
      performance
        .getEntriesByType("resource")
        .filter(({ name }) => name.endsWith("/workspaces")).length === 2,
  );
  await expect(page.getByText(newMatter.name)).toBeVisible();
  await expect(page.getByText(/no active matters/u)).toHaveCount(0);
});

test("a failure without a reason shows only what failed", async ({ page }) => {
  await openMailPane(page, {
    answer: async (route) => await answerJson(route, { code: "refused" }, 400),
  });
  await expect(page.getByText("Could not load matters")).toBeVisible();
  await expect(page.getByText("API request failed")).toHaveCount(0);
});

const WRITING_BUTTONS = ["File email", "Insert into draft"] as const;

/** The pane on a draft that already has a text to insert. */
const openWithText = async (page: Page, messages: OpenOptions["messages"]) => {
  const writes = await openMailPane(page, {
    answer: answerWithDraft,
    ...(messages === undefined ? {} : { messages }),
  });
  await page.getByRole("button", { name: "Draft reply" }).click();
  await expect(
    page.getByRole("button", { name: "Insert into draft" }),
  ).toBeVisible();
  writes.length = 0;
  return writes;
};

for (const name of WRITING_BUTTONS) {
  test(`${name} stays with the draft that was compared`, async ({ page }) => {
    const writes = await openWithText(page, [DRAFT, TWIN_DRAFT]);
    // Outlook moves on, unheard, while the draft is being compared.
    await setReads(page, "hold");
    await page.getByRole("button", { exact: true, name }).click();
    await selectMessage(page, TWIN_DRAFT.id, "unheard");
    await setReads(page, "answer");
    await releaseReads(page);
    await expect(page.getByText(/so nothing was done/u)).toBeVisible();
    await expect(page.locator("html[data-inserted-into]")).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}

test("a press on the former email leaves the next one alone", async ({
  page,
}) => {
  const writes = await openMailPane(page, { messages: [DRAFT, OTHER_DRAFT] });
  await setReads(page, "hold");
  await page.getByRole("button", { name: "Draft reply" }).click();
  await setReads(page, "answer");
  await selectMessage(page, OTHER_DRAFT.id, "heard");
  await expect(page.getByText(OTHER_DRAFT.subject)).toBeVisible();
  const box = page.getByRole("textbox", { name: "Ask about this email" });
  await box.fill("Who is coming?");

  await releaseReads(page);
  await expect(box).toHaveValue("Who is coming?");
  // The next press still has the question, so the held one took nothing.
  await page.getByRole("button", { name: "Draft reply" }).click();
  await expect(
    page.locator("article").getByText("Who is coming?"),
  ).toBeVisible();
  await expect(page.getByText(/so nothing was done/u)).toHaveCount(0);
  expect(writes).toHaveLength(1);
});

test("a read that fails keeps the pane as it was", async ({ page }) => {
  const writes = await openMailPane(page, { messages: [DRAFT] });
  const box = page.getByRole("textbox", { name: "Ask about this email" });
  await box.fill("Accept the cap");
  await setReads(page, "fail");
  await page.getByRole("button", { name: "Draft reply" }).click();
  await expect(page.getByText(SILENT)).toBeVisible();
  await expect(page.getByText(DRAFT.subject)).toBeVisible();
  await expect(box).toHaveValue("Accept the cap");
  expect(writes).toEqual([]);
});

for (const name of ["Ask", "Summarize", "Draft reply"] as const) {
  test(`two presses on ${name} send one request`, async ({ page }) => {
    const answer = Promise.withResolvers<undefined>();
    const writes = await openMailPane(page, {
      answer: async (route, pathname) => {
        if (!pathname.includes("/ai/")) {
          await answerJson(route, MATTERS);
          return;
        }
        await answer.promise;
        await answerJson(route, {
          answer: "Done.",
          draft: "Done.",
          ranOn: { target: "cloud" },
          sources: [],
          summary: "Done.",
        });
      },
      messages: [{ ...DRAFT, body: "We could accept the cap." }],
    });
    const box = page.getByRole("textbox", { name: "Ask about this email" });
    const button = page.getByRole("button", { exact: true, name });
    if (name === "Ask") {
      await box.fill("Who signs?");
    }
    await button.click();
    await expect.poll(() => writes.length).toBe(1);

    // The second press is compared only after the first was answered.
    if (name === "Ask") {
      await box.fill("Who signs?");
    }
    await setReads(page, "hold");
    await button.click();
    answer.resolve(undefined);
    await expect(page.locator("article").getByText("Done.")).toBeVisible();
    await setReads(page, "answer");
    await releaseReads(page);
    await expect(page.locator("article")).toHaveCount(1);
    await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
    expect(writes).toHaveLength(1);
  });
}

for (const name of WRITING_BUTTONS) {
  test(`${name} is free again when Outlook does not answer`, async ({
    page,
  }) => {
    await page.clock.install();
    const writes = await openWithText(page, [DRAFT]);
    const button = page.getByRole("button", { exact: true, name });
    await setReads(page, "hold");
    await button.click();
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await page.clock.fastForward(PAST_THE_LIMIT_MS);
    await expect(page.getByText(SILENT)).toBeVisible();
    await expect(button).not.toHaveAttribute("aria-disabled", "true");
    expect(writes).toEqual([]);

    // Neither the pane nor its text is lost.
    await setReads(page, "answer");
    await page.getByRole("button", { name: "Insert into draft" }).click();
    await expect(page.locator("html[data-inserted-into]")).toHaveCount(1);
    await expect(page.getByText(SILENT)).toHaveCount(0);
  });
}
