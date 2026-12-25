import { panic } from "better-result";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const STARTER = "Data Processing Agreement";

test(
  "a playbook picked from the public catalogue waits through the sign-in and is added once",
  { tag: CORE_WORKFLOW.playbookCatalogue },
  async ({ ownOrganization, page, request }) => {
    const readPlaybooks = async () =>
      (await apiGet<ApiOk<"v1/playbooks", "get">>(request, "/playbooks")).items;

    // The person has an account and is not signed in to this browser.
    await page.context().clearCookies();
    const session = await page.request.get(
      `${E2E_API_ORIGIN}/api/auth/get-session`,
    );
    expect(session.ok()).toBe(true);
    expect(await session.json()).toBeNull();

    const starter = page.getByRole("button").filter({ hasText: STARTER });
    const pick = async () => {
      // A press does nothing until the page has read who is there, and
      // neither does its sidebar.
      await expect(
        page.getByRole("button", { name: "Search", exact: true }).first(),
      ).toBeEnabled(ready);
      await starter.click(ready);
    };
    const confirmation = page.getByRole("dialog", {
      name: new RegExp(`^Use ${STARTER} in `, "u"),
    });
    const confirm = async () =>
      await confirmation
        .getByRole("button", { name: "Confirm", exact: true })
        .click(ready);

    await page.goto("/knowledge/playbooks/catalogue", { waitUntil: "commit" });
    await pick();
    await expect(
      page.getByRole("dialog", { name: "Sign in", exact: true }),
    ).toBeVisible(ready);
    await requestCode(page, ownOrganization.email);
    await enterMailedCode(page, ownOrganization.email);
    await expect(
      confirmation,
      "the picked playbook waits after the sign-in",
    ).toBeVisible(ready);
    expect(await readPlaybooks(), "nothing is added unasked").toEqual([]);
    await page.reload({ waitUntil: "commit" });
    await expect(confirmation).toBeVisible(ready);

    // The API adds the playbook, and its reply gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") === "/v1/playbooks/from-starter",
      async (route) => {
        if (replyLost || route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const reply = await route.fetch(ready);
        expect(reply.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await confirm();
    await expect(
      page.getByRole("heading", { name: /^Network error\./u }),
    ).toBeVisible(ready);

    // The same catalogue serves the person who is signed in now.
    await page.goto("/knowledge/playbooks/catalogue", { waitUntil: "commit" });
    await pick();
    await confirm();
    const name = page.getByRole("textbox", { name: "Name", exact: true });
    await expect(name).toHaveValue(STARTER, ready);

    const [added, ...others] = await readPlaybooks();
    expect(others, "picking the playbook again opens the same one").toEqual([]);
    const { id } = added ?? panic("The playbook is not saved");
    expect(new URL(page.url()).searchParams.get("playbook")).toBe(id);
    const readAdded = async () =>
      await apiGet<ApiOk<"v1/playbooks/:playbookId", "get">>(
        request,
        `/playbooks/${id}`,
      );
    const saved = await readAdded();
    const { items: published } = await apiGet<
      ApiOk<"v1/public/knowledge/playbook-starters", "get">
    >(request, "/public/knowledge/playbook-starters");
    expect(
      {
        name: saved.name,
        positions: saved.positions.items.length,
        status: saved.status,
      },
      "the library holds what the catalogue offers",
    ).toEqual({
      name: STARTER,
      positions: published.find((playbook) => playbook.name === STARTER)
        ?.positionCount,
      status: "draft",
    });

    await page.reload({ waitUntil: "commit" });
    await expect(name).toHaveValue(STARTER, ready);
    expect(await readAdded()).toEqual(saved);
    await page.goto("/knowledge/playbooks", { waitUntil: "commit" });
    await expect(
      page.getByRole("button", { name: STARTER, exact: true }),
      "the library lists the playbook",
    ).toBeVisible(ready);
    expect((await readPlaybooks()).map((playbook) => playbook.id)).toEqual([
      id,
    ]);
  },
);
