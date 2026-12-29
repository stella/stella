import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { apiGet } from "../helpers/api";
import {
  readFiledMail,
  readFiledMessage,
  readStoredFile,
} from "../helpers/filed-mail";
import { deliverMail, mailMessage } from "../helpers/mail";
import { startMailDns } from "../helpers/mail-dns";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const MAIL_SERVER_IP = "192.0.2.1";
const MEMBER = "Robin Vale";
const CLIENT = "client@example.test";
const SUBJECT = "Signed supply contract";
const STRANGER_SUBJECT = "Please file this too";
const BODY = "The signed contract is attached.";
const ATTACHMENT = "contract.docx";
const MINUTE_MS = 60_000;

test(
  "a forwarded email reaches its matter once and a stranger's is refused",
  { tag: CORE_WORKFLOW.emailIn },
  async ({ ownOrganization, page, request }, testInfo) => {
    // timeout: the intake program starts three times, once for each delivery.
    test.slow();
    await nameSignedInUser(ownOrganization.api, MEMBER);
    const { user } = await readOrganizationSession(request);
    const matter = await createTestWorkspace(request, "supply-contract");
    const otherMatter = await createTestWorkspace(request, "office-lease");
    const contract = await readFile(DOCX_PATH);
    const member = ownOrganization.email;
    const mailDomain = member.slice(member.indexOf("@") + 1);
    const stranger = `stranger@${mailDomain}`;

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Correspondence", ready);
    await page
      .getByRole("button", { name: "Create address", exact: true })
      .click(ready);
    await page
      .getByRole("button", { name: "Matter email address", exact: true })
      .click(ready);
    const shownAddress = page.getByText(
      /^[\da-f]{64}@inbound\.example\.test$/u,
    );
    await expect(shownAddress).toBeVisible(ready);
    const recipient =
      (await shownAddress.textContent()) ?? panic("The address has no text");
    expect(
      await apiGet<
        ApiOk<"v1/workspaces/:workspaceId/correspondence/address", "get">
      >(request, `/workspaces/${matter.id}/correspondence/address`),
    ).toMatchObject({ address: recipient });
    await page.keyboard.press("Escape");
    await expect(shownAddress).toBeHidden(ready);

    // Both senders use the same mail server, so only who they are differs.
    const dns = await startMailDns({
      [mailDomain]: `v=spf1 ip4:${MAIL_SERVER_IP} -all`,
      [`_dmarc.${mailDomain}`]: "v=DMARC1; p=reject",
    });
    try {
      const now = Temporal.Now.instant().epochMilliseconds;
      const original = mailMessage({
        from: CLIENT,
        to: member,
        subject: SUBJECT,
        sentAt: new Date(now - 30 * MINUTE_MS),
        messageId: `<original-${matter.name}@example.test>`,
        text: BODY,
        attachment: {
          fileName: ATTACHMENT,
          mimeType: DOCX_MIME_TYPE,
          bytes: contract,
        },
      });
      const deliver = async (sender: string, subject: string) =>
        await deliverMail({
          file: testInfo.outputPath("message.eml"),
          raw: mailMessage({
            from: sender,
            to: recipient,
            subject,
            sentAt: new Date(now),
            messageId: `<${sender}-${matter.name}>`,
            text: "For the matter.",
            forwards: original,
          }),
          sender,
          recipient,
          remoteIp: MAIL_SERVER_IP,
          dnsServer: dns.server,
        });
      // Everything that arrives shows in the open view, without a reload.
      const message = page.getByRole("link", { name: SUBJECT });
      const refused = page.getByRole("row").filter({ hasText: stranger });
      await page
        .getByRole("button", { name: "Rejected deliveries", exact: true })
        .click(ready);
      const [first] = await deliver(member, `Fwd: ${SUBJECT}`);
      const correspondenceId =
        first?.status === "filed"
          ? first.correspondenceId
          : panic(`The email was not filed: ${JSON.stringify(first)}`);
      await expect(message).toHaveCount(1, ready);
      await expect(message).toContainText(CLIENT);
      // A mail provider may hand over the same message twice.
      expect(await deliver(member, `Fwd: ${SUBJECT}`)).toEqual([
        { status: "duplicate", correspondenceId },
      ]);
      expect(await deliver(stranger, STRANGER_SUBJECT)).toEqual([
        { status: "dropped", reason: "unauthorized_sender" },
      ]);
      await expect(refused).toHaveCount(1, ready);
      await expect(refused).toContainText("Sender not authorized");

      await page.reload({ waitUntil: "commit" });
      await expect(message).toHaveCount(1, ready);

      await message.click(ready);
      await page
        .getByRole("main")
        .getByRole("button", { name: "Details", exact: true })
        .click(ready);
      const main = page.getByRole("main");
      await expect(
        main.getByText(`Forwarded by ${member} · authenticated`, {
          exact: true,
        }),
      ).toBeVisible(ready);
      await expect(
        main.getByRole("listitem").getByText(MEMBER, { exact: true }),
        "the message names who filed it",
      ).toBeVisible(ready);
      await expect(page.getByText(BODY)).toBeVisible(ready);
      await expect(
        page.getByRole("button", { name: ATTACHMENT, exact: true }),
      ).toBeVisible(ready);

      expect(
        (await readFiledMail(request, matter.id)).map(({ id }) => id),
      ).toEqual([correspondenceId]);
      expect(await readFiledMail(request, otherMatter.id)).toEqual([]);
      const { attachments, ...filed } = await readFiledMessage(
        request,
        matter.id,
        correspondenceId,
      );
      expect(filed).toMatchObject({
        record: {
          subject: SUBJECT,
          from: { address: CLIENT },
          source: "delivery",
          authenticatedSender: { address: member, dmarc: "pass" },
        },
        filers: [{ type: "user", userId: user.id, userName: MEMBER }],
      });
      expect(attachments).toMatchObject([{ filename: ATTACHMENT }]);
      const [attachment] = attachments;
      const { entityId } = attachment ?? panic("The attachment was not kept");
      expect(
        (await readStoredFile(request, matter, entityId)).equals(contract),
        "The stored attachment is the one that was sent",
      ).toBe(true);
      const { items } = await apiGet<
        ApiOk<"v1/workspaces/:workspaceId/correspondence/drops", "get">
      >(request, `/workspaces/${matter.id}/correspondence/drops`);
      expect(items).toMatchObject([
        { sender: stranger, reason: "unauthorized_sender" },
      ]);
    } finally {
      await dns.stop();
    }
  },
);
