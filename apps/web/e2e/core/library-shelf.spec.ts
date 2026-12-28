import * as v from "valibot";

import { apiGet, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, type ApiCall } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

type Edition = ApiOk<"v1/library/editions/:editionId", "get">;

const TITLE = "Farm Tenancy in Practice";
const OTHER_TITLE = "Handbook of Water Rights";
const EDITION_LABEL = "2nd edition";
const PUBLISHER = "Meadowgate Press";
const COLLECTION = "Tenancy";
const SENTENCE =
  "The tenant returns the fields in the state in which they were let.";
const BOOK = [`# ${TITLE}`, "", "## Returning the land", "", SENTENCE].join(
  "\n",
);

const uploadedEdition = v.object({ edition: v.object({ id: v.string() }) });

test(
  "a book is entered by hand, gets its file and its place in a collection, is corrected and read again",
  { tag: CORE_WORKFLOW.libraryShelf },
  async ({ ownOrganization, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const readingReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    const openLibrary = async () => {
      await page.goto("/knowledge/library", { waitUntil: "commit" });
    };
    const books = page.getByRole("list", { name: "Books", exact: true });
    const row = (title: string) =>
      books.getByRole("listitem").filter({ hasText: title });
    const chooseAction = async (action: string) => {
      await row(TITLE)
        .getByRole("button", { name: "Actions", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", { name: action, exact: true })
        .click(ready);
    };
    /** Does something on the page and waits until its write was accepted. */
    const saved = async (
      { method, path }: { method: string; path: RegExp },
      act: () => Promise<void>,
    ) => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (answer) =>
            answer.request().method() === method &&
            path.test(new URL(answer.url()).pathname.replace(/\/$/u, "")),
          ready,
        ),
        act(),
      ]);
      expect(response.ok(), `${method} ${path.source}`).toBe(true);
      return response;
    };

    // 1. The empty library gets its first book by hand, then the book's file.
    await openLibrary();
    await page
      .getByRole("button", { name: "Add manually", exact: true })
      .click(ready);
    const entry = page.getByRole("dialog", { name: "Add work", exact: true });
    await entry
      .getByRole("textbox", { name: "Title", exact: true })
      .fill(TITLE, ready);
    await saved(
      { method: "PUT", path: /^\/v1\/library\/works$/u },
      async () =>
        await entry
          .getByRole("button", { name: "Save", exact: true })
          .click(ready),
    );
    await apiWrite(request, {
      method: "put",
      path: "v1/library/works",
      body: { title: OTHER_TITLE },
    });
    // The owner comes back later: both books are listed.
    await page.reload({ waitUntil: "commit" });
    await expect(row(TITLE)).toBeVisible(ready);
    await expect(row(OTHER_TITLE)).toBeVisible(ready);

    await chooseAction("Upload new edition");
    const upload = page.getByRole("dialog", {
      name: "Upload edition",
      exact: true,
    });
    await upload
      .getByRole("textbox", { name: "Edition label", exact: true })
      .fill(EDITION_LABEL, ready);
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", ready),
      upload.getByRole("button", { name: /Choose file/u }).click(ready),
    ]);
    await chooser.setFiles({
      name: "farm-tenancy.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(BOOK, "utf-8"),
    });
    const uploaded = await saved(
      { method: "POST", path: /^\/v1\/library\/works\/[^/]+\/editions$/u },
      async () =>
        await upload
          .getByRole("button", { name: "Upload edition", exact: true })
          .click(ready),
    );
    const editionId = v.parse(uploadedEdition, await uploaded.json()).edition
      .id;
    const readEdition = async () =>
      await apiGet<Edition>(request, `/library/editions/${editionId}`);
    await expect
      .poll(async () => (await readEdition()).revision?.parseStatus, {
        ...readingReady,
        message: "the uploaded file is read into the book",
      })
      .toBe("ready");

    // 2. A new collection holds this book and not the other one.
    await openLibrary();
    const rail = page.getByRole("complementary", {
      name: "Collections",
      exact: true,
    });
    const collection = rail.getByRole("button", {
      name: COLLECTION,
      exact: true,
    });
    await rail
      .getByRole("button", { name: "New collection", exact: true })
      .first()
      .click(ready);
    const naming = page.getByRole("dialog", {
      name: "New collection",
      exact: true,
    });
    await naming
      .getByRole("textbox", { name: "Collection name", exact: true })
      .fill(COLLECTION, ready);
    await saved(
      { method: "POST", path: /^\/v1\/library\/collections$/u },
      async () =>
        await naming
          .getByRole("button", { name: "Save", exact: true })
          .click(ready),
    );
    await expect(naming).toHaveCount(0, ready);
    await saved(
      { method: "PUT", path: /^\/v1\/library\/works\/[^/]+\/collections$/u },
      async () => await chooseAction(COLLECTION),
    );
    await page.reload({ waitUntil: "commit" });
    await expect(row(OTHER_TITLE)).toBeVisible(ready);
    await collection.click(ready);
    await expect(row(OTHER_TITLE)).toHaveCount(0, ready);
    await expect(
      row(TITLE),
      "the collection holds the book put into it",
    ).toBeVisible(ready);

    // 3. A detail is added, and the file is read again.
    await chooseAction("Book details");
    await page
      .getByRole("button", { name: "Edit book details", exact: true })
      .click(ready);
    const details = page.getByRole("dialog", {
      name: "Edit book details",
      exact: true,
    });
    await details
      .getByRole("textbox", { name: "Publisher", exact: true })
      .fill(PUBLISHER, ready);
    await saved(
      { method: "PATCH", path: /^\/v1\/library\/editions\/[^/]+$/u },
      async () =>
        await details
          .getByRole("button", { name: "Save", exact: true })
          .click(ready),
    );
    await expect(details).toHaveCount(0, ready);
    const firstReading = (await readEdition()).revision?.id;
    await saved(
      {
        method: "POST",
        path: /^\/v1\/library\/editions\/[^/]+\/readings$/u,
      },
      async () => await chooseAction("Read the file again"),
    );
    await expect(
      page.getByText("The book has been read again", { exact: true }),
      "the second reading of the file takes the first one's place",
    ).toBeVisible(ready);
    const { edition, revision, sections, work } = await readEdition();
    expect(revision?.parseStatus).toBe("ready");
    expect(revision?.id).not.toBe(firstReading);
    expect(sections.length).toBeGreaterThan(0);

    // An intern reads the library and changes nothing in it.
    const intern = await ownOrganization.addMember("intern", "intern");
    const readLibrary = async (api: typeof request) => {
      const shelf = await apiGet<ApiOk<"v1/library/works", "get">>(
        api,
        "/library/works",
      );
      const collections = await apiGet<ApiOk<"v1/library/collections", "get">>(
        api,
        "/library/collections",
      );
      return {
        books: shelf.items.map(({ title }) => title).toSorted(),
        collections: collections.items.map(({ name }) => name),
        reading: (await apiGet<Edition>(api, `/library/editions/${editionId}`))
          .revision?.id,
      };
    };
    const library = {
      books: [TITLE, OTHER_TITLE],
      collections: [COLLECTION],
      reading: revision?.id,
    };
    expect(await readLibrary(intern)).toEqual(library);
    const attempts: (ApiCall & { call: string })[] = [
      {
        call: "an intern's new book",
        method: "PUT",
        path: "/library/works",
        data: { title: "Hedges and Boundaries" },
      },
      {
        call: "an intern's new collection",
        method: "POST",
        path: "/library/collections",
        data: { name: "Boundaries" },
      },
      {
        call: "an intern's second reading",
        method: "POST",
        path: `/library/editions/${editionId}/readings`,
      },
    ];
    for (const { call, ...attempt } of attempts) {
      expectRefused({
        call,
        answer: await apiAnswer(intern, attempt),
        status: 403,
      });
    }
    expect(
      await readLibrary(request),
      "the library is as it was before the intern tried",
    ).toEqual(library);

    // The reader shows the text and the detail that no file stated.
    await page.goto(`/knowledge/library/${work.id}/${edition.id}`, {
      waitUntil: "commit",
    });
    // It opens at the title; the sentence is in the section after it.
    await page
      .getByRole("article")
      .getByRole("button", { name: "Returning the land", exact: true })
      .click(ready);
    await expect(page.getByText(SENTENCE).first()).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Book details", exact: true })
      .click(ready);
    await page.getByRole("button", { name: "Book", exact: true }).click(ready);
    await expect(
      page.getByRole("listitem").filter({ hasText: "Publisher" }),
      "the reader names the publisher the owner entered",
    ).toContainText(PUBLISHER, ready);

    // 4. Deleting the collection leaves its book in the library.
    await openLibrary();
    await rail
      .getByRole("listitem")
      .filter({ hasText: COLLECTION })
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Delete", exact: true })
      .click(ready);
    await saved(
      { method: "DELETE", path: /^\/v1\/library\/collections\/[^/]+$/u },
      async () =>
        await page
          .getByRole("alertdialog", { name: "Delete collection", exact: true })
          .getByRole("button", { name: "Delete", exact: true })
          .click(ready),
    );
    // The open page read the list again; only the reload reads it from here on.
    await expect(
      collection,
      "a deleted collection leaves the open page",
    ).toHaveCount(0, ready);
    const [listed] = await Promise.all([
      page.waitForResponse(
        (answer) =>
          answer.request().method() === "GET" &&
          new URL(answer.url()).pathname === "/v1/library/collections",
        ready,
      ),
      page.reload({ waitUntil: "commit" }),
    ]);
    expect(listed.ok(), "the reloaded page read the collections").toBe(true);
    await listed.finished();
    await expect(row(TITLE)).toBeVisible(ready);
    await expect(
      rail.getByText(
        "Group books by practice area or topic. One book can belong to multiple collections.",
        { exact: true },
      ),
    ).toBeVisible(ready);
    await expect(collection).toHaveCount(0);
    expect(
      await readLibrary(request),
      "the collection is gone and both books stay",
    ).toEqual({ ...library, collections: [] });
  },
);
