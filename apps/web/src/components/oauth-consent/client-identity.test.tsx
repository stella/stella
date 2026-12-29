import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { IntlProvider } from "use-intl";

import {
  type OAuthConsentClient,
  VERIFIED_OAUTH_CLIENT_BRANDS,
} from "@stll/api-contract";

import {
  ConsentClientOrigin,
  ConsentClientTitle,
} from "@/components/oauth-consent/client-identity";
import { resolveConsentClientIdentity } from "@/components/oauth-consent/client-identity.logic";
import { FormattingProvider } from "@/i18n/formatting-context";
import en from "@/i18n/langs/en.json";
import type { OAuthConsentInfo } from "@/lib/oauth-provider";
import { ConsentSuccess } from "@/routes/-consent-success";

/** A name the app gave itself, isolated from the words around it. */
const claimed = (name: string) => `\u2068${name}\u2069`;

const FALLBACK_NAME = en.consent.defaultClientName;
const VERIFIED_MARK = 'data-slot="verified-client-mark"';
const UNVERIFIED_MARK = 'data-slot="unverified-client-mark"';

const info = (client: OAuthConsentClient): OAuthConsentInfo => ({
  client,
  redirectTargets: ["connector.example"],
  clientIdHost: null,
  aiClientAccess: "allowed",
  heldScopes: [],
});

const renderEn = (node: ReactNode) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={en} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        {node}
      </FormattingProvider>
    </IntlProvider>,
  );

const renderHeader = (
  consentInfo: OAuthConsentInfo,
  redirectUri: string | null = null,
) => {
  const identity = resolveConsentClientIdentity(consentInfo, FALLBACK_NAME);
  return renderEn(
    <>
      <h1>
        <ConsentClientTitle identity={identity} />
      </h1>
      <ConsentClientOrigin
        identity={identity}
        info={consentInfo}
        redirectUri={redirectUri}
      />
    </>,
  );
};
const renderClientHeader = (client: OAuthConsentClient) =>
  renderHeader(info(client));

type Grant = { organizationName: string | null; scopes: readonly string[] };

const NOTHING_KNOWN: Grant = { organizationName: null, scopes: [] };

const renderSuccess = (client: OAuthConsentClient, grant?: Grant) =>
  renderEn(
    <ConsentSuccess
      identity={resolveConsentClientIdentity(info(client), FALLBACK_NAME)}
      redirectUrl="https://connector.example/callback?code=example"
      {...(grant ?? NOTHING_KNOWN)}
    />,
  );

describe("consent client identity", () => {
  test("a claimed name cannot reorder the words around it or pass as blank", () => {
    const named = (name: string) =>
      resolveConsentClientIdentity(
        info({ type: "unverified", name }),
        FALLBACK_NAME,
      ).name;
    expect(named("\u202Eedualc\u2066 app")).toBe(claimed("edualc app"));
    expect(named("\u202E \u2069")).toBe(FALLBACK_NAME);
  });

  test("the CLI metadata document renders Sign in to stella CLI", async () => {
    const consentInfo = {
      client: { type: "verified", brand: "stella_cli" },
      redirectTargets: ["127.0.0.1", "localhost"],
      clientIdHost: "stella.example",
      aiClientAccess: "allowed",
      heldScopes: [],
    } as const satisfies OAuthConsentInfo;
    const dom = new Window();
    try {
      // safe-html: React renderToStaticMarkup escapes the fixed consent fixture through renderHeader.
      dom.document.body.innerHTML = renderHeader(consentInfo);
      expect(dom.document.querySelectorAll("h1")).toHaveLength(1);
      expect(dom.document.querySelector("h1")?.textContent).toBe(
        "Sign in to stella CLI",
      );
    } finally {
      await dom.happyDOM.close();
    }
  });

  test("a verified client shows its product, publisher and mark", () => {
    for (const [brand, name, publisher] of [
      ["claude", "Claude", "Anthropic"],
      ["claude_code", "Claude Code", "Anthropic"],
      ["chatgpt", "ChatGPT", "OpenAI"],
      ["codex", "Codex", "OpenAI"],
    ] as const) {
      const client = { type: "verified", brand } as const;
      expect(resolveConsentClientIdentity(info(client), FALLBACK_NAME)).toEqual(
        {
          type: "verified",
          brand,
          name,
          publisher,
        },
      );
      const markup = renderClientHeader(client);
      expect(markup).toContain(VERIFIED_MARK);
      expect(markup).not.toContain(UNVERIFIED_MARK);
      expect(markup).toContain(`Verified app by ${publisher}`);
      expect(markup).not.toContain(en.consent.unverifiedNamed);
    }
  });

  test("verified first-party documents name their own products", () => {
    for (const [brand, name] of [
      ["stella", "stella"],
      ["stella_ios", "stella for iOS"],
      ["stella_cli", "stella CLI"],
      ["stella_outlook", "stella for Outlook"],
    ] as const) {
      const client = { type: "verified", brand } as const;
      expect(resolveConsentClientIdentity(info(client), FALLBACK_NAME)).toEqual(
        {
          type: "verified",
          brand,
          name,
          publisher: "stella",
        },
      );
      const markup = renderClientHeader(client);
      expect(markup).toContain("Verified app by stella");
      expect(markup).not.toContain(UNVERIFIED_MARK);
      expect(renderSuccess(client)).toContain(`Connected to ${name}`);
    }
  });

  test.each(["Claude", "stella", "stella CLI", "stella-cli"])(
    "an unverified client claiming %s shows no branding",
    (name) => {
      const client = { type: "unverified", name } as const;
      expect(resolveConsentClientIdentity(info(client), FALLBACK_NAME)).toEqual(
        {
          type: "unverified",
          name: claimed(name),
        },
      );
      const markup = renderClientHeader(client);
      expect(markup).toContain(en.consent.unverifiedNamed);
      expect(markup).not.toContain("Verified app by");
      expect(markup).not.toContain(VERIFIED_MARK);
    },
  );

  test("an app names the address it returns to, the requested one first", () => {
    const connector = info({ type: "unverified", name: "Claude" });
    expect(renderHeader(connector)).toContain("<bdi>connector.example</bdi>");
    expect(
      renderHeader(connector, "https://other.example/callback?state=1"),
    ).toContain("<bdi>other.example</bdi>");
    const local = renderHeader(connector, "http://127.0.0.1:4000/callback");
    expect(local).toContain(
      `Returns you to ${claimed("Claude")} on this computer`,
    );
    expect(renderHeader(connector, "example-app://callback")).toContain(
      "<bdi>example-app://callback</bdi>",
    );
  });

  test("stella's own app says its name where another app shows its address", () => {
    const uri = "app.stll.preview:/oauth/callback";
    const own = renderHeader(
      info({ type: "verified", brand: "stella_ios" }),
      uri,
    );
    expect(own).toContain("Sign in to stella for iOS");
    expect(own).toContain("Returns you to stella for iOS");
    expect(own).not.toContain("app.stll.preview");
    for (const client of [
      { type: "unverified", name: "stella for iOS" },
      { type: "verified_unbranded", name: "stella for iOS" },
    ] as const) {
      const other = renderHeader(info(client), uri);
      expect(other).toContain(`Connect ${claimed("stella for iOS")} to stella`);
      expect(other).toContain("<bdi>app.stll.preview:</bdi>");
    }
  });

  test("a client without a registered name gets the default name", () => {
    expect(
      resolveConsentClientIdentity(
        info({ type: "unverified", name: null }),
        FALLBACK_NAME,
      ),
    ).toEqual({ type: "unverified", name: FALLBACK_NAME });
    expect(
      resolveConsentClientIdentity(
        info({ type: "verified_unbranded", name: null }),
        FALLBACK_NAME,
      ),
    ).toEqual({ type: "verified_unbranded", name: FALLBACK_NAME });
  });

  test("absent identity data makes no verification claim", () => {
    for (const absent of [null, undefined]) {
      const identity = resolveConsentClientIdentity(absent, FALLBACK_NAME);
      expect(identity).toEqual({ type: "unknown", name: FALLBACK_NAME });
      const markup = renderEn(<ConsentClientTitle identity={identity} />);
      expect(markup).not.toContain(en.consent.unverifiedNamed);
      expect(markup).not.toContain("Verified app by");
      expect(markup).not.toContain(VERIFIED_MARK);
    }
  });

  test("verified evidence without one product shows no product", () => {
    const client = {
      type: "verified_unbranded",
      name: "Example connector",
    } as const;
    expect(resolveConsentClientIdentity(info(client), FALLBACK_NAME)).toEqual({
      type: "verified_unbranded",
      name: claimed("Example connector"),
    });
    const markup = renderClientHeader(client);
    expect(markup).not.toContain("Verified app by");
    expect(markup).not.toContain(en.consent.unverifiedNamed);
    expect(markup).not.toContain(VERIFIED_MARK);
  });

  test("every brand the server can name has an identity", () => {
    for (const brand of VERIFIED_OAUTH_CLIENT_BRANDS) {
      const identity = resolveConsentClientIdentity(
        info({ type: "verified", brand }),
        FALLBACK_NAME,
      );
      expect(identity.type).toBe("verified");
      expect(identity.name).not.toBe(FALLBACK_NAME);
    }
  });
});

describe("consent success", () => {
  test("a verified client keeps its mark and product name", () => {
    const markup = renderSuccess({ type: "verified", brand: "claude" });
    expect(markup).toContain(VERIFIED_MARK);
    expect(markup).not.toContain(UNVERIFIED_MARK);
    expect(markup).toContain("Connected to Claude");
    expect(markup).toContain("Taking you back to Claude.");
    expect(markup).toContain('role="status"');
  });

  test("the success screen names the organization and counts the access just granted", () => {
    const markup = renderSuccess(
      { type: "verified", brand: "claude" },
      {
        organizationName: "Novák & Partners",
        scopes: ["stella:organization_create", "stella:account_export_read"],
      },
    );
    expect(markup).toContain("<bdi>Novák &amp; Partners</bdi>");
    expect(markup).toContain("<bdi>2 permissions</bdi>");
    // Without a known organization or any disclosed scope there is nothing
    // specific to list, so no fact surface is drawn.
    expect(renderSuccess({ type: "verified", brand: "claude" })).not.toContain(
      'data-slot="outcome-details"',
    );
  });

  test("an unverified client keeps the neutral mark and its claimed name", () => {
    const markup = renderSuccess({ type: "unverified", name: "Claude" });
    expect(markup).toContain(UNVERIFIED_MARK);
    expect(markup).not.toContain(VERIFIED_MARK);
    expect(markup).toContain(`Connected to ${claimed("Claude")}`);
  });
});
