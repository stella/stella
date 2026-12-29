import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { apiGet, apiPost } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { readFiledMessage } from "../helpers/filed-mail";
import { deliverMail, mailMessage } from "../helpers/mail";
import { startMailDns } from "../helpers/mail-dns";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { nameSignedInUser } from "../helpers/sign-in";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const MAIL_SERVER_IP = "192.0.2.1";
const COLLEAGUE = "Robin Vale";
const SUBJECT = "Reply due on the boundary offer";
const OTHER_SUBJECT = "Minutes of the site visit";

test(
  "a filed email is given to a colleague, marked handled after a lost reply and shown so to both",
  { tag: CORE_WORKFLOW.emailHandling },
  async (
    { browser, browserErrors, colleague, ownOrganization, page, request },
    testInfo,
  ) => {
    await nameSignedInUser(colleague.api, COLLEAGUE);
    const matter = await createTestWorkspace(request, "boundary-offer", {
      memberUserIds: [colleague.userId],
    });
    const addressPath = `/workspaces/${matter.id}/correspondence/address`;
    await apiPost(request, addressPath, {});
    const { address } = await apiGet<
      ApiOk<"v1/workspaces/:workspaceId/correspondence/address", "get">
    >(request, addressPath);
    const recipient = address ?? panic("The matter has no email address");
    const sender = ownOrganization.email;
    const mailDomain = sender.slice(sender.indexOf("@") + 1);
    const dns = await startMailDns({
      [mailDomain]: `v=spf1 ip4:${MAIL_SERVER_IP} -all`,
      [`_dmarc.${mailDomain}`]: "v=DMARC1; p=reject",
    });
    const file = async (subject: string) => {
      const [outcome] = await deliverMail({
        file: testInfo.outputPath("message.eml"),
        raw: mailMessage({
          from: sender,
          to: recipient,
          subject,
          sentAt: new Date(Temporal.Now.instant().epochMilliseconds),
          messageId: `<${subject.replaceAll(" ", "-")}-${matter.name}@example.test>`,
          text: "Please see the attached note.",
          attachment: {
            fileName: "note.txt",
            mimeType: "text/plain",
            bytes: Buffer.from("Note"),
          },
        }),
        sender,
        recipient,
        remoteIp: MAIL_SERVER_IP,
        dnsServer: dns.server,
      });
      return outcome?.status === "filed"
        ? outcome.correspondenceId
        : panic(`The email was not filed: ${JSON.stringify(outcome)}`);
    };
    const { messageId, otherId } = await (async () => {
      try {
        return {
          messageId: await file(SUBJECT),
          otherId: await file(OTHER_SUBJECT),
        };
      } finally {
        await dns.stop();
      }
    })();
    const state = async (id: string) => {
      const { record } = await readFiledMessage(colleague.api, matter.id, id);
      return {
        assigneeId: record.assigneeId,
        handlingState: record.handlingState,
      };
    };

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Correspondence", ready);
    const listed = (subject: string) =>
      page.getByRole("link", { name: subject });
    await expect(listed(OTHER_SUBJECT)).toBeVisible(ready);
    await listed(SUBJECT).click(ready);
    const assignee = page.getByRole("combobox", {
      name: "Assignee",
      exact: true,
    });
    await assignee.click(ready);
    await assignee.fill(COLLEAGUE);
    await page.getByRole("option").filter({ hasText: COLLEAGUE }).click(ready);
    await expect
      .poll(async () => await state(messageId), {
        ...ready,
        message: "the email belongs to the chosen colleague",
      })
      .toEqual({ assigneeId: colleague.userId, handlingState: "new" });

    // The API saves that the email is handled, and its reply gets lost.
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") ===
        `/v1/workspaces/${matter.id}/correspondence/${messageId}`,
      async (route) => {
        if (replyLost || route.request().method() !== "PATCH") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    const markHandled = page.getByRole("button", {
      name: "Mark handled",
      exact: true,
    });
    const markNew = page.getByRole("button", { name: "Mark new", exact: true });
    await markHandled.click(ready);
    await expect(
      page.getByRole("heading", { name: /^Network error\./u }),
    ).toBeVisible(ready);
    await markHandled.click(ready);
    await expect(markNew).toBeVisible(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(markNew).toBeVisible(ready);
    await expect(assignee).toHaveValue(COLLEAGUE, ready);
    expect(await state(messageId)).toEqual({
      assigneeId: colleague.userId,
      handlingState: "handled",
    });
    expect(await state(otherId), "the other email is untouched").toEqual({
      assigneeId: null,
      handlingState: "new",
    });

    // The colleague sees in the list what is left, and the email as theirs.
    const context = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await colleague.api.storageState(),
    });
    const stopWatching = watchColleague(context);
    const theirs = await context.newPage();
    const detachErrors = browserErrors.trackPage(theirs);
    try {
      await theirs.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "commit",
      });
      await openSavedView(theirs, "Correspondence", ready);
      const row = (subject: string) =>
        theirs.getByRole("link", { name: subject });
      await expect(
        row(OTHER_SUBJECT).getByText("New", { exact: true }),
      ).toBeVisible(ready);
      await expect(
        theirs.getByRole("heading", { name: "1 new message", exact: true }),
      ).toBeVisible(ready);
      await expect(row(SUBJECT)).toBeVisible(ready);
      await expect(
        row(SUBJECT).getByText("New", { exact: true }),
        "a handled email is no longer marked as new",
      ).toHaveCount(0);
      await row(SUBJECT).click(ready);
      await expect(
        theirs.getByRole("button", { name: "Mark new", exact: true }),
        "the email opens as handled",
      ).toBeVisible(ready);
      await expect(
        theirs.getByRole("combobox", { name: "Assignee", exact: true }),
      ).toHaveValue(COLLEAGUE, ready);
    } finally {
      stopWatching();
      detachErrors();
      await context.close();
    }
  },
);
