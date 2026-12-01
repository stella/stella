import { useState } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowLeftIcon, ChevronRightIcon } from "@stll/ui/icons";
import {
  List,
  ListGroup,
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { SearchField } from "@stll/ui/search-field";

import { SsoBrandMark } from "@/components/auth/sso-provider-mark";
import { CopyControl } from "@/components/copy-control";
import type { TranslationKey } from "@/i18n/types";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import {
  SSO_SETUP_KIND,
  SSO_SETUP_PICKER,
} from "@/routes/_protected.settings/-organization.sso-search.logic";
import type { SsoSetupKind } from "@/routes/_protected.settings/-organization.sso-search.logic";

import { providerPickerView } from "./sso-setup.logic";
import { SSO_NAMED_PROVIDERS, SSO_PROTOCOL_NAMES } from "./sso-shared";

/** The guides for providers stella has no logo for, by protocol. */
const GENERIC_PROVIDERS = [
  {
    kind: SSO_SETUP_KIND.saml,
    title: "settings.organization.sso.picker.otherSaml",
    hint: "settings.organization.sso.picker.otherSamlHint",
  },
  {
    kind: SSO_SETUP_KIND.oidc,
    title: "settings.organization.sso.picker.otherOidc",
    hint: "settings.organization.sso.picker.otherOidcHint",
  },
] as const satisfies readonly {
  kind: SsoSetupKind;
  title: TranslationKey;
  hint: TranslationKey;
}[];

/** The shareable address of this picker, for another administrator. */
const pickerLink = (): string => {
  const url = new URL(window.location.href);
  url.search = new URLSearchParams({ setup: SSO_SETUP_PICKER }).toString();
  url.hash = "";
  return url.toString();
};

const RowChevron = () => (
  <DirectionalIcon
    className="text-muted-foreground size-4 shrink-0"
    icon={ChevronRightIcon}
  />
);

/** Step 2 of the setup: which identity provider the organization uses. */
export const SsoProviderPicker = () => {
  const t = useTranslations();
  const [query, setQuery] = useState("");
  const named = filterBySearchQuery({
    items: SSO_NAMED_PROVIDERS,
    fields: (provider) => [provider.name, t(provider.hint)],
    query,
  });
  const genericView = providerPickerView({
    namedMatches: named.length,
    genericMatches: filterBySearchQuery({
      items: GENERIC_PROVIDERS,
      fields: (provider) => [t(provider.title), t(provider.hint)],
      query,
    }),
    generic: GENERIC_PROVIDERS,
  });

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          render={<Link to="/settings/organization/sso" />}
          size="sm"
          variant="ghost"
        >
          <DirectionalIcon icon={ArrowLeftIcon} />
          {t("settings.organization.sso.picker.back")}
        </Button>
        <span className="text-muted-foreground text-sm">
          {t("common.stepCounter", {
            current: "2",
            total: "4",
          })}
        </span>
      </div>
      <SettingsPageHeader
        description={t("settings.organization.sso.picker.description")}
        title={t("settings.organization.sso.picker.title")}
      />
      <div className="flex flex-col gap-3">
        <SearchField
          aria-label={t("settings.organization.sso.picker.searchLabel")}
          clearLabel={t("common.clearSearch")}
          onValueChange={setQuery}
          placeholder={t("settings.organization.sso.picker.searchLabel")}
          value={query}
        />
        {named.length > 0 && (
          <ListGroup>
            <List>
              {named.map((provider) => (
                <ListItem
                  key={provider.kind}
                  render={
                    <Link
                      search={{ setup: provider.kind }}
                      to="/settings/organization/sso"
                    />
                  }
                >
                  <ListItemMedia variant="icon">
                    <SsoBrandMark brand={provider.brand} />
                  </ListItemMedia>
                  <ListItemContent>
                    <ListItemTitle>{provider.name}</ListItemTitle>
                    <ListItemDescription>
                      {t(provider.hint)}
                    </ListItemDescription>
                  </ListItemContent>
                  <span className="text-muted-foreground shrink-0 text-xs">
                    {SSO_PROTOCOL_NAMES.saml}
                  </span>
                  <RowChevron />
                </ListItem>
              ))}
            </List>
          </ListGroup>
        )}
        {genericView.noMatch && (
          <p className="text-muted-foreground text-sm">
            {t("settings.organization.sso.picker.noMatch")}
          </p>
        )}
      </div>
      <ListGroup>
        <List>
          {genericView.generic.map((provider) => (
            <ListItem
              key={provider.kind}
              render={
                <Link
                  search={{ setup: provider.kind }}
                  to="/settings/organization/sso"
                />
              }
            >
              <ListItemContent>
                <ListItemTitle>{t(provider.title)}</ListItemTitle>
                <ListItemDescription>{t(provider.hint)}</ListItemDescription>
              </ListItemContent>
              <RowChevron />
            </ListItem>
          ))}
        </List>
      </ListGroup>
      <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
        <span>{t("settings.organization.sso.picker.shareQuestion")}</span>
        <CopyControl
          label={t("settings.organization.sso.picker.shareLink")}
          size="xs"
          text={pickerLink()}
          variant="ghost"
        />
      </div>
    </div>
  );
};
