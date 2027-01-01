import { apiGet } from "../helpers/api";
import { codeInput, enterMailedCode, requestCode } from "../helpers/auth-pages";
import { endSession } from "../helpers/end-session";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

type Matter = ApiOk<"v1/workspaces/:workspaceId", "get">;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/** Where a refused provider sign-in sends the person, as the API writes it. */
const refusedSignIn = (error: string, redirectTo: string) =>
  `/auth/error?${new URLSearchParams({ error, redirectTo }).toString()}`;

test(
  "a refused provider sign-in still leads to the matter the person asked for",
  { tag: CORE_WORKFLOW.signInRecovery },
  async ({ browser, browserErrors, ownOrganization: { email }, request }) => {
    const matter = await createTestWorkspace(request, "sign-in-recovery");
    const address = `/workspaces/${matter.id}`;

    const signedOut = await openBrowserOf({
      api: null,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(signedOut.context);
    const other = signedOut.page;
    const byCode = other.getByText("Sign in with an email code to continue.", {
      exact: true,
    });
    const expectMatter = async (message: string) => {
      await expect(other, message).toHaveURL(
        ({ pathname }) => pathname.startsWith(address),
        ready,
      );
      await expect(
        other.getByRole("main").getByText(matter.name).first(),
      ).toBeVisible(ready);
    };
    const expectAccess = async () => {
      const { id } = await apiGet<Matter>(
        signedOut.context.request,
        `/workspaces/${matter.id}`,
      );
      expect(id).toBe(matter.id);
    };
    try {
      // The provider's account is not linked yet: a mailed code signs in.
      await other.goto(refusedSignIn("account_not_linked", address), {
        waitUntil: "commit",
      });
      await expect(byCode).toBeVisible(ready);
      await requestCode(other, email);

      // Left before the code is typed, the page asks for the email again.
      await other.reload({ waitUntil: "commit" });
      await expect(byCode).toBeVisible(ready);
      await expect(codeInput(other)).toHaveCount(0);
      await requestCode(other, email);
      await enterMailedCode(other, email);
      await expectMatter("the code leads to the matter");
      await other.reload({ waitUntil: "commit" });
      await expectMatter("the person stays signed in");
      await expectAccess();

      // Any other refusal says so and starts over, for the same matter.
      await endSession(other);
      await other.goto(refusedSignIn("access_denied", address), {
        waitUntil: "commit",
      });
      await expect(
        other.getByText("We couldn't sign you in", { exact: true }),
      ).toBeVisible(ready);
      await other
        .getByRole("button", { name: "Try again", exact: true })
        .click(ready);
      await expect(other).toHaveURL(
        ({ pathname }) => pathname === "/auth",
        ready,
      );
      await requestCode(other, email);
      await enterMailedCode(other, email);
      await expectMatter("trying again leads to the matter");
      await expectAccess();
    } finally {
      stopWatching();
      await signedOut.close();
    }
  },
);
