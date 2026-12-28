import { readFile } from "node:fs/promises";

import { DATA_BOX_MESSAGE_MIME_TYPE } from "@stll/api-contract/data-box";

import { apiGet, apiPost, apiUploadDocx } from "../helpers/api";
import { runApiScript } from "../helpers/api-script";
import { readFiledMail } from "../helpers/filed-mail";
import { loseFirstReply } from "../helpers/lost-reply";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
// Text is read every two minutes. The journey makes that reading due at once;
// the running API takes it within a minute and then files the message.
const READ_TEXT_JOB = "documentProcessing.dispatchNativeExtraction.twoMinute";
const SCRIPT_TIMEOUT_MS = 30_000;
const filed = { timeout: 150_000 };
const TEST_TIMEOUT_MS = 240_000;

const SETTINGS = "/settings/organization/general";
const DATA_BOXES = "/organization-settings/correspondence/data-boxes";
const OWN_BOX = "abc2def";
const COURT_BOX = "xyz9876";
const SENDER = "Advokátní kancelář Příklad";
const RECIPIENT = "Okresní soud v Testově";
const SUBJECT = "Statement of defence";
const FILE_NAME = "statement-of-defence.zfo";

test(
  "the organization's own data boxes decide the direction of messages already filed",
  { tag: CORE_WORKFLOW.dataBoxes },
  async ({ colleague, page, request }, testInfo) => {
    // timeout: the API looks at its schedule of text readings once a minute.
    test.setTimeout(TEST_TIMEOUT_MS);
    const matter = await createTestWorkspace(request, "data-boxes", {
      memberUserIds: [colleague.userId],
    });
    const file = testInfo.outputPath(FILE_NAME);
    await runApiScript(
      "write-sent-data-box-message.ts",
      [file, OWN_BOX.toUpperCase(), COURT_BOX, SUBJECT],
      { timeoutMs: SCRIPT_TIMEOUT_MS },
    );
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: FILE_NAME,
      mimeType: DATA_BOX_MESSAGE_MIME_TYPE,
      buffer: await readFile(file),
    });
    await runApiScript("bring-job-forward.ts", [READ_TEXT_JOB], {
      timeoutMs: SCRIPT_TIMEOUT_MS,
    });
    const directions = async (reader = request) =>
      (await readFiledMail(reader, matter.id)).map((item) =>
        item.channel === "data_box"
          ? item.dataBox.directionBasis
          : item.channel,
      );
    await expect
      .poll(async () => await directions(), {
        ...filed,
        message: "the message is filed, and nobody knows whose it is",
      })
      .toEqual(["unknown"]);

    const message = page.getByRole("link", { name: SUBJECT });
    const openCorrespondence = async () => {
      await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "commit",
      });
      await openSavedView(page, "Correspondence", ready);
      await expect(message).toBeVisible(ready);
    };
    /** The list names the other side; the message names both boxes, and says
     *  when the organization sent it. */
    const showsDirection = async (direction: "sent" | "unknown") => {
      await openCorrespondence();
      await expect(message).toContainText(
        direction === "sent" ? `To ${RECIPIENT}` : SENDER,
        ready,
      );
      await message.click(ready);
      const main = page.getByRole("main");
      await main
        .getByRole("button", { name: "Details", exact: true })
        .click(ready);
      const statement = main.getByText(
        `Data-box message (as stated in the file)${direction === "sent" ? " · Outgoing" : ""}`,
        { exact: true },
      );
      await expect(statement).toBeVisible(ready);
      const details = statement.locator("..");
      for (const box of [OWN_BOX, COURT_BOX]) {
        await expect(details.getByText(box, { exact: true })).toBeVisible(
          ready,
        );
      }
    };
    await showsDirection("unknown");

    const storedBoxes = async (reader = request) => {
      const { boxIds } = await apiGet<
        ApiOk<"v1/organization-settings/correspondence/data-boxes", "get">
      >(reader, DATA_BOXES);
      return [...boxIds];
    };
    const removeButton = (box: string) =>
      page.getByRole("button", {
        exact: true,
        name: `Remove data box ${box}`,
      });
    const shows = async (boxes: readonly string[]) => {
      await expect(
        page.getByRole("button", { name: /^Remove data box /u }),
        `the page lists ${boxes.join(", ")}`,
      ).toHaveCount(boxes.length, ready);
      for (const box of boxes) {
        await expect(removeButton(box)).toBeVisible(ready);
      }
    };
    const field = page.getByRole("textbox", {
      exact: true,
      name: "Data box ID",
    });
    const addButton = page
      .locator("form")
      .filter({ has: field })
      .getByRole("button", { exact: true, name: "Add" });
    const addBox = async () => {
      await addButton.click(ready);
    };

    // Only a firm that practises in Czechia is offered data boxes.
    await apiPost(request, "/organization-settings/practice-jurisdictions", {
      add: ["CZ"],
      remove: [],
      primary: "CZ",
    });

    // A mistyped ID is refused on the page and not sent.
    await page.goto(SETTINGS, { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Data boxes", exact: true })
      .click(ready);
    await field.fill("abc2", ready);
    await addBox();
    await expect(
      page.getByText("A data box ID has seven letters or digits.", {
        exact: true,
      }),
    ).toBeVisible(ready);

    // The first box is saved, but the page never hears of it: the ID stays in
    // the field, and adding it again does not list it twice.
    const sent = await loseFirstReply(page, {
      method: "POST",
      path: `/v1${DATA_BOXES}`,
    });
    await field.fill(OWN_BOX.toUpperCase(), ready);
    await addBox();
    await expect
      .poll(async () => await storedBoxes(), ready)
      .toEqual([OWN_BOX]);
    await expect(addButton).toBeEnabled(ready);
    await expect(field).toHaveValue(OWN_BOX.toUpperCase());
    await addBox();
    await expect(field).toHaveValue("", ready);
    expect(sent).toHaveLength(2);
    await shows([OWN_BOX]);

    // The court's box is entered by mistake. A message between two boxes of
    // the organization has no direction.
    await field.fill(COURT_BOX, ready);
    await addBox();
    await expect(field).toHaveValue("", ready);
    await shows([OWN_BOX, COURT_BOX]);
    await showsDirection("unknown");

    await page.goto(SETTINGS, { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Data boxes 2", exact: true })
      .click(ready);
    await removeButton(COURT_BOX).click(ready);
    await shows([OWN_BOX]);
    await page.reload({ waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Data boxes 1", exact: true })
      .click(ready);
    await shows([OWN_BOX]);

    // The message filed before is shown as sent.
    await showsDirection("sent");
    expect(
      await directions(colleague.api),
      "a colleague reads the same direction",
    ).toEqual(["organization_sender"]);
    expect(await storedBoxes(colleague.api)).toEqual([OWN_BOX]);
    expect(await storedBoxes()).toEqual([OWN_BOX]);
  },
);
