import { panic } from "better-result";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { Temporal } from "@stll/time";

import { runApiScript } from "../helpers/api-script";
import {
  readFiledMail,
  readFiledMessage,
  readStoredFile,
} from "../helpers/filed-mail";
import { mailMessage } from "../helpers/mail";
import { readOrganizationSession } from "../helpers/member-test";
import { dropNativeFiles } from "../helpers/native-file-drop";
import { test } from "../helpers/own-organization-test";
import { openSavedView } from "../helpers/saved-views";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
// Text is read every two minutes. The journey makes that reading due at once;
// the running API takes it within a minute and then files the email.
const READ_TEXT_JOB = "documentProcessing.dispatchNativeExtraction.twoMinute";
const JOB_SCRIPT_TIMEOUT_MS = 30_000;
const filed = { timeout: 150_000 };
const TEST_TIMEOUT_MS = 240_000;

const UPLOADER = "Dana Field";
const SENDER = "landlord@example.test";
const RECIPIENT = "tenant@example.test";
const SUBJECT = "Comments on the draft lease";
const BODY = "Our comments on the draft lease are attached.";
const FILE_NAME = "lease-comments.eml";
const ATTACHMENT = "comments.txt";
const ATTACHMENT_TEXT = "Clause 4: the deposit is two monthly rents.";
const DAY_MS = 86_400_000;

test(
  "an email dropped on the Files view is filed with its sender, uploader and attachment",
  { tag: CORE_WORKFLOW.emailFiling },
  async ({ browserErrors, ownOrganization, page, request }, testInfo) => {
    // timeout: the API looks at its schedule of text readings once a minute.
    test.setTimeout(TEST_TIMEOUT_MS);
    await nameSignedInUser(ownOrganization.api, UPLOADER);
    const { user } = await readOrganizationSession(request);
    const matter = await createTestWorkspace(request, "lease-negotiation");
    const sentAt = new Date(
      Math.floor(Temporal.Now.instant().epochMilliseconds / 1000) * 1000 -
        DAY_MS,
    );
    const disk = testInfo.outputPath("disk");
    await mkdir(disk, { recursive: true });
    const file = `${disk}/${FILE_NAME}`;
    await writeFile(
      file,
      mailMessage({
        from: SENDER,
        to: RECIPIENT,
        subject: SUBJECT,
        sentAt,
        messageId: `<${matter.name}@example.test>`,
        text: BODY,
        attachment: {
          fileName: ATTACHMENT,
          mimeType: "text/plain",
          bytes: Buffer.from(ATTACHMENT_TEXT),
        },
      }),
    );

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Files", ready);
    await expect(
      page.getByRole("button", { name: "Upload your first documents" }),
    ).toBeVisible(ready);
    const shell = page.locator('[data-slot="workspace-shell-content"]');
    const area =
      (await shell.boundingBox()) ?? panic("The Files view has no size");
    const [stored] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith(
            `/v1/uploads/${matter.id}/`,
          ) &&
          /\/finalize\/?$/u.test(new URL(response.url()).pathname),
        ready,
      ),
      dropNativeFiles(
        page,
        { x: area.x + area.width / 2, y: area.y + area.height - 16 },
        { dragOperationsMask: 1, files: [file], items: [] },
      ),
    ]);
    expect(stored.ok()).toBe(true);
    await expect(
      page.getByText("Files uploaded successfully", { exact: true }).first(),
    ).toBeVisible(ready);

    // The person leaves the page while the email is still being read. The
    // list then fills in by itself, without another reload.
    await page.reload({ waitUntil: "commit" });
    await openSavedView(page, "Correspondence", ready);
    const message = page.getByRole("link", { name: SUBJECT });
    await runApiScript("bring-job-forward.ts", [READ_TEXT_JOB], {
      timeoutMs: JOB_SCRIPT_TIMEOUT_MS,
    });
    await expect(message).toBeVisible(filed);
    await expect(message).toContainText(SENDER);

    const [record, ...others] = await readFiledMail(request, matter.id);
    expect(others).toEqual([]);
    const { id, sourceEntityId } =
      record?.source === "upload"
        ? record
        : panic("The email was not filed from its file");
    expect(await readFiledMessage(request, matter.id, id)).toMatchObject({
      record: {
        subject: SUBJECT,
        from: { address: SENDER },
        to: [{ address: RECIPIENT }],
        sentAt: sentAt.toISOString(),
        bodyText: expect.stringContaining(BODY),
      },
      filers: [{ type: "user", userId: user.id, userName: UPLOADER }],
    });
    expect(
      (await readStoredFile(request, matter, sourceEntityId)).equals(
        await readFile(file),
      ),
      "The stored email is the file that was dropped",
    ).toBe(true);

    await message.click(ready);
    const details = page.getByRole("button", { name: "Details", exact: true });
    await details.click(ready);
    await expect(page.getByText(`Uploaded by ${UPLOADER}`)).toBeVisible(ready);
    await page.reload({ waitUntil: "commit" });
    await details.click(ready);
    await expect(page.getByText(`Uploaded by ${UPLOADER}`)).toBeVisible(ready);
    await expect(page.getByText(BODY)).toBeVisible(ready);
    // The email opens in a frame that may run no script, and the browser says
    // so for each script Playwright adds to a new frame. The email itself must
    // hold none.
    browserErrors.expectCaptured(
      /Blocked script execution in 'about:srcdoc'.*'allow-scripts' permission is not set/u,
    );
    await page
      .getByRole("button", { name: "Open email file", exact: true })
      .click(ready);
    const opened = page.frameLocator(
      'iframe[title="Email body"][sandbox="allow-same-origin"]',
    );
    await expect(opened.getByText(BODY)).toBeVisible(ready);
    await expect(opened.locator("script")).toHaveCount(0);
    await page.getByRole("button", { name: ATTACHMENT }).click(ready);
    await expect(page.getByText(ATTACHMENT_TEXT)).toBeVisible(ready);
  },
);
