import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import { apiGet } from "../helpers/api";
import { runApiScript } from "../helpers/api-script";
import { loseFirstReply } from "../helpers/lost-reply";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import { apiAnswer, openBrowserOf } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const SCRIPT_TIMEOUT_MS = 30_000;

const OLD_ADDRESS = "/admin/sso";
const SSO_PAGE = "/settings/organization/sso";
const SSO = "/organization-settings/sso";
const CONNECTION = "Example identity service";
// The public half of a key pair made for tests; it signs nothing here.
const CERTIFICATE =
  "MIIC9DCCAdygAwIBAgIUdfcejhLSC2sj4RLvzhg/PR7RWDUwDQYJKoZIhvcNAQELBQAwGjEYMBYGA1UEAwwPaWRwLmV4YW1wbGUuY29tMB4XDTI2MTEyNDEyMjQxM1oXDTM2MTEyMTEyMjQxM1owGjEYMBYGA1UEAwwPaWRwLmV4YW1wbGUuY29tMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvrSZpQ4IRJRc8HzcEvjzEt4RRw1USqXBBF+ktauQ0Zmjk48dXajQlg8f3YtOxUI4GaJjIQC07USBvp445yZLonO5Wisn6qcR5yzZzUWa97QlfD92p75tAnSVh1wglci7hySkLZjvDRAA45MDe+shKmj/V0cISgMZjEb9WbDMyNrzS6UrZZwUywF5vG7JmBJu1eAYDurup9IycpyeP4FGBDCZhXoTKhFy1n4HDwDVW88+fd7E3muvnNiWKM87RtRR4pRtmHUB0X5fkOR0USozPu00rr8nb9E2orBToE0TSoH3Dt6FkCQiXh1Epyy2hQufberdhFqqd2TupjInvZC89wIDAQABozIwMDAdBgNVHQ4EFgQUtODknPvLjLtF+4mTY60++Fwlj3cwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEArSiELPLWB4a6vtYALsrRaCf/vHyNAXwzRyGiinr3bQVUxakgglIPWrqDa0a1HrL3cobBiX21OYnNiSgHo36z8eBn/bvkUiDgudF8AzuOhOpHhtbCmXGYGLlJR5CXsNZjJ6/OCRZ6Uey3ZQ0D2lLfsZNpyh3F64vurzH/qzYtOFy1jh64KPi5BwR3it853JpXnMoNFrOI9rO5FkDBE2CFcEZm8PYJMB/xGhFANwK3HaK8m3oCeUUeoHtRy8jmXmaaNXR2YPaz9MoErmTjybUy6umPb2r0aNrR8s5J4NLbhbQo8W8P/3Y5HyBI4IafBp3KWNv9AojNiMZhBIHsu0K80g==";

type IdentityProvider = { entityId: string; signInUrl: string };

const metadataXml = ({ entityId, signInUrl }: IdentityProvider) =>
  `<?xml version="1.0" encoding="utf-8"?>
<EntityDescriptor entityID="${entityId}" xmlns="urn:oasis:names:tc:SAML:2.0:metadata">
  <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <KeyDescriptor use="signing">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#">
        <X509Data><X509Certificate>${CERTIFICATE}</X509Certificate></X509Data>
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

test(
  "a proven domain and the provider's metadata lead members to their company sign-in",
  { tag: CORE_WORKFLOW.companySignIn },
  async ({ browser, browserErrors, colleague, page, request }) => {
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
      buffer: Buffer.from(metadataXml(provider)),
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
      .getByRole("link", { name: "Test sign-in", exact: true })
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
      const [answerAddress = "", entityId = ""] = shownValues;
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
  },
);
