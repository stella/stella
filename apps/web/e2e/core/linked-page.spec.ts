import * as v from "valibot";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiGet } from "../helpers/api";
import { runApiScript } from "../helpers/api-script";
import { enterMailedCode, requestCode } from "../helpers/auth-pages";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const SCRIPT_TIMEOUT_MS = 60_000;
const COLLEAGUE = "Irena Kalina";
const QUESTION = "Which notice period does the warehouse lease set?";

const signInLink = v.pipe(v.string(), v.url(), v.includes("#sh="));

type ThreadShares = ApiOk<"v1/chat/threads/:threadId/shares", "get">;

test(
  "a link from an assistant opens one page, and sharing from there asks for a sign-in",
  { tag: CORE_WORKFLOW.linkedPage },
  async ({
    browser,
    browserErrors,
    colleague,
    ownOrganization: { email, organizationId, organizationName },
    page,
    request,
  }) => {
    await nameSignedInUser(colleague.api, COLLEAGUE);
    await page.goto("/chat", { waitUntil: "commit" });
    await page
      .getByRole("textbox", { name: /type your question/iu })
      .fill(QUESTION, ready);
    await page.getByRole("button", { name: "Send message" }).click(ready);
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/u, ready);
    const chat = new URL(page.url()).pathname;
    await expect(
      page
        .getByRole("log")
        .getByRole("button", { name: messages.common.regenerate }),
    ).toBeVisible(ready);
    const shares = async () =>
      (
        await apiGet<ThreadShares>(
          request,
          `/chat/threads/${chat.slice(6)}/shares`,
        )
      ).participants;

    const device = await openBrowserOf({ api: null, browser, browserErrors });
    const stopWatching = watchColleague(device.context);
    const other = device.page;
    try {
      const link = v.parse(
        signInLink,
        (
          await runApiScript(
            "mint-web-handoff-link.ts",
            [email, organizationId, chat],
            { timeoutMs: SCRIPT_TIMEOUT_MS },
          )
        )
          .trim()
          .split("\n")
          .at(-1),
      );
      expect(new URL(link).pathname).toBe(chat);

      // Left at the question whose account it is, the link still opens.
      const confirm = other.getByRole("button", {
        name: "Confirm",
        exact: true,
      });
      await other.goto(link, { waitUntil: "commit" });
      await expect(
        other.getByText(
          `This device will be signed in as ${email} in ${organizationName}.`,
          { exact: true },
        ),
      ).toBeVisible(ready);
      await other.reload({ waitUntil: "commit" });
      await expect(
        other.getByRole("textbox", { name: "Email", exact: true }),
      ).toBeVisible(ready);
      await other.goto(link, { waitUntil: "commit" });
      await confirm.click(ready);
      await expect(
        other.getByRole("log").getByText(QUESTION),
        "the link opens the chat it names",
      ).toBeVisible(ready);
      expect(new URL(other.url()).hash).toBe("");

      // The link worked once: a second browser is asked to sign in.
      browserErrors.expectCaptured(
        /status of 403 \(Forbidden\).*\/mcp-handoff\/redeem/u,
      );
      const second = await openBrowserOf({ api: null, browser, browserErrors });
      try {
        await second.page.goto(link, { waitUntil: "commit" });
        await expect(
          second.page.getByRole("textbox", { name: "Email", exact: true }),
          "a used link opens nothing",
        ).toBeVisible(ready);
      } finally {
        await second.close();
      }

      // Nor does the link let anybody connect an agent. The refusal comes
      // before the code is looked up, so any code will do.
      const askedAgain = other.getByText(
        "Sign in again to continue with this action.",
        { exact: true },
      );
      browserErrors.expectCaptured(
        /status of 403 \(Forbidden\).*\/agent\/identity\/confirm/u,
      );
      await other.goto("/agent-claim?user_code=BCDF-GHJK", {
        waitUntil: "commit",
      });
      await other
        .getByRole("button", { name: "Approve", exact: true })
        .click(ready);
      await expect(
        askedAgain,
        "approving an agent asks for a sign-in",
      ).toBeVisible(ready);
      await other.goto(chat, { waitUntil: "commit" });

      // Sharing needs the person's own sign-in; the refused try shares nothing.
      const dialog = other.getByRole("dialog", { name: "Share this chat" });
      const share = async () => {
        await other
          .getByRole("button", { name: "Share", exact: true })
          .click(ready);
        const picker = dialog.getByRole("combobox", {
          name: "Add people",
        });
        await picker.click(ready);
        await picker.fill(COLLEAGUE);
        await other.getByRole("option", { name: COLLEAGUE }).click(ready);
        await dialog
          .getByRole("button", { name: "Share", exact: true })
          .click(ready);
        await other
          .getByRole("dialog", { name: "Share the whole chat?" })
          .getByRole("button", { name: "Share", exact: true })
          .click(ready);
      };
      browserErrors.expectCaptured(
        /status of 403 \(Forbidden\).*\/chat\/threads\/[^/]+\/shares/u,
      );
      await share();
      await expect(
        askedAgain,
        "sharing from the linked page asks for a sign-in",
      ).toBeVisible(ready);
      expect(await shares()).toEqual([]);

      await other
        .getByRole("button", { name: "Sign in", exact: true })
        .click(ready);
      await expect(other).toHaveURL(
        ({ pathname }) => pathname === "/auth/reauth",
        ready,
      );
      await requestCode(other, email);
      await enterMailedCode(other, email);
      await expect(other).toHaveURL(({ pathname }) => pathname === chat, ready);
      await share();
      await expect(dialog.getByText(COLLEAGUE, { exact: true })).toBeVisible(
        ready,
      );
      await other.reload({ waitUntil: "commit" });
      await expect(
        other.getByRole("button", { name: "Shared", exact: true }),
      ).toBeVisible(ready);
      expect(await shares()).toEqual([
        expect.objectContaining({ userId: colleague.userId, role: "view" }),
      ]);
    } finally {
      stopWatching();
      await device.close();
    }
  },
);
