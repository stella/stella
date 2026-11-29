import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { createSamlSsoProviderBodySchema } from "@stll/api-contract/sso";
import { assertProperty } from "@stll/property-testing";

import {
  SSO_CONNECTION_ID_PATTERN,
  SSO_SETUP_KIND,
} from "@/routes/_protected.settings/-organization.sso-search.logic";

import {
  DRAFT_ID_BYTES,
  draftSamlProviderId,
  identifySsoBrand,
  resolveGuideStep,
  samlServiceProviderUrls,
  scimBaseUrl,
  SSO_GUIDE_STEP,
  SSO_GUIDE_STEPS,
} from "./sso-setup.logic";

const KINDS = Object.values(SSO_SETUP_KIND);
const LONGEST_GUIDE = Math.max(
  ...KINDS.map((kind) => SSO_GUIDE_STEPS[kind].length),
);

describe("setup guides", () => {
  test("every guide saves its connection before it tests it, and ends on the test", () => {
    for (const kind of KINDS) {
      const steps: readonly string[] = SSO_GUIDE_STEPS[kind];
      expect(steps.at(-1)).toBe(SSO_GUIDE_STEP.test);
      expect(steps.indexOf(SSO_GUIDE_STEP.connect)).toBeGreaterThan(0);
      expect(steps.indexOf(SSO_GUIDE_STEP.connect)).toBeLessThan(
        steps.length - 1,
      );
    }
  });

  test("a guide opens inside its steps and never past the connect step before the connection exists", () => {
    assertProperty(
      "a guide opens inside its steps and never past the connect step before the connection exists",
      fc.property(
        fc.constantFrom(...KINDS),
        fc.option(fc.integer({ min: -3, max: LONGEST_GUIDE + 3 }), {
          nil: undefined,
        }),
        fc.boolean(),
        (kind, requested, connected) => {
          const steps: readonly string[] = SSO_GUIDE_STEPS[kind];
          const last = connected
            ? steps.length - 1
            : steps.indexOf(SSO_GUIDE_STEP.connect);
          const index = resolveGuideStep({ connected, kind, requested });
          expect(index).toBeGreaterThanOrEqual(0);
          expect(index).toBeLessThanOrEqual(last);
          if (
            requested !== undefined &&
            requested >= 1 &&
            requested - 1 <= last
          ) {
            expect(index).toBe(requested - 1);
          }
        },
      ),
    );
  });
});

describe("draft SAML provider ids", () => {
  test("every draft id is one the API accepts and the URL keeps", () => {
    assertProperty(
      "every draft id is one the API accepts and the URL keeps",
      fc.property(
        fc.uint8Array({ minLength: DRAFT_ID_BYTES, maxLength: DRAFT_ID_BYTES }),
        (bytes) => {
          const id = draftSamlProviderId((buffer) => {
            buffer.set(bytes);
            return buffer;
          });
          expect(id).toMatch(SSO_CONNECTION_ID_PATTERN);
          expect(
            v.is(createSamlSsoProviderBodySchema.entries.providerId, id),
          ).toBe(true);
        },
      ),
    );
  });
});

describe("service-provider values before the provider exists", () => {
  test("match the values the API reports once the provider is saved", () => {
    for (const authOrigin of [
      "https://app.example.test",
      "https://app.example.test/",
    ]) {
      expect(
        samlServiceProviderUrls({
          authOrigin,
          appOrigin: "https://app.example.test",
          providerId: "sso_saml_0a1b2c3d4e5f",
        }),
      ).toEqual({
        entityId:
          "https://app.example.test/api/auth/sso/saml2/sp/metadata?providerId=sso_saml_0a1b2c3d4e5f",
        acsUrl:
          "https://app.example.test/api/auth/sso/saml2/sp/acs/sso_saml_0a1b2c3d4e5f",
        launchUrl: "https://app.example.test/auth?sso=sso_saml_0a1b2c3d4e5f",
      });
    }
  });

  test("the SCIM endpoint sits under the auth path", () => {
    expect(scimBaseUrl("https://api.example.test")).toBe(
      "https://api.example.test/api/auth/scim/v2",
    );
  });
});

describe("provider logos", () => {
  test.each([
    [
      "https://sts.windows.net/00000000-0000-0000-0000-000000000000/",
      "microsoft",
    ],
    [
      "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0",
      "microsoft",
    ],
    ["https://accounts.google.com/o/saml2?idpid=C000000", "google"],
    ["https://accounts.google.com", "google"],
    ["http://www.okta.com/exk000000000", "okta"],
    ["https://firm.okta.com/oauth2/default", "okta"],
    ["https://firm.oktapreview.com", "okta"],
    ["https://idp.example.test/saml", null],
    ["https://notokta.com", null],
    ["https://accounts.google.com.example.test", null],
    ["not a url", null],
  ] as const)("%s is drawn as %p", (issuer, brand) => {
    expect(identifySsoBrand(issuer)).toBe(brand);
  });
});
