import { type Page, request as playwrightRequest } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import * as v from "valibot";

import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_STATUS,
  PROFESSIONAL_USE_TERMS_VERSION,
} from "@stll/api-contract/professional-use";

import { apiGet, E2E_API_ORIGIN } from "../helpers/api";
import { runApiScript, startDirectory } from "../helpers/api-script";
import { enterMailedCode } from "../helpers/auth-pages";
import { endSession } from "../helpers/end-session";
import { e2eEnv } from "../helpers/env";
import { loseFirstReply } from "../helpers/lost-reply";
import { readOrganizationSession } from "../helpers/member-test";
import { readOrganizations } from "../helpers/organization";
import { apiAnswer, openBrowserOf, postAuth } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import { watchOrganizationReturn } from "../helpers/repeated-session-refusal";
import type { ApiOk } from "../helpers/route-mock";
import { signInWithEmailOtp } from "../helpers/sign-in";
import { deleteTemporaryUser } from "../helpers/temporary-organization";
import { expect } from "../helpers/test";
import {
  activateOrganization,
  expectOrganizationHome,
  openOrganizationMenu,
  otherOrganizationNotice,
  switchOrganization,
  test,
  type TwoOrganizations,
} from "../helpers/two-organizations-test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const SCRIPT_TIMEOUT_MS = 30_000;

const OLD_ADDRESS = "/admin/sso";
const SSO_PAGE = "/settings/organization/sso";
const SSO = "/organization-settings/sso";
const CONNECTION = "Example identity service";
type IdentityProvider = { entityId: string; signInUrl: string };

const metadataXml = (
  { entityId, signInUrl }: IdentityProvider,
  certificate: string,
) =>
  `<?xml version="1.0" encoding="utf-8"?>
<EntityDescriptor entityID="${entityId}" xmlns="urn:oasis:names:tc:SAML:2.0:metadata">
  <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <KeyDescriptor use="signing">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#">
        <X509Data><X509Certificate>${certificate}</X509Certificate></X509Data>
      </KeyInfo>
    </KeyDescriptor>
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${signInUrl}" />
  </IDPSSODescriptor>
</EntityDescriptor>`;

/** Reads the setup guide for a SAML provider up to the step that saves it. */
const readGuide = async (page: Page) => {
  const step = async (title: string) => {
    await expect(
      page.getByRole("heading", { name: title, exact: true }),
    ).toBeVisible(ready);
  };
  const next = page.getByRole("button", {
    name: "Done, next step",
    exact: true,
  });
  await step("Create a SAML app for stella");
  await next.click();
  await step("Copy the stella values to the provider");
  const values = await page.locator("code").allTextContents();
  await next.click();
  await step("Set the attributes");
  await next.click();
  await step("Choose who may sign in");
  await next.click();
  await step("Add the identity provider's metadata");
  return values;
};

type CompanyVisit = {
  link: string;
  email: string;
  directory: ReturnType<typeof startDirectory>;
  answerAddress: string;
  signInUrl: string;
  organizations: TwoOrganizations;
  visitor: Awaited<ReturnType<typeof openBrowserOf>>;
};

const visitBothOrganizations = async ({
  visitor,
  directory,
  email,
  link,
  answerAddress,
  signInUrl,
  organizations: { first, second, outside },
}: CompanyVisit) => {
  const { page, context } = visitor;
  const endpoint = new URL(signInUrl);
  const target = new URL(answerAddress);
  expect(target.origin).toBe(new URL(E2E_API_ORIGIN).origin);
  await context.route(
    (url) => url.origin === endpoint.origin,
    async (route) => {
      await route.abort("namenotresolved");
    },
  );
  const signIn = async () => {
    await page.goto(link, { waitUntil: "commit" });
    const [sent] = await Promise.all([
      page.waitForRequest(
        (request) => request.url().startsWith(signInUrl),
        ready,
      ),
      page
        .getByRole("button", {
          name: "Continue with single sign-on",
          exact: true,
        })
        .click(ready),
    ]);
    const url = new URL(sent.url());
    // The local provider posts its signed reply into this browser's session.
    const reply = await context.request.post(answerAddress, {
      form: {
        SAMLResponse: await directory.answer(url),
        RelayState:
          url.searchParams.get("RelayState") ?? panic("Missing relay state"),
      },
      headers: { origin: endpoint.origin, "sec-fetch-site": "cross-site" },
      maxRedirects: 0,
      timeout: SCRIPT_TIMEOUT_MS,
    });
    expect(reply.status()).toBe(302);
    const destination = new URL(
      reply.headers()["location"] ?? panic("Missing sign-in destination"),
      e2eEnv.webOrigin,
    );
    expect(destination.origin).toBe(new URL(e2eEnv.webOrigin).origin);
    expect(destination.searchParams.get("error")).toBeNull();
    await page.goto(destination.href, { waitUntil: "domcontentloaded" });
    expect(
      (await readOrganizations(context.request)).map(({ id }) => id),
    ).toEqual([first.id]);
  };
  await signIn();
  const prompt = page.getByText("Confirm professional use", { exact: true });
  await expect(prompt).toBeVisible(ready);
  await page.getByRole("button", { name: "I agree", exact: true }).click(ready);
  await expect(prompt).toBeHidden(ready);
  const acceptance = async () =>
    await apiGet(context.request, "/me/professional-use");
  const agreed = await acceptance();
  expect(agreed).toMatchObject({
    status: PROFESSIONAL_USE_STATUS.accepted,
    statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
    termsVersion: PROFESSIONAL_USE_TERMS_VERSION,
  });

  const member = await playwrightRequest.newContext({
    extraHTTPHeaders: { origin: new URL(e2eEnv.webOrigin).origin },
    storageState: { cookies: [], origins: [] },
  });
  try {
    await signInWithEmailOtp(member, email);
    const invitation = await postAuth(
      await outside(second),
      "organization/invite-member",
      { email, role: "member" },
    );
    expect(invitation.status, invitation.body).toBe(200);
    const { id } = v.parse(
      v.object({ id: v.string() }),
      JSON.parse(invitation.body),
    );
    const accepted = await postAuth(member, "organization/accept-invitation", {
      invitationId: id,
    });
    expect(accepted.status, accepted.body).toBe(200);
    expect(
      (await readOrganizations(member)).map((org) => org.id).toSorted(),
    ).toEqual([first.id, second.id].toSorted());

    await endSession(page);
    await signIn();
    expect(await acceptance()).toEqual(agreed);
    await activateOrganization(context.request, first.id);
    await page.goto("/contacts", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "New contact", exact: true })
      .click(ready);
    await expect(prompt).toHaveCount(0);
    const dialog = page.getByRole("dialog", { name: "New contact" });
    await dialog
      .getByRole("button", { name: "Organization", exact: true })
      .click(ready);
    const field = dialog.getByRole("textbox", {
      name: "Organization name",
      exact: true,
    });
    const text = `Linden ${randomUUID().slice(0, 8)}`;
    await field.fill(text);

    const menu = await visitor.openTab();
    await menu.goto("/chat", { waitUntil: "commit" });
    await openOrganizationMenu(menu, email);
    await expect(
      menu.getByText("You signed in through", { exact: false }),
    ).toContainText(first.name, ready);
    await expect(
      menu.getByText("To open another organization, sign in with your email", {
        exact: false,
      }),
    ).toBeVisible(ready);
    await expect(
      menu.getByRole("menuitemradio", { name: second.name }),
    ).toHaveCount(0);
    using contacts = watchOrganizationReturn(page, {
      tab: "contacts",
      organizationId: first.id,
    });
    using chat = watchOrganizationReturn(menu, {
      tab: "chat",
      organizationId: first.id,
    });
    const [another] = await Promise.all([
      context.waitForEvent("page", ready),
      menu.getByRole("menuitem", { name: "Sign in another way" }).click(ready),
    ]);
    await another
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(email, ready);
    await expect(
      another.getByText("Use an email code to open another organization."),
    ).toBeVisible(ready);
    await another
      .getByRole("button", { name: "Use an email code instead" })
      .click(ready);
    await enterMailedCode(another, email);
    // Let the clean tab finish its reload before choosing B. Otherwise a
    // fresh document can start in B and never show the picker.
    await expect(
      menu.getByText("Select an organization", { exact: true }),
    ).toBeVisible(ready);
    await expect(menu.getByRole("button", { name: first.name })).toBeVisible(
      ready,
    );
    await another.getByRole("button", { name: second.name }).click(ready);
    await expectOrganizationHome(another);
    expect(
      (await readOrganizationSession(another.request)).session
        .activeOrganizationId,
    ).toBe(second.id);
    const hold = otherOrganizationNotice(page, {
      shown: first.name,
      open: second.name,
    });
    await expect(hold.title).toBeVisible(ready);
    await expect(field).toHaveValue(text);
    const [[contactsReturned, chatReturned]] = await Promise.all([
      another
        .waitForResponse(
          (response) =>
            response.url() ===
              `${E2E_API_ORIGIN}/api/auth/organization/set-active` &&
            response.request().method() === "POST",
          ready,
        )
        .then((response) => {
          expect(response.status()).toBe(200);
          return [contacts.returning(), chat.returning()] as const;
        }),
      switchOrganization(another, { email, name: first.name }),
    ]);
    await expect(hold.title).toBeHidden(ready);
    await menu.bringToFront();
    await expect(menu).toHaveURL(/\/auth\/organization\?/u, ready);
    await menu.getByRole("button", { name: first.name }).click(ready);
    await expectOrganizationHome(menu);
    await expect(
      menu.getByRole("textbox", { name: /type your question/iu }),
    ).toHaveText("", ready);
    await openOrganizationMenu(menu, email);
    await expect(
      menu.getByRole("menuitemradio", { name: first.name }),
    ).toHaveAttribute("aria-checked", "true", ready);
    await page.bringToFront();
    await expect(field).toHaveValue(text);
    await dialog
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(dialog).toBeHidden(ready);
    const names = async (org: TwoOrganizations["first"]) =>
      (
        await apiGet<ApiOk<"v1/contacts", "get">>(
          await outside(org),
          "/contacts",
        )
      ).items.map((contact) => contact.displayName);
    expect((await names(first)).filter((name) => name === text)).toEqual([
      text,
    ]);
    expect(await names(second)).not.toContain(text);
    await Promise.all([contactsReturned(), chatReturned()]);
  } finally {
    try {
      // Stop every tab before deleting the account they are reading.
      await context.close();
      await deleteTemporaryUser(member, email);
    } finally {
      await member.dispose();
    }
  }
};

test(
  "a proven domain and the provider's metadata lead members to their company sign-in",
  { tag: CORE_WORKFLOW.companySignIn },
  async ({
    browser,
    browserErrors,
    colleague,
    organizations,
    page,
    request,
  }) => {
    const domain = `office-${randomUUID().slice(0, 8)}.example`;
    const provider = {
      entityId: `https://identity.${domain}/metadata`,
      signInUrl: `https://identity.${domain}/sign-in`,
    };
    const {
      session: { activeOrganizationId },
    } = await readOrganizationSession(request);
    const stored = async () =>
      await apiGet<ApiOk<"v1/organization-settings/sso", "get">>(request, SSO);

    await page.goto(OLD_ADDRESS, { waitUntil: "commit" });
    await expect(page).toHaveURL(
      ({ pathname }) => pathname === SSO_PAGE,
      ready,
    );
    await page
      .getByRole("textbox", { name: "Domain name", exact: true })
      .fill(domain.toUpperCase(), ready);
    await page
      .getByRole("button", { name: "Add domain", exact: true })
      .click(ready);
    await expect(
      page.getByText("Waiting for DNS record", { exact: true }),
    ).toBeVisible(ready);
    const [recordType, recordName, recordValue] = await page
      .locator("section")
      .filter({ hasText: `to the DNS of ${domain}.` })
      .last()
      .locator("code")
      .allTextContents();
    expect(recordType).toBe("TXT");
    if (recordName === undefined || recordValue === undefined) {
      panic("The page must show the record's name and value");
    }
    const [added] = (await stored()).domains;
    if (added === undefined) {
      panic("The added domain must be stored");
    }
    expect(added).toMatchObject({ domain, status: "pending" });
    const publish = async (value: string) =>
      (
        await runApiScript(
          "check-sso-domain-record.ts",
          [activeOrganizationId, added.id, recordName, value],
          { timeoutMs: SCRIPT_TIMEOUT_MS },
        )
      ).trim();

    // A record that says something else proves nothing.
    const chooseProvider = page.getByRole("link", {
      name: "Choose provider",
      exact: true,
    });
    expect(
      await publish(`${recordValue}-other`),
      "another record proves nothing",
    ).toBe("not_found");
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByText("Available once a domain is verified.", { exact: true }),
    ).toBeVisible(ready);
    await expect(chooseProvider).toHaveCount(0);

    expect(await publish(recordValue), "the shown record proves it").toBe(
      "verified",
    );
    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText("Verified", { exact: true })).toBeVisible(
      ready,
    );
    await chooseProvider.click(ready);
    await page
      .getByRole("link", { name: /^Other provider – SAML 2\.0/u })
      .click(ready);
    const shownValues = await readGuide(page);
    const answerAddress =
      shownValues.find((value) => value.includes("/sso/saml2/sp/acs/")) ??
      panic("Missing reply address");
    const entityId =
      shownValues.find((value) => value.includes("/sso/saml2/sp/metadata?")) ??
      panic("Missing service provider ID");
    const email = `ada@${domain}`;
    using directory = startDirectory({
      issuer: provider.entityId,
      email,
      acsUrl: answerAddress,
      timeoutMs: 180_000,
    });
    const certificate = await directory.certificate();

    await page
      .getByRole("textbox", { name: "Display name", exact: true })
      .fill(CONNECTION, ready);
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", ready),
      page
        .getByRole("button", { name: "Or upload an XML file", exact: true })
        .click(ready),
    ]);
    await chooser.setFiles({
      name: "metadata.xml",
      mimeType: "application/xml",
      buffer: Buffer.from(metadataXml(provider, certificate)),
    });
    await expect(
      page.getByText(provider.signInUrl, { exact: true }),
    ).toBeVisible(ready);

    // The connection is saved, but the page never hears of it.
    await loseFirstReply(page, {
      method: "POST",
      path: `/v1${SSO}/providers/saml`,
    });
    const save = page.getByRole("button", {
      name: "Save and continue",
      exact: true,
    });
    const testStep = page.getByRole("heading", {
      name: "Test sign-in",
      exact: true,
    });
    await save.click(ready);
    await expect
      .poll(async () => (await stored()).providers.length, ready)
      .toBe(1);
    await save.click(ready);
    await expect(
      testStep,
      "the second press goes on with the saved connection",
    ).toBeVisible(ready);
    expect((await stored()).providers).toHaveLength(1);
    await page.reload({ waitUntil: "commit" });
    await expect(testStep).toBeVisible(ready);
    await page.getByRole("button", { name: "Go back", exact: true }).click();
    await expect(
      page.getByText("The connection is saved.", { exact: true }),
    ).toBeVisible(ready);
    await expect(
      page.getByText(provider.entityId, { exact: true }),
    ).toBeVisible();

    await page.goto(SSO_PAGE, { waitUntil: "commit" });
    await expect(page.getByText(CONNECTION).first()).toBeVisible(ready);
    const link = await page
      .getByRole("link", {
        name: "Test sign-in Open in new tab",
        exact: true,
      })
      .getAttribute("href");
    if (link === null) {
      panic("The connection must have a sign-in link");
    }

    const newcomer = await openBrowserOf({
      api: null,
      browser,
      browserErrors,
    });
    const theirs = newcomer.page;
    try {
      // Nobody answers at the provider's address.
      await newcomer.context.route(
        ({ hostname }) => hostname === new URL(provider.signInUrl).hostname,
        async (route) => {
          await route.abort("namenotresolved");
        },
      );
      await theirs.goto(link, { waitUntil: "commit" });
      const [sent] = await Promise.all([
        theirs.waitForRequest(
          (sentRequest) => sentRequest.url().startsWith(provider.signInUrl),
          ready,
        ),
        theirs
          .getByRole("button", {
            name: "Continue with single sign-on",
            exact: true,
          })
          .click(ready),
      ]);
      const question = inflateRawSync(
        Buffer.from(
          new URL(sent.url()).searchParams.get("SAMLRequest") ?? "",
          "base64",
        ),
      ).toString();
      // The provider hears the very values the guide told to enter there.
      expect(shownValues.length).toBeGreaterThan(1);
      const asked = "the provider is asked with the values the guide showed";
      expect(question, asked).toContain(answerAddress);
      expect(question, asked).toContain(entityId);
    } finally {
      await newcomer.close();
    }

    expectRefused({
      call: "the sign-in settings",
      answer: await apiAnswer(colleague.api, { method: "GET", path: SSO }),
      status: 403,
      hides: [CONNECTION, domain],
    });
    const settings = await stored();
    expect(settings.domains).toMatchObject([{ domain, status: "verified" }]);
    expect(settings.providers).toMatchObject([
      {
        displayName: CONNECTION,
        domains: [domain],
        issuer: provider.entityId,
        protocol: "saml",
      },
    ]);
    const policy = await apiAnswer(request, {
      method: "PUT",
      path: `${SSO}/policy`,
      data: { requirement: "optional", provisioningMode: "jit_active" },
    });
    expect(policy.status, policy.body).toBe(200);
    const visitor = await openBrowserOf({ api: null, browser, browserErrors });
    try {
      await visitBothOrganizations({
        visitor,
        directory,
        email,
        link,
        answerAddress,
        signInUrl: provider.signInUrl,
        organizations,
      });
    } finally {
      await visitor.close();
    }
  },
);
