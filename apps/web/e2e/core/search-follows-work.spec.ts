import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiWrite } from "../helpers/api";
import { editContactRow } from "../helpers/contact-page";
import { openGlobalSearch, searchTitles } from "../helpers/global-search";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const OLD_WORD = "Peregrine";
const NEW_WORD = "Saker";
// The registered name stays; the display name is what colleagues search for.
const REGISTERED_NAME = "Highmoor Trading";
const CLIENT = `${OLD_WORD} Holdings`;
const MATTER = `${OLD_WORD} merger`;
const TASK = `Send the ${OLD_WORD} term sheet`;
const RENAMED_CLIENT = `${NEW_WORD} Holdings`;
const RENAMED_MATTER = `${NEW_WORD} merger`;
const RENAMED_TASK = `Send the ${NEW_WORD} term sheet`;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
// Search reads its own copy of names. A job repairs it every minute when the
// write itself did not.
const searchable = { timeout: 90_000 };

const savedWrite = async (page: Page, method: string, path: string) =>
  await page.waitForResponse(
    (response) =>
      response.request().method() === method &&
      new URL(response.url()).pathname.replace(/\/$/u, "") === path,
    ready,
  );

test(
  "search finds a client, its matter and its task by their present names, and only for those who may open them",
  { tag: CORE_WORKFLOW.searchFollowsWork },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    // timeout: a name whose write did not repair the index waits for the job
    // that runs every minute, and the names change twice.
    test.setTimeout(300_000);
    // The colleague finds this one by the same word, so an empty answer about
    // the others is about access and not about a search that finds nothing.
    const shared = await createTestWorkspace(request, `${OLD_WORD} archive`, {
      memberUserIds: [member.userId],
    });

    await page.goto("/contacts", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "New contact", exact: true })
      .click(ready);
    const contactDialog = page.getByRole("dialog", { name: "New contact" });
    await contactDialog
      .getByRole("button", { name: "Organization", exact: true })
      .click(ready);
    await contactDialog
      .getByRole("textbox", { name: "Organization name", exact: true })
      .fill(REGISTERED_NAME);
    await contactDialog
      .getByRole("textbox", { name: "Display name", exact: true })
      .fill(CLIENT);
    const [contactSaved] = await Promise.all([
      savedWrite(page, "PUT", "/v1/contacts"),
      contactDialog
        .getByRole("button", { name: "Save", exact: true })
        .click(ready),
    ]);
    expect(contactSaved.ok()).toBe(true);
    const contacts = async () =>
      (await apiGet<ApiOk<"v1/contacts", "get">>(request, "/contacts")).items;
    const { id: contactId } =
      (await contacts()).find(({ displayName }) => displayName === CLIENT) ??
      panic("The contact was not saved");

    // The list keeps the contact after a reload and leads to its page.
    await page.reload({ waitUntil: "commit" });
    await page
      .getByRole("main")
      .getByRole("link", { name: CLIENT })
      .first()
      .click(ready);
    await expect(page).toHaveURL(
      new RegExp(`/contacts/${contactId}/?$`, "u"),
      ready,
    );
    await page
      .getByRole("button", { name: "New matter", exact: true })
      .click(ready);
    const matterDialog = page.getByRole("dialog", { name: "New matter" });
    await matterDialog
      .getByRole("textbox", { name: "Matter name", exact: true })
      .fill(MATTER);
    const [matterSaved] = await Promise.all([
      savedWrite(page, "PUT", "/v1/workspaces"),
      matterDialog
        .getByRole("button", { name: "Create new matter", exact: true })
        .click(ready),
    ]);
    expect(matterSaved.ok()).toBe(true);
    await page.waitForURL("**/workspaces/**", ready);
    const matterId =
      /\/workspaces\/([^/?#]+)/u.exec(page.url())?.at(1) ??
      panic("The address names no matter");
    const task = await apiWrite(request, {
      method: "put",
      path: "v1/tasks/:workspaceId",
      params: { workspaceId: matterId },
      body: { name: TASK },
    });

    const owned = [CLIENT, MATTER, TASK];
    const renamed = [RENAMED_CLIENT, RENAMED_MATTER, RENAMED_TASK];
    await expect
      .poll(async () => await searchTitles(request, OLD_WORD), {
        ...searchable,
        message: "the new client, matter and task are found",
      })
      .toEqual([...owned, shared.name].toSorted());

    const options = (from: Page) =>
      from.getByRole("dialog").getByRole("option");
    const searchOnScreen = async (from: Page, word: string) => {
      await from.goto("/workspaces", { waitUntil: "commit" });
      const input = await openGlobalSearch(from);
      await input.fill(word);
    };
    const expectFound = async (from: Page, names: readonly string[]) => {
      for (const name of names) {
        await expect(
          options(from).filter({ hasText: name }).first(),
        ).toBeVisible(ready);
      }
    };
    await searchOnScreen(page, OLD_WORD);
    await expectFound(page, [...owned, shared.name]);

    const colleague = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const theirs = colleague.page;
    try {
      const expectOnlyShared = async (hidden: readonly string[]) => {
        await expect
          .poll(async () => await searchTitles(member.api, OLD_WORD), {
            ...searchable,
            message: "the colleague finds only the matter they may open",
          })
          .toEqual([shared.name]);
        await searchOnScreen(theirs, OLD_WORD);
        await expectFound(theirs, [shared.name]);
        for (const name of hidden) {
          await expect(options(theirs).filter({ hasText: name })).toHaveCount(
            0,
          );
        }
      };
      await expectOnlyShared(owned);

      // Each gets a new name where a person changes it.
      await page.goto(`/contacts/${contactId}`, { waitUntil: "commit" });
      await editContactRow({
        page,
        label: "Display name",
        value: RENAMED_CLIENT,
        contactId,
      });

      await page.goto(`/workspaces/${matterId}`, { waitUntil: "commit" });
      await page.getByRole("button", { name: "Matter info" }).click(ready);
      const matterName = page.getByRole("textbox", {
        name: "Name",
        exact: true,
      });
      await expect(matterName).toHaveValue(MATTER, ready);
      await matterName.fill(RENAMED_MATTER);
      const [matterRenamed] = await Promise.all([
        savedWrite(page, "POST", `/v1/workspaces/${matterId}`),
        matterName.press("Enter"),
      ]);
      expect(matterRenamed.ok()).toBe(true);

      await page.goto(`/workspaces/${matterId}`, { waitUntil: "commit" });
      await page
        .locator("section")
        .filter({
          has: page.getByRole("heading", {
            name: "Upcoming agenda",
            exact: true,
          }),
        })
        .getByRole("button", { name: TASK, exact: true })
        .click(ready);
      const pane = page.locator('[data-slot="inspector-dock-pane"]');
      await pane
        .locator('[data-slot="inspector-title"]')
        .getByRole("button", { name: TASK })
        .click(ready);
      const taskName = pane.locator('[data-slot="inline-rename-input"]');
      await expect(taskName).toHaveValue(TASK, ready);
      await taskName.fill(RENAMED_TASK);
      const [taskRenamed] = await Promise.all([
        savedWrite(page, "PATCH", `/v1/tasks/${matterId}`),
        taskName.press("Enter"),
      ]);
      expect(taskRenamed.ok()).toBe(true);
      expect(
        (
          await apiGet<ApiOk<"v1/tasks/:workspaceId/:taskId", "get">>(
            request,
            `/tasks/${matterId}/${task.entityId}`,
          )
        ).name,
      ).toBe(RENAMED_TASK);

      await expect
        .poll(async () => await searchTitles(request, NEW_WORD), {
          ...searchable,
          message: "all three are found by their new names",
        })
        .toEqual(renamed.toSorted());
      await expect
        .poll(async () => await searchTitles(request, OLD_WORD), {
          ...searchable,
          message: "none is found by its old name",
        })
        .toEqual([shared.name]);
      await searchOnScreen(page, NEW_WORD);
      await expectFound(page, renamed);
      expect(await searchTitles(member.api, NEW_WORD)).toEqual([]);
      await expectOnlyShared([...owned, ...renamed]);

      // The matter goes with its task; its client is then on no matter.
      await page.goto(`/workspaces/${matterId}`, { waitUntil: "commit" });
      await page.getByRole("button", { name: "Matter info" }).click(ready);
      await page
        .getByRole("button", { name: "Delete matter", exact: true })
        .click(ready);
      const deleteMatter = page.getByRole("alertdialog");
      await deleteMatter
        .getByRole("textbox", { name: "Type the name to confirm", exact: true })
        .fill(RENAMED_MATTER);
      await deleteMatter
        .getByRole("button", { name: "Delete", exact: true })
        .click(ready);
      await page.waitForURL(/\/workspaces\/?$/u, ready);
      await expect
        .poll(async () => await searchTitles(request, NEW_WORD), {
          ...searchable,
          message: "a deleted matter and its task are no longer found",
        })
        .toEqual([]);

      await page.goto(`/contacts/${contactId}`, { waitUntil: "commit" });
      await page
        .getByRole("button", { name: "Delete contact", exact: true })
        .click(ready);
      const deleteContact = page.getByRole("alertdialog", {
        name: "Delete contact",
      });
      await deleteContact
        .getByRole("textbox", { name: "Type the name to confirm", exact: true })
        .fill(RENAMED_CLIENT);
      await deleteContact
        .getByRole("button", { name: "Delete", exact: true })
        .click(ready);
      await expect(page).toHaveURL(/\/contacts\/?$/u, ready);
      expect((await contacts()).map(({ id }) => id)).not.toContain(contactId);
      expectRefused({
        call: "the deleted contact",
        answer: await apiAnswer(request, {
          method: "GET",
          path: `/contacts/${contactId}`,
        }),
        status: 404,
      });
      await page.reload({ waitUntil: "commit" });
      await expect(
        page.getByText("Create your first contact", { exact: true }),
        "the only contact is gone after a reload",
      ).toBeVisible(ready);

      // The next search on the page shows what is left.
      await searchOnScreen(page, OLD_WORD);
      await expectFound(page, [shared.name]);
      for (const name of [...owned, ...renamed]) {
        await expect(options(page).filter({ hasText: name })).toHaveCount(0);
      }
      await expectOnlyShared([...owned, ...renamed]);
    } finally {
      await colleague.close();
    }
  },
);
