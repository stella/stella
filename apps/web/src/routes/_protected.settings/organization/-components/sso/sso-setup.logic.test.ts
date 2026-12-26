import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  createSamlSsoProviderBodySchema,
  identifySsoBrand,
  ORGANIZATION_SSO_SEAT_LIMIT_MAX,
  updateOrganizationSsoPolicyBodySchema,
} from "@stll/api-contract/sso";
import { assertProperty } from "@stll/property-testing";

import { SSO_SETUP_KIND } from "@/features/sso/sso-setup-kinds";
import { SSO_CONNECTION_ID_PATTERN } from "@/routes/_protected.settings/-organization.sso-search.logic";

import {
  afterGuideSave,
  coveredSsoDomains,
  DRAFT_ID_BYTES,
  draftSamlProviderId,
  INITIAL_SAML_METADATA_DRAFT,
  oidcDiscoveryTarget,
  parseSeatLimitInput,
  parseSetupContinuation,
  providerPickerView,
  resolveGuideConnection,
  resolveGuideStep,
  sameOidcDiscoveryTarget,
  samlMetadataDraftReducer,
  samlServiceProviderUrls,
  scimBaseUrl,
  SSO_GUIDE_STEP,
  SSO_GUIDE_STEPS,
  SSO_SETUP_PROTOCOL,
} from "./sso-setup.logic";
import type { SamlIdpDetails, SamlMetadataDraftEvent } from "./sso-setup.logic";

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

  test("a guide opens inside its steps and never past the connect step before the connection exists", async () => {
    await assertProperty(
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
  test("every draft id is one the API accepts and the URL keeps", async () => {
    await assertProperty(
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
    ["https://LOGIN.microsoftonline.com/tenant/v2.0", "microsoft"],
    ["https://accounts.google.com.example.test", null],
    ["https://okta.com.example.test", null],
    ["https://sts.windows.net.example.test", null],
    ["urn:example:idp", null],
    ["not a url", null],
  ] as const)("%s is drawn as %p", (issuer, brand) => {
    expect(identifySsoBrand(issuer)).toBe(brand);
  });
});

describe("seat limit input", () => {
  test.each([
    ["", null],
    ["  ", null],
    ["1", 1],
    [" 42 ", 42],
    [String(ORGANIZATION_SSO_SEAT_LIMIT_MAX), ORGANIZATION_SSO_SEAT_LIMIT_MAX],
  ])("%p is the limit %p", (raw, seatLimit) => {
    expect(parseSeatLimitInput(raw, ORGANIZATION_SSO_SEAT_LIMIT_MAX)).toEqual({
      valid: true,
      seatLimit,
    });
  });

  test.each([
    "0",
    String(ORGANIZATION_SSO_SEAT_LIMIT_MAX + 1),
    "500000",
    "-3",
    "1.5",
    "1e3",
    "ten",
  ])("%p is refused", (raw) => {
    expect(parseSeatLimitInput(raw, ORGANIZATION_SSO_SEAT_LIMIT_MAX)).toEqual({
      valid: false,
    });
  });

  test("a value the input accepts is one the policy contract accepts", async () => {
    await assertProperty(
      "a value the input accepts is one the policy contract accepts",
      fc.property(fc.oneof(fc.string(), fc.integer().map(String)), (raw) => {
        const parsed = parseSeatLimitInput(
          raw,
          ORGANIZATION_SSO_SEAT_LIMIT_MAX,
        );
        if (!parsed.valid) {
          return;
        }
        expect(
          v.safeParse(updateOrganizationSsoPolicyBodySchema, {
            seatLimit: parsed.seatLimit,
          }).success,
        ).toBe(true);
      }),
    );
  });

  test("every limit the policy contract accepts can be typed", async () => {
    await assertProperty(
      "every limit the policy contract accepts can be typed",
      fc.property(
        fc.integer({ min: -10, max: ORGANIZATION_SSO_SEAT_LIMIT_MAX + 10 }),
        (seatLimit) => {
          const accepted = v.safeParse(updateOrganizationSsoPolicyBodySchema, {
            seatLimit,
          }).success;
          expect(
            parseSeatLimitInput(
              String(seatLimit),
              ORGANIZATION_SSO_SEAT_LIMIT_MAX,
            ).valid,
          ).toBe(accepted);
        },
      ),
    );
  });
});

describe("domains a new connection covers", () => {
  test("a sole verified domain is covered even when it was unticked", () => {
    expect(
      coveredSsoDomains(["a.example.test"], new Set(["a.example.test"])),
    ).toEqual(["a.example.test"]);
  });

  test("with several verified domains, every one not unticked", () => {
    expect(
      coveredSsoDomains(
        ["a.example.test", "b.example.test"],
        new Set(["b.example.test", "gone.example.test"]),
      ),
    ).toEqual(["a.example.test"]);
  });

  test("a domain verified after the guide opened is covered", () => {
    expect(
      coveredSsoDomains(["a.example.test", "late.example.test"], new Set()),
    ).toEqual(["a.example.test", "late.example.test"]);
  });
});

const IDP_A: SamlIdpDetails = {
  issuer: "https://idp-a.example.test",
  entryPoint: "https://idp-a.example.test/sso",
  cert: "CERT-A",
};
const IDP_B: SamlIdpDetails = {
  issuer: "https://idp-b.example.test",
  entryPoint: "https://idp-b.example.test/sso",
  cert: "CERT-B",
};

const replay = (events: readonly SamlMetadataDraftEvent[]) => {
  let draft = INITIAL_SAML_METADATA_DRAFT;
  for (const event of events) {
    draft = samlMetadataDraftReducer(draft, event);
  }
  return draft;
};

describe("SAML metadata draft", () => {
  test("an import with no edit in between fills the form", () => {
    const token = Symbol("import");
    const draft = replay([
      { type: "importStarted", token },
      { type: "importSucceeded", token, details: IDP_A },
    ]);
    expect(draft).toEqual({
      details: IDP_A,
      imported: true,
      importing: null,
      replaceFailed: false,
    });
  });

  test("an import that finishes after a manual edit keeps the edit", () => {
    const token = Symbol("import");
    const draft = replay([
      { type: "importStarted", token },
      { type: "edited", patch: { cert: "MANUAL" } },
      { type: "importSucceeded", token, details: IDP_A },
    ]);
    expect(draft.details.cert).toBe("MANUAL");
    expect(draft.imported).toBe(false);
    expect(draft.importing).toBeNull();
  });

  test("only the newest of two imports writes, in either finishing order", () => {
    const first = Symbol("first");
    const second = Symbol("second");
    for (const order of [
      [first, second],
      [second, first],
    ] as const) {
      const draft = replay([
        { type: "importStarted", token: first },
        { type: "importStarted", token: second },
        ...order.map((token): SamlMetadataDraftEvent => ({
          type: "importSucceeded",
          token,
          details: token === second ? IDP_B : IDP_A,
        })),
      ]);
      expect(draft.details).toEqual(IDP_B);
    }
  });

  test("a replacement in flight is marked, so the previous details are not saved", () => {
    const loadA = Symbol("a");
    const loadB = Symbol("b");
    const draft = replay([
      { type: "importStarted", token: loadA },
      { type: "importSucceeded", token: loadA, details: IDP_A },
      { type: "importStarted", token: loadB },
    ]);
    expect(draft.importing).toBe(loadB);
    expect(draft.details).toEqual(IDP_A);
  });

  test("a failed replacement holds the previous details until they are kept", () => {
    const loadA = Symbol("a");
    const loadB = Symbol("b");
    const failed = replay([
      { type: "importStarted", token: loadA },
      { type: "importSucceeded", token: loadA, details: IDP_A },
      { type: "importStarted", token: loadB },
      { type: "importFailed", token: loadB },
    ]);
    expect(failed.replaceFailed).toBe(true);
    expect(failed.importing).toBeNull();
    expect(samlMetadataDraftReducer(failed, { type: "keptPrevious" })).toEqual({
      ...failed,
      replaceFailed: false,
    });
    expect(
      samlMetadataDraftReducer(failed, {
        type: "edited",
        patch: { cert: "MANUAL" },
      }).replaceFailed,
    ).toBe(false);
  });

  test("a failed first import leaves nothing to hold", () => {
    const token = Symbol("import");
    const draft = replay([
      { type: "importStarted", token },
      { type: "importFailed", token },
    ]);
    expect(draft.replaceFailed).toBe(false);
    expect(draft.importing).toBeNull();
  });

  test("a superseded import's failure changes nothing", () => {
    const stale = Symbol("stale");
    const current = Symbol("current");
    const before = replay([
      { type: "importStarted", token: stale },
      { type: "importStarted", token: current },
    ]);
    expect(
      samlMetadataDraftReducer(before, { type: "importFailed", token: stale }),
    ).toBe(before);
  });
});

describe("OIDC discovery test results", () => {
  test("a result covers the form only for the issuer and endpoint it tested", () => {
    const tested = oidcDiscoveryTarget(" https://id.example.test ", "");
    expect(
      sameOidcDiscoveryTarget(
        tested,
        oidcDiscoveryTarget("https://id.example.test", " "),
      ),
    ).toBe(true);
    expect(
      sameOidcDiscoveryTarget(
        tested,
        oidcDiscoveryTarget("https://other.example.test", ""),
      ),
    ).toBe(false);
    expect(
      sameOidcDiscoveryTarget(
        tested,
        oidcDiscoveryTarget(
          "https://id.example.test",
          "https://id.example.test/.well-known/openid-configuration",
        ),
      ),
    ).toBe(false);
  });
});

describe("provider picker search", () => {
  const generic = [SSO_SETUP_KIND.saml, SSO_SETUP_KIND.oidc];

  test("generic guides narrow with the query like the named ones", () => {
    expect(
      providerPickerView({
        namedMatches: 0,
        genericMatches: [SSO_SETUP_KIND.oidc],
        generic,
      }),
    ).toEqual({
      generic: [SSO_SETUP_KIND.oidc],
      noMatch: false,
    });
  });

  test("with no match anywhere, one line and every generic guide", () => {
    expect(
      providerPickerView({ namedMatches: 0, genericMatches: [], generic }),
    ).toEqual({
      generic,
      noMatch: true,
    });
  });

  test("a named match alone hides the generic guides it does not match", () => {
    expect(
      providerPickerView({ namedMatches: 1, genericMatches: [], generic }),
    ).toEqual({
      generic: [],
      noMatch: false,
    });
  });
});

describe("the provider a guide's URL names", () => {
  const saml = { providerId: "sso_saml_aaaa", protocol: "saml" } as const;
  const oidc = { providerId: "sso_oidc_bbbb", protocol: "oidc" } as const;
  const providers = [saml, oidc];

  test("a saved provider of the guide's protocol is used", () => {
    expect(
      resolveGuideConnection({
        kind: "entra",
        connectionId: saml.providerId,
        providers,
      }),
    ).toEqual({ type: "saved", provider: saml });
    expect(
      resolveGuideConnection({
        kind: "oidc",
        connectionId: oidc.providerId,
        providers,
      }),
    ).toEqual({ type: "saved", provider: oidc });
  });

  test("a provider of the other protocol never feeds the guide", () => {
    for (const kind of KINDS) {
      const other = SSO_SETUP_PROTOCOL[kind] === "saml" ? oidc : saml;
      expect(
        resolveGuideConnection({
          kind,
          connectionId: other.providerId,
          providers,
        }),
      ).toEqual({
        type: "mismatch",
      });
    }
  });

  test("an id not saved yet stays the guide's draft", () => {
    expect(
      resolveGuideConnection({
        kind: "saml",
        connectionId: "sso_saml_new1",
        providers,
      }),
    ).toEqual({ type: "unsaved", providerId: "sso_saml_new1" });
    expect(
      resolveGuideConnection({
        kind: "oidc",
        connectionId: undefined,
        providers,
      }),
    ).toEqual({
      type: "unsaved",
      providerId: undefined,
    });
  });

  test("a SAML guide without an id asks for a draft before any step renders", () => {
    for (const kind of KINDS) {
      expect(
        resolveGuideConnection({ kind, connectionId: undefined, providers })
          .type,
      ).toBe(SSO_SETUP_PROTOCOL[kind] === "saml" ? "needsDraft" : "unsaved");
    }
  });
});

describe("after the connect step saved", () => {
  test("advances only while the administrator is still on the step that saved", () => {
    for (const kind of KINDS) {
      const steps: readonly string[] = SSO_GUIDE_STEPS[kind];
      const savedAt = steps.indexOf(SSO_GUIDE_STEP.connect);
      expect(
        afterGuideSave({
          kind,
          savedAt,
          current: { setup: kind, step: savedAt + 1 },
        }),
      ).toBe("advance");
      expect(
        afterGuideSave({ kind, savedAt, current: { setup: kind, step: 1 } }),
      ).toBe("keepConnection");
      expect(
        afterGuideSave({
          kind,
          savedAt,
          current: { setup: "picker", step: undefined },
        }),
      ).toBe("none");
      expect(
        afterGuideSave({
          kind,
          savedAt,
          current: { setup: undefined, step: undefined },
        }),
      ).toBe("none");
    }
  });
});

describe("continuing a setup another administrator sent", () => {
  test("a whole setup link opens that provider's guide with its connection", () => {
    expect(
      parseSetupContinuation(
        " https://app.example.test/settings/organization/sso?setup=entra&connection=sso_saml_ab12cd34&step=3 ",
      ),
    ).toEqual({ type: "link", kind: "entra", connection: "sso_saml_ab12cd34" });
  });

  test("a bare connection id, or a link without a guide, waits for the provider", () => {
    expect(parseSetupContinuation("sso_saml_ab12cd34")).toEqual({
      type: "id",
      connection: "sso_saml_ab12cd34",
    });
    expect(
      parseSetupContinuation(
        "https://app.example.test/settings/organization/sso?connection=sso_saml_ab12cd34",
      ),
    ).toEqual({ type: "id", connection: "sso_saml_ab12cd34" });
  });

  test("anything else is refused rather than guessed", () => {
    expect(parseSetupContinuation("")).toEqual({ type: "empty" });
    expect(parseSetupContinuation("ab12cd34")).toEqual({ type: "invalid" });
    expect(
      parseSetupContinuation(
        "https://app.example.test/settings/organization/sso?setup=entra",
      ),
    ).toEqual({ type: "invalid" });
    expect(
      parseSetupContinuation(
        "https://app.example.test/?setup=entra&connection=../../x",
      ),
    ).toEqual({ type: "invalid" });
  });
});
