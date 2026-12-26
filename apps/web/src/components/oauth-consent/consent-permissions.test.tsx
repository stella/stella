import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { createTranslator, IntlProvider } from "use-intl";

import {
  ACCOUNT_EXPORT_SCOPES,
  MCP_ADVANCED_RESOURCE_SCOPES,
  MCP_OAUTH_PROTOCOL_SCOPES,
} from "@stll/api-contract";

import { ConsentPermissions } from "@/components/oauth-consent/consent-permissions";
import { FormattingProvider } from "@/i18n/formatting-context";
import ar from "@/i18n/langs/ar.json";
import en from "@/i18n/langs/en.json";
import {
  keptOAuthScopes,
  toOAuthScopeDisplayEntries,
  translateOAuthScopeEntry,
} from "@/lib/oauth-scopes";
import type { SwitchableOAuthScopeGroup } from "@/lib/oauth-scopes";

const LANGUAGES = { ar, en } as const;

const render = (
  scopes: readonly string[],
  {
    locale = "en",
    switchedOff = [],
  }: {
    locale?: keyof typeof LANGUAGES;
    switchedOff?: SwitchableOAuthScopeGroup[];
  } = {},
) =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={LANGUAGES[locale]} timeZone="UTC">
      <FormattingProvider locale={locale} timeZone="UTC">
        <ConsentPermissions
          scopes={scopes}
          switches={{
            disabled: false,
            onSwitch: () => undefined,
            switchedOff: new Set(switchedOff),
          }}
        />
      </FormattingProvider>
    </IntlProvider>,
  );

const count = (markup: string, slot: string) =>
  markup.split(`data-slot="${slot}"`).length - 1;
const rowsOf = (markup: string) =>
  markup.slice(0, markup.indexOf('data-slot="consent-permissions"'));

describe("consent permissions", () => {
  test("account export names both grants without claiming deletion", () => {
    const markup = render(Object.values(ACCOUNT_EXPORT_SCOPES));
    expect(count(markup, "permission-row")).toBe(2);
    expect(rowsOf(markup)).not.toContain("delete");
    expect(markup).toContain(en.consent.scopeAccountExportRead);
    expect(markup).toContain(en.consent.scopeAccountExportWrite);
  });

  test.each([
    ["stella:feedback", en.consent.scopeFeedback],
    ["stella:onboarding", en.consent.scopeOnboarding],
  ])("%s is its own plain row", (scope, sentence) => {
    const markup = render([scope]);
    const rows = rowsOf(markup);
    expect(count(rows, "permission-row")).toBe(1);
    expect(markup).toContain(renderToStaticMarkup(sentence));
    expect(count(rows, "switch")).toBe(0);
  });

  test.each<keyof typeof LANGUAGES>(["en", "ar"])(
    "every permission is four rows with the full list behind them in %s",
    (locale) => {
      const scopes = [
        ...MCP_ADVANCED_RESOURCE_SCOPES,
        ...MCP_OAUTH_PROTOCOL_SCOPES,
      ];
      const markup = render(scopes, { locale });
      const rows = rowsOf(markup);
      expect(count(rows, "permission-row")).toBe(4);
      // Changing and using can be left out; reading is what a connection is.
      expect(count(rows, "switch")).toBe(2);
      const t = createTranslator({
        locale,
        messages: { consent: LANGUAGES[locale].consent },
      });
      for (const entry of toOAuthScopeDisplayEntries(scopes)) {
        expect(markup).toContain(
          renderToStaticMarkup(<bdi>{translateOAuthScopeEntry(t, entry)}</bdi>),
        );
      }
    },
  );

  test("the change row says what it includes, and only that", () => {
    expect(rowsOf(render(["stella:read", "stella:matters_write"]))).toContain(
      "Create, edit and delete</span>",
    );
    const rows = rowsOf(
      render(["stella:read", "stella:knowledge_write", "stella:admin_write"]),
    );
    expect(rows).toContain(
      "Create, edit and delete, manage your organization; some actions use AI credits",
    );
  });

  test("a change row names what it is about while that is short", () => {
    const rows = rowsOf(render(["stella:read", "stella:documents_write"]));
    expect(rows).toContain("Documents</span>");
    expect(rows).toContain("Create, edit and delete</span>");
  });

  test("deleting and credits are said only of what they belong to", () => {
    const rows = rowsOf(
      render(["stella:read", "stella:skills", "stella:external_mcps"]),
    );
    expect(rows).toContain(
      "Skills; can also change and delete them, some actions use AI credits</span>",
    );
    expect(rows).toContain("Connected integrations</span>");
    const integrations = rowsOf(
      render(["stella:read", "stella:external_mcps"]),
    );
    expect(integrations).not.toContain("delete");
  });

  test.each(["offline_access", "openid", "vendor:custom"])(
    "%s alone is no connection, so nothing can be switched off",
    (rest) => {
      const scopes = [rest, "stella:matters_write"];
      expect(count(render(scopes), "switch")).toBe(0);
      expect(keptOAuthScopes(scopes, new Set(["change"]))).toEqual(scopes);
    },
  );

  test("what is switched off leaves the full list", () => {
    const scopes = ["stella:read", "stella:matters_write", "stella:skills"];
    const { scopeMattersWrite, scopeRead, scopeSkills } = en.consent;
    expect(render(scopes)).toContain(scopeMattersWrite);
    const markup = render(scopes, { switchedOff: ["change"] });
    expect(markup).not.toContain(scopeMattersWrite);
    expect(markup).toContain(scopeRead);
    expect(markup).toContain(scopeSkills);
    // Its row stays, to be switched on again.
    expect(count(markup, "permission-row")).toBe(3);
  });

  test("the full list files a permission under the row that switches it", () => {
    const markup = render(["stella:read", "stella:skills"], {
      switchedOff: ["change"],
    });
    const list = markup.slice(
      markup.indexOf('data-slot="consent-permissions"'),
    );
    expect(list).toContain(en.consent.canUse);
    expect(list).not.toContain(en.consent.canChange);
  });

  test("an app that asks only to change things has nothing to switch off", () => {
    expect(count(render(["stella:matters_write"]), "switch")).toBe(0);
  });

  test("an unknown permission is shown as it was asked for", () => {
    const markup = render(["stella:read", "vendor:custom"]);
    expect(count(markup, "permission-row")).toBe(2);
    expect(markup).toContain("vendor:custom");
  });
});
