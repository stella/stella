import type { APIRequestContext, Page } from "@playwright/test";

import { apiGet, apiPost, apiPut } from "../helpers/api";
import { endSession } from "../helpers/end-session";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { expect } from "../helpers/test";
import { test } from "../helpers/two-organizations-test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const NOTE = "Call after the filing deadline";

type StoredContact = { notes: string | null; updatedAt: string };

const connection = async (page: Page, state: "offline" | "online") =>
  await page.evaluate((type) => {
    globalThis.dispatchEvent(new Event(type));
  }, state);

/** Writes a note and leaves its field while the page has no connection. */
const leaveNoteOffline = async (page: Page, id: string) => {
  await page.goto(`/contacts/${id}`, { waitUntil: "commit" });
  await page.getByRole("button", { name: "Add a note" }).click(ready);
  const field = page.getByRole("textbox", { name: "Notes" });
  await field.fill(NOTE);
  await connection(page, "offline");
  await field.blur();
  await expect(field).toBeDisabled(ready);
};

/** The server's answer to the note once the connection is back. */
const answerOnceOnline = async (page: Page, id: string) => {
  const [answer] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.replace(/\/$/u, "") ===
          `/v1/contacts/${id}`,
      ready,
    ),
    connection(page, "online"),
  ]);
  return answer.status();
};

const becomes = async (page: Page, api: APIRequestContext) => {
  const { cookies } = await api.storageState();
  await page.context().clearCookies();
  await page.context().addCookies(cookies);
};

test("a note that waited for the connection is stored for its author alone", async ({
  browserErrors,
  colleague,
  organizations: { first, second, outside },
  page,
}) => {
  browserErrors.expectCaptured(/status of 412 \(Precondition Failed\)/u);
  browserErrors.expectCaptured(/status of 401 \(Unauthorized\)/u);
  browserErrors.expectCaptured(/status of 409 \(Conflict\)/u);
  browserErrors.expectCaptured(/\[action-failure\] mutation/u);
  if (EXPECTS_DEV_RUNTIME) {
    browserErrors.expectCaptured(/Error: Action failed/u);
    browserErrors.expectCaptured(
      /Another organization is now open in this browser/u,
    );
    browserErrors.expectCaptured(/Please sign in again\./u);
  }
  const author = await page.context().cookies();
  const create = async (lastName: string) => {
    const { id } = await apiPut<{ id: string }>(
      await outside(first),
      "/contacts",
      {
        type: "person",
        firstName: "Marta",
        lastName,
        displayName: `Marta ${lastName}`,
      },
    );
    return id;
  };
  // The page can hold the session of `outside`, and reading there would open
  // the first organization for the page as well.
  const stored = async (id: string) =>
    await apiGet<StoredContact>(colleague.api, `/contacts/${id}`);
  const leaveAsAuthor = async (lastName: string) => {
    // Before `create` changes the organization of the session it may hold.
    await endSession(page);
    const id = await create(lastName);
    await page.context().addCookies(author);
    await leaveNoteOffline(page, id);
    return id;
  };

  await test.step("nobody else came", async () => {
    const id = await leaveAsAuthor("Unchanged");
    expect((await stored(id)).notes).toBeNull();
    expect(await answerOnceOnline(page, id)).toBe(200);
    expect((await stored(id)).notes).toBe(NOTE);
  });

  const textStays = async () => {
    const field = page.getByRole("textbox", { name: "Notes" });
    await expect(field).toBeEnabled(ready);
    await expect(field).toHaveValue(NOTE, ready);
  };
  const others = [
    {
      name: "a colleague signed in",
      status: 412,
      change: async () => await becomes(page, colleague.api),
      // The page starts afresh and shows the colleague nothing of it.
      after: async () => {
        await expect(
          page.getByRole("button", { name: "Add a note" }),
        ).toBeVisible(ready);
        await expect(page.getByText(NOTE)).toHaveCount(0);
      },
    },
    {
      name: "the other organization was opened",
      status: 412,
      change: async () => await becomes(page, await outside(second)),
      after: textStays,
    },
    {
      name: "the author signed out",
      status: 401,
      change: async () => await page.context().clearCookies(),
      after: textStays,
    },
  ];
  for (const { after, name, status, change } of others) {
    await test.step(name, async () => {
      const id = await leaveAsAuthor("Refused");
      await change();
      expect(await answerOnceOnline(page, id)).toBe(status);
      expect((await stored(id)).notes).toBeNull();
      await after();
    });
  }

  await test.step("a colleague wrote another note meanwhile", async () => {
    const id = await leaveAsAuthor("Changed");
    const { updatedAt } = await stored(id);
    await apiPost(colleague.api, `/contacts/${id}`, {
      notes: "The colleague's note",
      expectedUpdatedAt: updatedAt,
    });
    await connection(page, "online");
    await expect(page.getByText("The colleague's note").first()).toBeVisible(
      ready,
    );
    await textStays();
    expect((await stored(id)).notes).toBe("The colleague's note");
  });
});
