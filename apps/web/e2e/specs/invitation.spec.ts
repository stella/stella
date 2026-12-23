import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import {
  findCoveredWords,
  findSetupFaults,
} from "@stll/ui/setup-screen-checks";

import enAuth from "../../src/i18n/namespaces/en/auth.json" with { type: "json" };
import { E2E_API_ORIGIN } from "../helpers/api";
import { readEnrolledFeatures } from "../helpers/feature-enrolments";
import { openSetupScreen, signInAsNewAccount } from "../helpers/new-account";
import { expect, test } from "../helpers/test";

/**
 * A colleague comes in through an invitation, on the real API: every answer
 * the invitation can give is one setup screen, joining is read back from the
 * API, and nobody is asked for what the firm has already set up.
 */
const LAYOUT = '[data-slot="onboarding-layout"]';

const createdSchema = v.object({ organizationId: v.string() });
const invitedSchema = v.object({ id: v.string() });
const memberSchema = v.object({
  members: v.array(
    v.object({ role: v.string(), user: v.object({ email: v.string() }) }),
  ),
  name: v.string(),
});

test("a colleague joins the team that invited them", async ({
  baseURL,
  browserErrors,
  page,
}) => {
  if (baseURL === undefined) {
    throw new TypeError("Joining a team requires a web base URL");
  }
  const run = randomUUID().slice(0, 8);
  const teamName = `Harbrook ${run}`;
  const colleague = `joins-${run}@stella.dev`;
  const invitationId = await inviteFromNewTeam(page, {
    baseURL,
    colleague,
    owner: `invites-${run}@stella.dev`,
    teamName,
  });
  const path = `/auth/accept-invitation/${invitationId}`;
  const layout = page.locator(LAYOUT);
  const heading = (name: string) =>
    layout.getByRole("heading", { level: 1, name });
  const expectSound = async () => {
    await expect.poll(async () => await findSetupFaults(layout)).toEqual([]);
    await expect.poll(async () => await findCoveredWords(layout)).toEqual([]);
  };

  // The API refuses the wrong account and a used invitation, as it should.
  browserErrors.expectCaptured(/status of 403.*organization\/get-invitation/u);
  browserErrors.expectCaptured(/status of 400.*organization\/get-invitation/u);

  // The invitation is for the colleague, not for whoever opens the link.
  await signInAsNewAccount(page, {
    baseURL,
    email: `other-${run}@stella.dev`,
    locale: "en",
  });
  await openSetupScreen(page, path);
  await expect(heading(enAuth.auth.invitation.otherAddressTitle)).toBeVisible();
  await expectSound();

  await signInAsNewAccount(page, { baseURL, email: colleague, locale: "en" });
  await openSetupScreen(page, path);
  await expect(heading(`Join ${teamName}`)).toBeVisible();
  await expect(layout.getByText(`invites-${run}@stella.dev`)).toBeVisible();
  await expectSound();
  await layout.locator("[data-step-action=primary]").click();

  // The address changes first, and the loading view already says the title:
  // the screen has come once both the title and its action are there.
  await expect(page).toHaveURL(/\/auth\/joined/u);
  await expect(
    layout
      .filter({
        has: page.getByRole("heading", {
          level: 1,
          name: enAuth.onboarding.appsTitle,
        }),
      })
      .locator("[data-step-action=primary]"),
  ).toBeVisible();
  // This team has set up neither countries nor AI, so neither is mentioned.
  await expect(layout.getByText(enAuth.onboarding.firmSettings)).toHaveCount(0);
  await expectSound();

  const organization = v.parse(
    memberSchema,
    await (
      await page.request.get(
        `${E2E_API_ORIGIN}/api/auth/organization/get-full-organization`,
      )
    ).json(),
  );
  expect(organization.name).toBe(teamName);
  expect(organization.members).toContainEqual({
    role: "member",
    user: { email: colleague },
  });
  // What the owner turned on for themselves stays theirs alone.
  expect(await readEnrolledFeatures(page.request)).toEqual([]);

  // Used once, the same link says so instead of failing.
  await openSetupScreen(page, path);
  await expect(heading(enAuth.auth.invitation.closedTitle)).toBeVisible();
  await expectSound();
  await layout.locator("[data-step-action=primary]").click();
  await expect(page).toHaveURL(/\/workspaces/u);
  browserErrors.assertEmpty("invitation");
});

type InviteFromNewTeamOptions = {
  baseURL: string;
  colleague: string;
  owner: string;
  teamName: string;
};

const inviteFromNewTeam = async (
  page: Page,
  { baseURL, colleague, owner, teamName }: InviteFromNewTeamOptions,
): Promise<string> => {
  await signInAsNewAccount(page, { baseURL, email: owner, locale: "en" });
  const headers = { origin: new URL(baseURL).origin };
  const created = await page.request.post(
    `${E2E_API_ORIGIN}/v1/organizations`,
    {
      data: { name: teamName },
      headers: { ...headers, "Idempotency-Key": randomUUID() },
    },
  );
  expect(created.ok(), await created.text()).toBe(true);
  const { organizationId } = v.parse(createdSchema, await created.json());
  const activated = await page.request.post(
    `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
    { data: { organizationId }, headers },
  );
  expect(activated.ok(), await activated.text()).toBe(true);
  const turnedOn = await page.request.put(
    `${E2E_API_ORIGIN}/v1/organization-settings/feature-enrolments/local-agents`,
    { headers },
  );
  expect(turnedOn.ok(), await turnedOn.text()).toBe(true);
  expect(await readEnrolledFeatures(page.request)).toEqual(["local-agents"]);
  const invited = await page.request.post(
    `${E2E_API_ORIGIN}/api/auth/organization/invite-member`,
    { data: { email: colleague, organizationId, role: "member" }, headers },
  );
  expect(invited.ok(), await invited.text()).toBe(true);
  return v.parse(invitedSchema, await invited.json()).id;
};
